// ============================================================================
//  Discourse Maps - /mappa page component.
//
//  Shows:
//    1. at the top, the filters (category + tags, only those actually
//       present among the listed topics, to avoid filtering to nothing);
//    2. an interactive map with a pin for each geolocated topic (popup
//       with title, category, tags and a link to the topic);
//    3. below, the list of matching topics (ordered by descending
//       creation date), loaded in groups of 10 while scrolling.
//
//  Arguments:
//    @topics          - array of topics ({ id, title, fancy_title, url,
//                       category_id, tags, location, ... }) from the /mappa
//                       route, already ordered by the server (most recent first).
//    @filters          - { category_ids: [...], tags: [{id, name}, ...],
//                        countries: [{id, name}, ...] }, filter options
//                        computed by the server based on the topics that
//                        can actually be shown.
//    @categoryId      - id of the currently selected category (filter).
//    @selectedTags    - array of the currently selected tags (filter).
//    @countryCode     - ISO 3166-1 alpha-2 code of the currently selected
//                       country (filter).
//    @year/@month/@day - currently selected period (filter, hierarchical:
//                       month only makes sense with a year, day only with
//                       year+month).
//    @upcoming        - true shows every topic whose period hasn't ended
//                       yet (today onward), with no year/month/day set;
//                       mutually exclusive with them (see updateYear in
//                       controllers/map.js).
//    @onChangeCategory - callback(categoryId) when the category filter changes.
//    @onChangeTags     - callback(tags[]) when the tag filter changes.
//    @onChangeCountry  - callback(countryCode) when the country filter changes.
//    @onChangeYear/@onChangeMonth/@onChangeDay - callback(value) when the
//                       respective period filter level changes.
//    @onResetDate      - callback() that clears the period filter (used by
//                       "Remove filters").
//    @groupedByPeriod  - true when the server orders ongoing/upcoming events
//                       before past ones: the list then gets a heading for
//                       each group, but only when both groups are present.
// ============================================================================

import Component from "@glimmer/component";
import { tracked } from "@glimmer/tracking";
import { hash } from "@ember/helper";
import { on } from "@ember/modifier";
import { action } from "@ember/object";
import didInsert from "@ember/render-modifiers/modifiers/did-insert";
import didUpdate from "@ember/render-modifiers/modifiers/did-update";
import willDestroy from "@ember/render-modifiers/modifiers/will-destroy";
import { schedule } from "@ember/runloop";
import { service } from "@ember/service";
import { trustHTML } from "@ember/template";
import ComboBox from "discourse/select-kit/components/combo-box";
import { escapeExpression } from "discourse/lib/utilities";
import DButton from "discourse/ui-kit/d-button";
import dIcon from "discourse/ui-kit/helpers/d-icon";
import { i18n } from "discourse-i18n";
import periodHeadings from "../lib/discourse-maps-period-headings.js";
import formatDateRange, {
  formatDateParts,
} from "../lib/discourse-maps-date-range.js";
import {
  localizedCountryName,
  siteLocale,
} from "../lib/discourse-maps-provider.js";
import DiscourseMapsDateFilter from "./discourse-maps-date-filter.gjs";
import DiscourseMapsMap from "./discourse-maps-map.gjs";

// How many topics to show at a time in the list (scroll loading).
const PAGE_SIZE = 10;

// Starts loading the next topics this far before the end of the list, so
// the list grows before the user reaches the bottom.
const LOAD_MORE_MARGIN = "0px 0px 300px 0px";

// historyStore key for how many topics of the list were loaded: going
// back to the page reloads as many, otherwise the page would be too short
// for the core to restore the scroll position. Tied to the @topics array
// it was counted on, which the route restores identical in that case.
const VISIBLE_COUNT_STORE_KEY = "discourse-maps-visible-count";

// Fallback color for the map pin when the topic has no category (or the
// category has no color).
const DEFAULT_MARKER_COLOR = "#0088CC";

// Thresholds for the relative format (seconds -> unit), same approach as
// the MDN recipe for Intl.RelativeTimeFormat: no external dependency, so
// no risk of inheriting an "Invalid date" from other utilities.
const RELATIVE_TIME_DIVISIONS = [
  { amount: 60, unit: "second" },
  { amount: 60, unit: "minute" },
  { amount: 24, unit: "hour" },
  { amount: 7, unit: "day" },
  { amount: 4.34524, unit: "week" },
  { amount: 12, unit: "month" },
  { amount: Number.POSITIVE_INFINITY, unit: "year" },
];

