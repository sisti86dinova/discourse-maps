// ============================================================================
//  Discourse Maps - /mappa client route.
//
//  Loads from the server (/mappa.json endpoint) the list of topics with the
//  map tag and their location, to be shown on the map and in the list.
// ============================================================================

import { service } from "@ember/service";
import { ajax } from "discourse/lib/ajax";
import DiscourseRoute from "discourse/routes/discourse";
import { i18n } from "discourse-i18n";
import { MAP_PATH } from "../lib/discourse-maps-paths.js";

// historyStore key for the last /mappa.json response, so going back to
// the page shows the exact list (and length) that was left, letting the
// core restore the scroll position on it.
const MODEL_STORE_KEY = "discourse-maps-model";

export default class MapRoute extends DiscourseRoute {
  @service historyStore;
  @service router;
  @service siteSettings;

  // Filters are query params: when they change, we reload the data from the server.
  queryParams = {
    category_id: { refreshModel: true },
    tags: { refreshModel: true },
    countries: { refreshModel: true },
    year: { refreshModel: true },
    month: { refreshModel: true },
    day: { refreshModel: true },
    upcoming: { refreshModel: true },
  };

  // Becomes true after the first entry into the route in this visit: reset
  // by resetController when leaving, so the default kicks in again on the
  // next visit but isn't reapplied if the user manually removes the date
  // filter (the "Remove filters" button) while staying on the page.
  dateDefaultApplied = false;

  async model(params, transition) {
    // First entry into the page in this visit, with no explicit date
    // filter in the URL: we default-filter the list, to avoid showing
    // all geolocated topics at once (potentially thousands). Which
    // default applies - today only, or today and every future event - is
    // the discourse_maps_default_date_filter site setting. The redirect
    // (with the resulting new call to model(), this time with
    // dateDefaultApplied already true) entirely replaces this first
    // pass's ajax request.
    if (!this.dateDefaultApplied) {
      this.dateDefaultApplied = true;

      // Back/forward buttons: the URL is the state the user left, even
      // with no date filter (removed on purpose), so it's kept as is.
      if (
        !this.historyStore.isPoppedState &&
        !params.year &&
        !params.month &&
        !params.day &&
        !params.upcoming
      ) {
        // The redirect targets the same route, only changing the query
        // params: without explicitly aborting the ongoing transition, the
        // router throws an internal TypeError ("Cannot read properties of
        // undefined (reading 'name')") because the transition to the
        // current route hasn't been finalized yet when we try to replace
        // it (known Ember bug, see emberjs/ember.js#18577).
        transition.abort();

        if (this.siteSettings.discourse_maps_default_date_filter === "upcoming") {
          this.router.replaceWith("map", { queryParams: { upcoming: true } });
        } else {
          const today = new Date();
          this.router.replaceWith("map", {
            queryParams: {
              year: today.getFullYear(),
              month: today.getMonth() + 1,
              day: today.getDate(),
            },
          });
        }
        return;
      }
    }

    // We only send the server the filters that are actually set.
    const data = {};
    if (params.category_id) {
      data.category_id = params.category_id;
    }
    if (params.tags) {
      data.tags = params.tags;
    }
    if (params.countries) {
      data.countries = params.countries;
    }
    if (params.year) {
      data.year = params.year;
    }
    if (params.month) {
      data.month = params.month;
    }
    if (params.day) {
      data.day = params.day;
    }
    if (params.upcoming) {
      data.upcoming = true;
    }

    const key = JSON.stringify(data);
    const stored = this.historyStore.get(MODEL_STORE_KEY);
    if (this.historyStore.isPoppedState && stored?.key === key) {
      return stored.model;
    }

    const model = await ajax(`${MAP_PATH}.json`, { data });
    this.historyStore.set(MODEL_STORE_KEY, { key, model });
    return model;
  }

  // Filters are tied to the query string, so by nature they're "sticky":
  // without this hook, leaving /mappa and coming back with a plain link (no
  // parameters, e.g. from the sidebar) the controller would still keep
  // the previous visit's values. Ember calls resetController when leaving
  // the route (isExiting): here we clear the filters so the page always
  // starts fresh, unless the destination URL explicitly carries
  // parameters (shared link, bookmark, etc.).
  resetController(controller, isExiting) {
    if (isExiting) {
      controller.set("category_id", null);
      controller.set("tags", null);
      controller.set("countries", null);
      controller.set("year", null);
      controller.set("month", null);
      controller.set("day", null);
      controller.set("upcoming", null);
      this.dateDefaultApplied = false;
    }
  }

  // Page title (browser tab / breadcrumb).
  titleToken() {
    return i18n("discourse_maps.page_title");
  }
}