export default class MapPage extends Component {
  @service site;
  @service siteSettings;
  @service currentUser;
  @service composer;
  @service historyStore;

  @tracked visibleCount = this.#storedVisibleCount();

  // On mobile the filters are enclosed in a collapsible block, closed by
  // default: they open with the "Filters" button below the title. On
  // desktop the button is hidden via CSS and the filters are always visible.
  @tracked filtersExpanded = false;

  observer = null;

  // New result from the server (new filters): pagination starts over.
  // Run from {{didUpdate}}, outside the render tracking cycle, to avoid
  // Ember's backtracking error.
  resetPaging = () => {
    this.visibleCount = this.#storedVisibleCount();
  };

  toggleFilters = () => {
    this.filtersExpanded = !this.filtersExpanded;
  };

  // The ComboBox is configured with a "none" option (label "All
  // categories"/"Tags"/"Countries") to deselect the filter. With
  // @valueProperty="name" (tags) that option ends up with
  // the same valueProperty and nameProperty ("name"): select-kit ends up
  // reporting the translated label as the value instead of null (a known
  // bug in its internal defaultItem utility, which overwrites the value
  // when the two properties coincide). By validating the value against
  // the list of available options, a value that doesn't match any of
  // them (including that spurious label) is treated as "no filter"
  // instead of ending up in the query string.
  handleCategoryChange = (value) => {
    const categoryId = Number(value);
    const isValid = this.availableCategories.some((c) => c.id === categoryId);
    this.args.onChangeCategory(isValid ? categoryId : null);
  };

  handleTagChange = (value) => {
    const isValid = this.availableTags.some((t) => t.name === value);
    this.args.onChangeTags(isValid ? [value] : []);
  };

  handleCountryChange = (value) => {
    const isValid = this.availableCountries.some((c) => c.id === value);
    this.args.onChangeCountry(isValid ? value : null);
  };

  handleYearChange = (value) => {
    this.args.onChangeYear(value ?? null);
  };

  handleMonthChange = (value) => {
    this.args.onChangeMonth(value ?? null);
  };

  handleDayChange = (value) => {
    this.args.onChangeDay(value ?? null);
  };

  // Clears all filters, period included: shows all geolocated topics,
  // with no category/tag/country/date filter.
  resetFilters = () => {
    this.args.onChangeCategory(null);
    this.args.onChangeTags([]);
    this.args.onChangeCountry(null);
    this.args.onResetDate();
  };

  loadMore = () => {
    if (this.hasMore) {
      this.visibleCount = Math.min(this.visibleCount + PAGE_SIZE, this.rows.length);
      this.historyStore.set(VISIBLE_COUNT_STORE_KEY, {
        topics: this.args.topics,
        count: this.visibleCount,
      });
    }
  };

  // Observes the sentinel at the bottom of the list: when it gets within
  // LOAD_MORE_MARGIN of the viewport, it loads the next group of topics.
  setupObserver = (element) => {
    this.observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          this.loadMore();
          schedule("afterRender", () => this.#reobserve(element));
        }
      },
      { rootMargin: LOAD_MORE_MARGIN }
    );
    this.observer.observe(element);
  };

  teardownObserver = () => {
    this.observer?.disconnect();
    this.observer = null;
  };

  // Categories to offer in the filter: only those present among the
  // topics that can be shown (given by the server), not all the forum's categories.
  get availableCategories() {
    const ids = this.args.filters?.category_ids || [];
    return (this.site.categories || [])
      .filter((c) => ids.includes(c.id))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // Category ComboBox rows: when the category has an icon (icon badge
  // style), select-kit draws a <svg><use href="#name"></use></svg> inside
  // the row (.select-kit-row), but with no color at all: here we generate
  // a CSS rule per row (scoped on data-value, the category's id) that
  // colors that icon with the category's native color. Nothing to
  // validate on the id (it's always a number); the color, on the other
  // hand, comes from Discourse's admin, so we still check it before
  // interpolating it into CSS.
  get categoryRowIconStyles() {
    const rules = this.availableCategories
      .filter((c) => /^[0-9a-fA-F]{3,8}$/.test(c.color || ""))
      .map(
        (c) =>
          `.discourse-maps-filters__category .select-kit-row[data-value="${c.id}"] svg use { fill: #${c.color}; }`
      )
      .join("\n");
    return trustHTML(rules);
  }

  // Value for the category ComboBox: @categoryId comes from the query
  // string (so always as a string), but category ids are numbers.
  // Without this conversion the ComboBox doesn't find the matching row
  // and shows the id instead of the name. If the id is no longer among
  // the available ones we return null instead of showing a value that
  // can't be resolved.
  get categoryIdValue() {
    const raw = this.args.categoryId;
    if (raw === null || raw === undefined || raw === "") {
      return null;
    }
    const id = Number(raw);
    return this.availableCategories.some((c) => c.id === id) ? id : null;
  }

  // Tags to offer in the filter: only those present among the topics that
  // can be shown (given by the server as { id, name } objects). They must
  // be passed this way (not simplified to an array of plain strings)
  // because the ComboBox:
  //  - deduplicates the content internally using item[valueProperty]: on
  //    plain strings that key is always undefined for each of them (it
  //    would collapse them all into a single entry);
  //  - if valueProperty is disabled to avoid the dedup, the selected
  //    value becomes an array (content.filter(...)) instead of a single
  //    item, and the label no longer resolves (it stays empty).
  // With @valueProperty="name" in the template, the dedup and comparison
  // key is the name (unique per row): neither problem shows up.
  get availableTags() {
    return this.args.filters?.tags || [];
  }

  // Only one tag selectable at a time, like the category. We return null
  // if the tag is no longer among the available ones.
  get selectedTagName() {
    const name = (this.args.selectedTags && this.args.selectedTags[0]) || null;
    return name && this.availableTags.some((t) => t.name === name) ? name : null;
  }

  // Countries to offer in the filter: only those present among the
  // topics that can be shown (given by the server as { id, name }
  // objects), for the same reason as the tags (above).
  //
  // The id is the ISO 3166-1 alpha-2 code and the name the server sends
  // is just what the provider returned when the topic was saved, in
  // whatever language was in force then: we always render the name from
  // the code in the site's language, so the same country can't appear
  // twice ("Italia" / "Italy"). The server's name only survives for
  // topics saved before the code was stored.
  get availableCountries() {
    return (this.args.filters?.countries || [])
      .map((country) => ({
        id: country.id,
        name: localizedCountryName(country.id, this.siteSettings) || country.name,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, siteLocale(this.siteSettings)));
  }

  // Selected country: null if it's no longer among the available ones.
  get selectedCountryCode() {
    const code = this.args.countryCode || null;
    return code && this.availableCountries.some((c) => c.id === code) ? code : null;
  }

  // A filter is "active" based on the state passed by the route (URL),
  // not on what the ComboBox manages to show: otherwise, if the selected
  // value is no longer among the available options, the filter would
  // still be active (topics remain filtered) but the reset button would
  // stay disabled.
  get hasActiveFilters() {
    return (
      Boolean(this.args.categoryId) ||
      Boolean(this.args.selectedTags && this.args.selectedTags.length) ||
      Boolean(this.args.countryCode) ||
      Boolean(this.args.year) ||
      Boolean(this.args.upcoming)
    );
  }

  // How many filters are active: shown on the mobile toggle button, so
  // the user knows filters are applied even with the block closed. The
  // period (year/month/day, or upcoming) counts as a single filter,
  // regardless of its level of detail.
  get activeFilterCount() {
    let count = 0;
    if (this.args.categoryId) {
      count++;
    }
    if (this.args.selectedTags && this.args.selectedTags.length) {
      count++;
    }
    if (this.args.countryCode) {
      count++;
    }
    if (this.args.year || this.args.upcoming) {
      count++;
    }
    return count;
  }

  get filtersToggleLabel() {
    const base = i18n("discourse_maps.filters.toggle");
    return this.activeFilterCount ? `${base} (${this.activeFilterCount})` : base;
  }

  // Years available in the period filter: options computed by the server
  // on the topics that can be shown, with the category/tag/country
  // filters already applied.
  get availableYears() {
    return this.args.filters?.years || [];
  }

  // @year comes from the query string (always a string): same treatment
  // as categoryIdValue, to make the value match the numeric type
  // expected by the ComboBox.
  get selectedYear() {
    const raw = this.args.year;
    if (raw === null || raw === undefined || raw === "") {
      return null;
    }
    const year = Number(raw);
    return this.availableYears.some((y) => y.id === year) ? year : null;
  }

  // Available months (depend on the selected year, see plugin.rb): the
  // month name is localized client-side with Intl, the server only
  // returns the number (1-12).
  get availableMonths() {
    const months = this.args.filters?.months || [];
    const formatter = new Intl.DateTimeFormat(
      document.documentElement.lang || undefined,
      { month: "long" }
    );
    return months.map((m) => ({
      id: m.id,
      name: formatter.format(new Date(2000, m.id - 1, 1)),
    }));
  }

  get selectedMonth() {
    const raw = this.args.month;
    if (raw === null || raw === undefined || raw === "") {
      return null;
    }
    const month = Number(raw);
    return this.availableMonths.some((m) => m.id === month) ? month : null;
  }

  // Available days (depend on the selected year+month, see plugin.rb).
  get availableDays() {
    return this.args.filters?.days || [];
  }

  get selectedDay() {
    const raw = this.args.day;
    if (raw === null || raw === undefined || raw === "") {
      return null;
    }
    const day = Number(raw);
    return this.availableDays.some((d) => d.id === day) ? day : null;
  }

  // The "New topic" button is visible only to admins and members of the
  // groups given in the discourse_maps_new_topic_groups setting (list of
  // group ids separated by "|", empty = admins only).
  get canCreateTopic() {
    const user = this.currentUser;
    if (!user) {
      return false;
    }
    if (user.admin) {
      return true;
    }

    const allowedGroupIds = (this.siteSettings.discourse_maps_new_topic_groups || "")
      .split("|")
      .filter(Boolean)
      .map(Number);
    if (!allowedGroupIds.length) {
      return false;
    }

    return (user.groups || []).some((g) => allowedGroupIds.includes(g.id));
  }

  // True when the period filter is set to exactly today's date (the
  // default on the very first page load, see routes/map.js): used both
  // for the empty-list message and for the "Today" label of the date
  // filter. Based on the "raw" parameters (this.args.year/month/day,
  // from the query string) and not on this.selectedDay/etc., which
  // instead clear the day if it's not among the available options (no
  // topic that day) — which would then often happen exactly in the
  // "today" case, defeating the comparison.
  // @year/@month/@day arrive as strings from the query string, hence the
  // conversion to Number.
  get isTodayFilter() {
    const { year, month, day } = this.args;
    if (!year || !month || !day) {
      return false;
    }
    const today = new Date();
    return (
      Number(year) === today.getFullYear() &&
      Number(month) === today.getMonth() + 1 &&
      Number(day) === today.getDate()
    );
  }

  // True when the "upcoming" (today onward, no end date) period is in
  // effect: the other possible default on the very first page load (see
  // routes/map.js), used for the "From today onwards" label of the date
  // filter and for the dedicated empty-list message.
  get isUpcomingFilter() {
    return Boolean(this.args.upcoming) && !this.args.year;
  }

  // Only topics with a valid location (for the map and the list). The
  // map always shows the entire filtered result, regardless of the
  // pagination of the list below.
  get locatedTopics() {
    return (this.args.topics || []).filter(
      (t) => t.location && t.location.lat && t.location.lng
    );
  }

  // Markers for the map, with an HTML popup (title + category + tags,
  // both clickable). The title has a dedicated class
  // (discourse-maps-popup__title) so it can be styled separately from
  // the rest of the popup's content.
  get markers() {
    return this.locatedTopics.map((topic) => {
      const category = this.category(topic.category_id);

      // The title is already "display: block" via CSS: a <br> after it
      // would only add an extra empty line. It must be joined without a
      // <br>, while category and tags (if both present) stay separated
      // by <br>, one line each.
      const title =
        `<strong class="discourse-maps-popup__title">` +
        `<a href="${escapeExpression(topic.url)}">${topic.fancy_title || escapeExpression(topic.title)}</a>` +
        `</strong>`;

      const lines = [];
      const dateRange = formatDateRange(topic.location);
      if (dateRange) {
        lines.push(dateRange);
      }

      if (category) {
        lines.push(
          `${i18n("discourse_maps.popup.category")} ` +
            `<a href="${escapeExpression(category.url)}">${escapeExpression(category.name)}</a>`
        );
      }

      if (topic.tags?.length) {
        const tagLinks = topic.tags
          .map(
            (tag) =>
              `<a href="/tag/${escapeExpression(tag)}">${escapeExpression(tag)}</a>`
          )
          .join(", ");
        lines.push(`${i18n("discourse_maps.popup.tags")} ${tagLinks}`);
      }

      return {
        lat: topic.location.lat,
        lng: topic.location.lng,
        popupHtml: title + lines.join("<br>"),
        color: category?.color ? `#${category.color}` : DEFAULT_MARKER_COLOR,
      };
    });
  }

  // Rows for the list below the map: category/tags as links, statistics
  // (views, likes, comments, activity) like in the native topic list.
  get rows() {
    const rows = this.locatedTopics.map((topic) => {
      const category = this.category(topic.category_id);
      const tags = topic.tags || [];

      // "category-<slug>"/"tag-<slug>" classes on the list item, useful
      // for external themes/CSS to customize the look based on category
      // and tags (a tag's slug in Discourse is the tag's name itself).
      const itemClass = [
        category?.slug ? `category-${category.slug}` : null,
        ...tags.map((tag) => `tag-${tag}`),
      ]
        .filter(Boolean)
        .join(" ");

      return {
        topic,
        category,
        itemClass,
        categoryStyle: category
          ? trustHTML(
              `--category-badge-color: #${category.color};--category-badge-text-color: #${category.text_color};`
            )
          : null,
        tags: tags.map((tag) => ({
          name: tag,
          url: `/tag/${tag}`,
        })),
        commentsCount: Math.max((topic.posts_count || 1) - 1, 0),
        activityDate: this.formatActivityDate(topic),
        dateParts: formatDateParts(topic.location),
      };
    });

    this.#addPeriodHeadings(rows);
    return rows;
  }

  #addPeriodHeadings(rows) {
    if (!this.args.groupedByPeriod) {
      return;
    }

    const headings = periodHeadings(rows.map((row) => row.topic));
    if (!headings) {
      return;
    }

    for (const row of rows) {
      if (row.topic.id === headings.currentId) {
        row.heading = i18n("discourse_maps.list.heading_current");
      } else if (row.topic.id === headings.pastId) {
        row.heading = i18n("discourse_maps.list.heading_past");
      }
    }
  }

  // Subset of rows actually visible (scroll pagination).
  get visibleRows() {
    return this.rows.slice(0, this.visibleCount);
  }

  get hasMore() {
    return this.visibleCount < this.rows.length;
  }

  // Each filter shows it's applied (see .discourse-maps-filters__item--active
  // in the stylesheet), based on the URL state like hasActiveFilters.
  get categoryFilterClass() {
    return this.#filterClass("category", Boolean(this.args.categoryId));
  }

  get tagsFilterClass() {
    return this.#filterClass("tags", Boolean(this.args.selectedTags?.length));
  }

  get countriesFilterClass() {
    return this.#filterClass("countries", Boolean(this.args.countryCode));
  }

  get dateFilterClass() {
    return this.#filterClass(
      "date",
      Boolean(this.args.year) || Boolean(this.args.upcoming)
    );
  }

  // Returns the category (with url and name) given its id (or null).
  category(categoryId) {
    if (!categoryId) {
      return null;
    }
    return this.site.categories?.find((c) => c.id === categoryId) || null;
  }

  @action
  async createTopic() {
    // We tell the server that the topic originates from the "New topic"
    // button on /mappa: the "map" tag will be assigned regardless, even if
    // the user doesn't add a location from the composer (see
    // on(:post_created) in plugin.rb). Passing the tag here via `tags:`
    // wouldn't work for non-staff users: the tag group is staff-only, so
    // `composer.filterTags` would silently remove it.
    await this.composer.openNewTopic();
    this.composer.model.set("discourse_maps_from_map", true);
  }

  // Activity date shown in the list: prefers the last post, falling back
  // to the topic's creation date. If the received value isn't a valid
  // date we don't show it, instead of risking an "Invalid date". The
  // relative format is computed here (native Intl.RelativeTimeFormat),
  // without depending on other date utilities.
  formatActivityDate(topic) {
    const raw = topic.last_posted_at || topic.created_at;
    if (!raw) {
      return null;
    }

    const date = new Date(raw);
    const time = date.getTime();
    if (Number.isNaN(time)) {
      return null;
    }

    let duration = (time - Date.now()) / 1000;

    for (const division of RELATIVE_TIME_DIVISIONS) {
      if (Math.abs(duration) < division.amount) {
        const formatter = new Intl.RelativeTimeFormat(
          document.documentElement.lang || undefined,
          { numeric: "auto" }
        );
        return formatter.format(Math.round(duration), division.unit);
      }
      duration /= division.amount;
    }

    return null;
  }

  // The observer only reports changes: if the sentinel is still near the
  // viewport after loading (short page, tall screen), observing it again
  // reports it at once and loads the next group without scrolling.
  #reobserve(element) {
    if (this.observer && element.isConnected) {
      this.observer.unobserve(element);
      this.observer.observe(element);
    }
  }

  #filterClass(name, active) {
    return `discourse-maps-filters__${name}${active ? " discourse-maps-filters__item--active" : ""}`;
  }

  #storedVisibleCount() {
    const stored = this.historyStore.get(VISIBLE_COUNT_STORE_KEY);
    return stored?.topics === this.args.topics ? stored.count : PAGE_SIZE;
  }

  <template>
    <div class="discourse-maps-page" {{didUpdate this.resetPaging @topics}}>
      <h1 class="discourse-maps-page__title">{{i18n "discourse_maps.page_title"}}</h1>

      {{! Actions row visible only on mobile (hidden via CSS on desktop):
          the toggle opens/closes the filters block below, "New post"
          always stays visible (it's not inside the collapsible block)
          at the opposite end of the same row. }}
      <div class="discourse-maps-mobile-actions">
        <DButton
          aria-controls="discourse-maps-filters"
          aria-expanded={{if this.filtersExpanded "true" "false"}}
          class="btn-default discourse-maps-filters-toggle"
          @action={{this.toggleFilters}}
          @icon={{if this.filtersExpanded "angle-up" "angle-down"}}
          @translatedLabel={{this.filtersToggleLabel}}
        />

        {{#if this.canCreateTopic}}
          <DButton
            class="btn btn-icon-text d-combo-button-button btn-default
              discourse-maps-filters__new-topic discourse-maps-filters__new-topic--mobile"
            @action={{this.createTopic}}
            @icon="far-pen-to-square"
            @label="discourse_maps.filters.new_topic"
          />
        {{/if}}
      </div>

      {{! Filters: category and tags, only those present among the listed
          topics. On mobile "is-collapsed" hides them until the toggle is used. }}
      <div
        class="discourse-maps-filters {{unless this.filtersExpanded 'is-collapsed'}}"
        id="discourse-maps-filters"
      >
        <style>{{this.categoryRowIconStyles}}</style>

        <ComboBox
          class={{this.categoryFilterClass}}
          @content={{this.availableCategories}}
          @onChange={{this.handleCategoryChange}}
          @options={{hash none="discourse_maps.filters.all_categories"}}
          @value={{this.categoryIdValue}}
        />

        <ComboBox
          class={{this.tagsFilterClass}}
          @content={{this.availableTags}}
          @onChange={{this.handleTagChange}}
          @options={{hash none="discourse_maps.filters.all_tags"}}
          @value={{this.selectedTagName}}
          @valueProperty="name"
        />

        <ComboBox
          class={{this.countriesFilterClass}}
          @content={{this.availableCountries}}
          @onChange={{this.handleCountryChange}}
          @options={{hash none="discourse_maps.filters.all_countries"}}
          @value={{this.selectedCountryCode}}
        />

        <DiscourseMapsDateFilter
          class={{this.dateFilterClass}}
          @availableDays={{this.availableDays}}
          @availableMonths={{this.availableMonths}}
          @availableYears={{this.availableYears}}
          @day={{this.selectedDay}}
          @isToday={{this.isTodayFilter}}
          @isUpcoming={{this.isUpcomingFilter}}
          @month={{this.selectedMonth}}
          @onSelectDay={{this.handleDayChange}}
          @onSelectMonth={{this.handleMonthChange}}
          @onSelectYear={{this.handleYearChange}}
          @year={{this.selectedYear}}
        />

        <button
          class="btn btn-icon-text d-page-action-button btn-small btn-danger discourse-maps-filters__reset
            {{unless this.hasActiveFilters 'disabled'}}"
          disabled={{if this.hasActiveFilters false true}}
          type="button"
          {{on "click" this.resetFilters}}
        >
          {{i18n "discourse_maps.filters.reset"}}
        </button>

        {{#if this.canCreateTopic}}
          <DButton
            class="btn btn-icon-text d-combo-button-button btn-default discourse-maps-filters__new-topic"
            @action={{this.createTopic}}
            @icon="far-pen-to-square"
            @label="discourse_maps.filters.new_topic"
          />
        {{/if}}
      </div>

      {{! Map with all the pins of the filtered result. }}
      <DiscourseMapsMap @interactive={{true}} @markers={{this.markers}} />

      {{! The server caps the result (discourse_maps_max_topics): say so,
          otherwise older topics would silently be missing. }}
      {{#if @truncated}}
        <p class="discourse-maps-page__truncated alert alert-info">
          {{i18n "discourse_maps.list.truncated" count=@maxTopics}}
        </p>
      {{/if}}

      {{! List of geolocated topics (ordered by date, scroll-paginated). }}
      <div class="discourse-maps-list">
        {{#each this.visibleRows as |row|}}
          {{#if row.heading}}
            <h2 class="discourse-maps-list__heading">{{row.heading}}</h2>
          {{/if}}
          <div class="discourse-maps-list__item {{row.itemClass}} {{if row.topic.visited 'visited'}}">
            <div class="discourse-maps-list__thumbnail">
              <a aria-label={{row.topic.title}} href={{row.topic.url}} role="img">
                {{#if row.topic.image_url}}
                  <img alt="" loading="lazy" src={{row.topic.image_url}} />
                {{else}}
                  <div class="thumbnail-placeholder">
                    {{dIcon "globe"}}
                  </div>
                {{/if}}
              </a>
            </div>

            <div class="discourse-maps-list__content" style="display: flex; flex-direction: column; align-items: flex-start;">
              <a class="discourse-maps-list__title" href={{row.topic.url}}>
                {{row.topic.title}}
              </a>

              {{#if row.dateParts}}
                <div class="discourse-maps-list__date" style="order: -1;">
                  <span class="discourse-maps-list__date-value">{{row.dateParts.start}}</span>
                  {{#unless row.dateParts.sameDay}}
                    <span aria-hidden="true" class="discourse-maps-list__date-separator">–</span>
                    <span class="discourse-maps-list__date-value">{{row.dateParts.end}}</span>
                  {{/unless}}
                </div>
              {{/if}}

              <div class="discourse-maps-list__meta">
                {{#if row.category}}
                  <a
                    class="badge-category__wrapper"
                    href={{row.category.url}}
                    style={{row.categoryStyle}}
                  >
                    <span class="badge-category --style-square">
                      <span class="badge-category__name">{{row.category.name}}</span>
                    </span>
                  </a>
                {{/if}}

                {{#if row.tags.length}}
                  <ul aria-label="Tags" class="discourse-tags">
                    {{#each row.tags as |tag|}}
                      <li><a class="discourse-tag simple" href={{tag.url}}>{{tag.name}}</a></li>
                    {{/each}}
                  </ul>
                {{/if}}
              </div>
            </div>

            <div class="discourse-maps-list__stats">
              <span class="discourse-maps-list__stat">
                {{dIcon "eye"}}<span class="number">{{row.topic.views}}</span>
              </span>
              <span class="discourse-maps-list__stat">
                {{dIcon "heart"}}<span class="number">{{row.topic.like_count}}</span>
              </span>
              <span class="discourse-maps-list__stat">
                {{dIcon "comment"}}<span class="number">{{row.commentsCount}}</span>
              </span>
              {{#if row.activityDate}}
                <span class="discourse-maps-list__relative-date">{{row.activityDate}}</span>
              {{/if}}
            </div>
          </div>
        {{else}}
          <p class="discourse-maps-list__empty">
            {{#if this.isTodayFilter}}
              {{i18n "discourse_maps.list.empty_today"}}
            {{else if this.isUpcomingFilter}}
              {{i18n "discourse_maps.list.empty_upcoming"}}
            {{else}}
              {{i18n "discourse_maps.list.empty"}}
            {{/if}}
          </p>
        {{/each}}

        {{#if this.hasMore}}
          <div
            class="discourse-maps-list__sentinel"
            {{didInsert this.setupObserver}}
            {{willDestroy this.teardownObserver}}
          ></div>
        {{/if}}
      </div>
    </div>
  </template>
}
