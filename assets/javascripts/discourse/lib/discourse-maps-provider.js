// ============================================================================
//  Discourse Maps - Abstraction of the map and geocoding providers.
//
//  This module isolates all the logic specific to the two supported
//  providers:
//    - "locationiq" : OpenStreetMap tiles via Leaflet + REST geocoding
//    - "google"     : Google Maps JavaScript API + Geocoder JS
//
//  The goal is for the rest of the plugin (composer, /mappa page) to always
//  use the same public functions, without knowing which provider is active:
//    - geocodeAddress(address, siteSettings) -> { lat, lng, display_name }
//    - createMap(element, options)          -> { instance, destroy() }
// ============================================================================

import loadScript from "discourse/lib/load-script";
import { escapeExpression } from "discourse/lib/utilities";

// Leaflet is vendored in the plugin (public/leaflet/) instead of being
// loaded from an external CDN (unpkg): the forum might run behind a
// private network without internet access for static libraries. The
// geocoding/tile providers (LocationIQ, Google, OpenStreetMap) remain
// live services and still require access to the external network.
const LEAFLET_JS = "/plugins/discourse-maps/leaflet/leaflet.js";
const LEAFLET_CSS = "/plugins/discourse-maps/leaflet/leaflet.css";

// Default view (center of Italy) when there are no valid coordinates.
const DEFAULT_CENTER = { lat: 41.9, lng: 12.5 };
const DEFAULT_ZOOM = 5;
// Exported: the topic's static map uses the same zoom for visual
// consistency with the single-marker interactive map.
export const SINGLE_MARKER_ZOOM = 15;

// Lower limit for the /mappa page's interactive map: prevents zooming out
// to the point where the world tiles become smaller than the container,
// leaving blank bars around them.
const MIN_ZOOM = 1.5;

// Fallback color for markers without a category (or a category with no color).
// Exported because the pin overlaid on the static map (on the topic page)
// must also have the same fallback size/color as the interactive map's markers.
export const DEFAULT_MARKER_COLOR = "#0088CC";
export const MARKER_WIDTH = 25;
export const MARKER_HEIGHT = 41;

// Markers with the same coordinates (rounded to this precision, ~1m) are
// grouped into a single numbered "cluster" pin.
const CLUSTER_PRECISION = 5;
const CLUSTER_SIZE = 32;
// Radius (in screen pixels) used to lay out the pins when an opened
// cluster is "spiderfied": it doesn't depend on the zoom level, so the
// pins stay readable and clickable even if the original coordinates are
// identical.
const SPIDERFY_RADIUS = 45;
const SPIDERFY_RING_CAPACITY = 8;
// Positions closer than this on screen (in pixels) are merged into a
// numbered cluster that zooms in on click. From CLUSTER_MAX_ZOOM on (street
// level) every position gets its own pin, otherwise nearby but distinct
// positions could never be told apart.
const CLUSTER_RADIUS = 60;
const CLUSTER_MAX_ZOOM = 17;

// ---------------------------------------------------------------------------
//  Colored "pin" marker (SVG), used both by Leaflet (as a divIcon) and by
//  Google Maps (as a data-URI icon): the fill matches the topic category's
//  native color, falling back to DEFAULT_MARKER_COLOR.
// ---------------------------------------------------------------------------
function markerSvg(color) {
  const fill = color || DEFAULT_MARKER_COLOR;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${MARKER_WIDTH}" height="${MARKER_HEIGHT}" ` +
    `viewBox="0 0 25 41">` +
    `<path fill="${fill}" stroke="#ffffff" stroke-width="1.5" ` +
    `d="M12.5 0C5.6 0 0 5.6 0 12.5 0 20 12.5 41 12.5 41S25 20 25 12.5C25 5.6 19.4 0 12.5 0Z"/>` +
    `<circle cx="12.5" cy="12.5" r="4.5" fill="#ffffff"/>` +
    `</svg>`
  );
}

// ---------------------------------------------------------------------------
//  "Cluster" marker (numbered circle), used when multiple points share the
//  same coordinates: shows how many topics are at that location.
// ---------------------------------------------------------------------------
function clusterSvg(count, color) {
  const fill = color || DEFAULT_MARKER_COLOR;
  const r = CLUSTER_SIZE / 2;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CLUSTER_SIZE}" height="${CLUSTER_SIZE}" ` +
    `viewBox="0 0 ${CLUSTER_SIZE} ${CLUSTER_SIZE}">` +
    `<circle cx="${r}" cy="${r}" r="${r - 2}" fill="${fill}" stroke="#ffffff" stroke-width="2"/>` +
    `<text x="50%" y="52%" text-anchor="middle" dominant-baseline="middle" ` +
    `fill="#ffffff" font-size="13" font-weight="700" font-family="sans-serif">${count}</text>` +
    `</svg>`
  );
}

// ---------------------------------------------------------------------------
//  Groups the markers that share the same position (coordinates rounded to
//  CLUSTER_PRECISION decimals, ~1 meter of tolerance).
// ---------------------------------------------------------------------------
function groupMarkersByPosition(points) {
  const groups = new Map();
  points.forEach((m) => {
    const key = `${m.lat.toFixed(CLUSTER_PRECISION)},${m.lng.toFixed(CLUSTER_PRECISION)}`;
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(m);
  });
  return [...groups.values()];
}

// Merges the position groups within CLUSTER_RADIUS pixels of each other at
// the given zoom. toPixel(point, zoom) returns world pixel coordinates, so
// the result only changes with the zoom, not with panning.
function clusterGroupsByDistance(groups, zoom, toPixel) {
  if (zoom >= CLUSTER_MAX_ZOOM) {
    return groups.map((group) => [group]);
  }
  const clusters = [];
  groups.forEach((group) => {
    const p = toPixel(group[0], zoom);
    const near = clusters.find(
      (c) => Math.hypot(c.x - p.x, c.y - p.y) <= CLUSTER_RADIUS
    );
    if (near) {
      near.groups.push(group);
    } else {
      clusters.push({ x: p.x, y: p.y, groups: [group] });
    }
  });
  return clusters.map((c) => c.groups);
}

function averagePosition(points) {
  const lat = points.reduce((sum, m) => sum + m.lat, 0) / points.length;
  const lng = points.reduce((sum, m) => sum + m.lng, 0) / points.length;
  return { lat, lng };
}

// ---------------------------------------------------------------------------
//  Computes the offsets (in pixels) used to lay out the markers of an
//  opened cluster, radially over one or more concentric rings depending on
//  how many points need to be shown.
// ---------------------------------------------------------------------------
function spiderfyOffsets(count) {
  const offsets = [];
  let placed = 0;
  let ring = 0;
  while (placed < count) {
    const ringCount = Math.min(SPIDERFY_RING_CAPACITY + ring * 4, count - placed);
    const radius = SPIDERFY_RADIUS * (ring + 1);
    for (let i = 0; i < ringCount; i++) {
      const angle = (2 * Math.PI * i) / ringCount;
      offsets.push({ dx: radius * Math.cos(angle), dy: radius * Math.sin(angle) });
    }
    placed += ringCount;
    ring++;
  }
  return offsets;
}

// ---------------------------------------------------------------------------
//  Utility: loads an external stylesheet only once.
// ---------------------------------------------------------------------------
function loadCss(url) {
  if (document.querySelector(`link[href="${url}"]`)) {
    return;
  }
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = url;
  document.head.appendChild(link);
}

// ---------------------------------------------------------------------------
//  Lazy loading of the provider libraries.
// ---------------------------------------------------------------------------
// Another plugin (e.g. Locations) may already have Leaflet on the page,
// together with its own extensions (markercluster): loading our copy on top
// would replace window.L and break that plugin's maps.
async function ensureLeaflet() {
  if (window.L?.map) {
    return window.L;
  }
  loadCss(LEAFLET_CSS);
  await loadScript(LEAFLET_JS);
  return window.L;
}

async function ensureGoogle(apiKey, language) {
  if (window.google && window.google.maps) {
    return window.google;
  }
  const langParam = language ? `&language=${encodeURIComponent(language)}` : "";
  await loadScript(
    `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}${langParam}`
  );
  return window.google;
}

// ===========================================================================
//  GEOCODING
// ===========================================================================
//  The user enters the full address in a single free-text field: it's the
//  provider (LocationIQ/Nominatim or Google) that interprets it and
//  returns, besides the coordinates, the structured components from which
//  we extract the country (used by the /mappa page's country filter).
//
//  The country is identified by its ISO 3166-1 alpha-2 code
//  (country_code), never by the provider's name string: the language of
//  that string depends on the typed address and on the request's
//  preferences (e.g. "Italy" if the user writes "... bologna italy"), so
//  using it as the identity would split the same country across several
//  entries of the /mappa filter ("Italia" / "Italy"). The name is derived
//  from the code at display time (see localizedCountryName), so it stays
//  in a single language even for topics saved under a different locale;
//  the name returned here is only kept as a fallback for codes the
//  browser can't resolve.
// ===========================================================================

/**
 * Site language (e.g. "it"), used for geocoding requests, for the country
 * name and for sorting it. Discourse's locale uses an underscore (e.g.
 * "en_GB"), the Intl constructors and the providers want a hyphen.
 * @param {Object} siteSettings - Discourse's site-settings service
 * @returns {string}
 */
export function siteLocale(siteSettings) {
  return (siteSettings.default_locale || "en").replace("_", "-");
}

// Converts an ISO 3166-1 alpha-2 code (e.g. "IT") into the country name in
// the given language (e.g. "Italia"). Returns null if the code is missing
// or unrecognized, so the caller can fall back to the stored name.
function countryNameFromCode(code, locale) {
  if (!code) {
    return null;
  }
  try {
    const upper = code.toUpperCase();
    const name = new Intl.DisplayNames([locale], { type: "region" }).of(upper);
    // For unknown codes .of() returns the code itself.
    return name && name !== upper ? name : null;
  } catch {
    // .of() throws a RangeError on anything that isn't a region code,
    // which is also how a legacy value (a country name) is recognized.
    return null;
  }
}

/**
 * Country name in the site's language for an ISO 3166-1 alpha-2 code.
 * @param {?string} code - e.g. "IT"
 * @param {Object} siteSettings - Discourse's site-settings service
 * @returns {?string} e.g. "Italia", or null if the code isn't a known region
 */
export function localizedCountryName(code, siteSettings) {
  return countryNameFromCode(code, siteLocale(siteSettings));
}

// ISO 3166-1 alpha-2 code as we store it: uppercase, or null.
function normalizeCountryCode(code) {
  return code ? code.toUpperCase() : null;
}

// Geocoding via the LocationIQ REST endpoint (supports CORS).
// "accept-language" forces the site's language in the response
// (display_name); the country is still derived from country_code, not
// from the string.
async function geocodeLocationIQ(query, apiKey, locale) {
  const url =
    `https://us1.locationiq.com/v1/search?key=${encodeURIComponent(apiKey)}` +
    `&q=${encodeURIComponent(query)}&format=json&addressdetails=1&limit=1` +
    `&accept-language=${encodeURIComponent(locale)}`;

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`LocationIQ error (${response.status})`);
  }

  const data = await response.json();
  if (!data || !data.length) {
    throw new Error("not_found");
  }

  const code = normalizeCountryCode(data[0].address?.country_code);

  return {
    lat: parseFloat(data[0].lat),
    lng: parseFloat(data[0].lon),
    display_name: data[0].display_name,
    country_code: code,
    country: countryNameFromCode(code, locale) || data[0].address?.country || null,
  };
}

// Geocoding via the Google Maps JS API's Geocoder (avoids CORS issues).
// The library is loaded with the site's language (consistent
// formatted_address); the country is derived from the short_name (ISO
// code), not from the long_name, whose language depends on how the script
// was loaded.
async function geocodeGoogle(query, apiKey, locale) {
  const google = await ensureGoogle(apiKey, locale);
  const geocoder = new google.maps.Geocoder();

  return new Promise((resolve, reject) => {
    geocoder.geocode({ address: query }, (results, status) => {
      if (status === "OK" && results && results[0]) {
        const location = results[0].geometry.location;
        const countryComponent = results[0].address_components?.find((c) =>
          c.types.includes("country")
        );
        const code = normalizeCountryCode(countryComponent?.short_name);
        resolve({
          lat: location.lat(),
          lng: location.lng(),
          display_name: results[0].formatted_address,
          country_code: code,
          country:
            countryNameFromCode(code, locale) || countryComponent?.long_name || null,
        });
      } else {
        reject(new Error(status || "not_found"));
      }
    });
  });
}

/**
 * Converts an address (free text) into coordinates using the configured
 * provider.
 * @param {string} query - full address entered by the user
 * @param {Object} siteSettings - Discourse's site-settings service
 * @returns {Promise<{lat:number, lng:number, display_name:string, country_code:?string, country:?string}>}
 */
export async function geocodeAddress(query, siteSettings) {
  if (!query || !query.trim()) {
    throw new Error("empty_address");
  }

  const locale = siteLocale(siteSettings);

  if (siteSettings.discourse_maps_provider === "google") {
    return geocodeGoogle(query, siteSettings.discourse_maps_google_api_key, locale);
  }
  return geocodeLocationIQ(
    query,
    siteSettings.discourse_maps_locationiq_api_key,
    locale
  );
}

/**
 * API key of the configured provider.
 * @param {Object} siteSettings - Discourse's site-settings service
 * @returns {string}
 */
export function providerApiKey(siteSettings) {
  return siteSettings.discourse_maps_provider === "google"
    ? siteSettings.discourse_maps_google_api_key
    : siteSettings.discourse_maps_locationiq_api_key;
}

// ===========================================================================
//  STATIC MAP (topic page)
// ===========================================================================
//  A single image (no call to the Leaflet/Google Maps JS, hence no tiles
//  nor "dynamic" quota consumption) centered on the point, with no marker
//  requested from the provider: the category-colored pin is drawn on top
//  via CSS by the component that uses this URL, it's not part of the image.
// ===========================================================================

/**
 * Builds the static image URL for the configured provider.
 * @param {{lat:number, lng:number}} location
 * @param {Object} siteSettings
 * @param {{width?:number, height?:number, zoom?:number}} [options]
 * @returns {string}
 */
export function staticMapUrl(location, siteSettings, options = {}) {
  const { width = 1200, height = 500, zoom = SINGLE_MARKER_ZOOM } = options;
  const { lat, lng } = location;

  if (siteSettings.discourse_maps_provider === "google") {
    const apiKey = siteSettings.discourse_maps_google_api_key;
    return (
      `https://maps.googleapis.com/maps/api/staticmap?center=${lat},${lng}` +
      `&zoom=${zoom}&size=${width}x${height}&key=${encodeURIComponent(apiKey)}`
    );
  }

  const apiKey = siteSettings.discourse_maps_locationiq_api_key;
  return (
    `https://maps.locationiq.com/v3/staticmap?key=${encodeURIComponent(apiKey)}` +
    `&center=${lat},${lng}&zoom=${zoom}&size=${width}x${height}&format=png`
  );
}

// ===========================================================================
//  MAP RENDERING
// ===========================================================================

// Popup content for a marker. Both Leaflet's bindPopup and Google's
// InfoWindow treat a string as HTML (see CVE-2025-69993, unfixed in
// Leaflet 1.9.x): popupHtml must be built by the caller from escaped
// values, while display_name comes from the geocoder (OpenStreetMap data
// anyone can edit) and is always escaped here.
export function popupContent(m) {
  if (m.popupHtml) {
    return m.popupHtml;
  }
  return m.display_name ? escapeExpression(m.display_name) : null;
}

// Normalizes a marker: accepts lat/lng even as strings.
function normalizeMarkers(markers) {
  return (markers || [])
    .map((m) => ({
      ...m,
      lat: parseFloat(m.lat),
      lng: parseFloat(m.lng),
    }))
    .filter((m) => !isNaN(m.lat) && !isNaN(m.lng));
}

// --- Leaflet map (LocationIQ / OpenStreetMap provider) -------------------
async function createLeafletMap(element, { markers, interactive, apiKey, clusterColor }) {
  const L = await ensureLeaflet();

  const map = L.map(element, {
    minZoom: MIN_ZOOM,
    scrollWheelZoom: interactive,
    dragging: interactive,
    zoomControl: interactive,
    doubleClickZoom: interactive,
  });

  // No fallback to the public tile.openstreetmap.org servers: their usage
  // policy forbids heavy use, so a key is required (see hasApiKey).
  const tileUrl = `https://{s}-tiles.locationiq.com/v3/streets/r/{z}/{x}/{y}.png?key=${encodeURIComponent(apiKey)}`;

  L.tileLayer(tileUrl, {
    subdomains: "abc",
    maxZoom: 19,
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);

  const points = normalizeMarkers(markers);
  const latLngs = points.map((m) => [m.lat, m.lng]);
  const positionGroups = groupMarkersByPosition(points);

  // Everything drawn for the current zoom: cleared and redrawn when the
  // zoom changes and the clusters with it.
  const layer = L.layerGroup().addTo(map);

  function clusterIcon(count) {
    return L.divIcon({
      className: "discourse-maps-cluster",
      html: clusterSvg(count, clusterColor),
      iconSize: [CLUSTER_SIZE, CLUSTER_SIZE],
      iconAnchor: [CLUSTER_SIZE / 2, CLUSTER_SIZE / 2],
    });
  }

  function addLeafletMarker(m) {
    const icon = L.divIcon({
      className: "discourse-maps-marker",
      html: markerSvg(m.color),
      iconSize: [MARKER_WIDTH, MARKER_HEIGHT],
      iconAnchor: [MARKER_WIDTH / 2, MARKER_HEIGHT],
      popupAnchor: [0, -MARKER_HEIGHT + 6],
    });

    const marker = L.marker([m.lat, m.lng], { icon }).addTo(layer);
    const content = popupContent(m);
    if (content) {
      marker.bindPopup(content);
    }
    // Prevents the click on the pin from propagating to the map:
    // otherwise the cluster-closing listener (below) would immediately
    // close the "spiderfy" that just appeared.
    marker.on("click", (e) => L.DomEvent.stopPropagation(e));
    return marker;
  }

  // Cluster: a single numbered pin for each position with multiple
  // markers. On click it "opens", showing the individual pins arranged
  // radially around the point, so the user can pick the one they want
  // even when the original coordinates coincide exactly.
  let openClusters = [];

  function addLeafletCluster(group) {
    const center = L.latLng(group[0].lat, group[0].lng);
    const clusterMarker = L.marker(center, {
      icon: clusterIcon(group.length),
      zIndexOffset: 1000,
    }).addTo(layer);

    let spiderMarkers = [];
    let spiderLegs = [];
    let open = false;

    function collapse() {
      if (!open) {
        return;
      }
      spiderMarkers.forEach((mk) => layer.removeLayer(mk));
      spiderLegs.forEach((leg) => layer.removeLayer(leg));
      spiderMarkers = [];
      spiderLegs = [];
      open = false;
      clusterMarker.setOpacity(1);
    }

    function expand() {
      const centerPoint = map.latLngToLayerPoint(center);
      const offsets = spiderfyOffsets(group.length);
      group.forEach((m, i) => {
        const point = centerPoint.add(L.point(offsets[i].dx, offsets[i].dy));
        const latlng = map.layerPointToLatLng(point);
        spiderMarkers.push(addLeafletMarker({ ...m, lat: latlng.lat, lng: latlng.lng }));
        spiderLegs.push(
          L.polyline([center, latlng], {
            color: "#999999",
            weight: 1,
            dashArray: "3,4",
            interactive: false,
          }).addTo(layer)
        );
      });
      clusterMarker.setOpacity(0.6);
      open = true;
    }

    clusterMarker.on("click", (e) => {
      L.DomEvent.stopPropagation(e);
      if (open) {
        collapse();
      } else {
        openClusters.forEach((c) => c !== api && c.collapse());
        expand();
      }
    });

    const api = { collapse };
    openClusters.push(api);
  }

  // Cluster of nearby positions: on click, zooms in until they split up.
  function addLeafletZoomCluster(members) {
    const marker = L.marker(averagePosition(members), {
      icon: clusterIcon(members.length),
      zIndexOffset: 1000,
    }).addTo(layer);
    marker.on("click", (e) => {
      L.DomEvent.stopPropagation(e);
      map.fitBounds(
        members.map((m) => [m.lat, m.lng]),
        { padding: [40, 40] }
      );
    });
  }

  let renderedZoom = null;

  function render() {
    const zoom = map.getZoom();
    if (zoom === renderedZoom) {
      return;
    }
    renderedZoom = zoom;
    layer.clearLayers();
    openClusters = [];
    clusterGroupsByDistance(positionGroups, zoom, (m, z) =>
      map.project([m.lat, m.lng], z)
    ).forEach((groups) => {
      if (groups.length > 1) {
        addLeafletZoomCluster(groups.flat());
      } else if (groups[0].length > 1) {
        addLeafletCluster(groups[0]);
      } else {
        addLeafletMarker(groups[0][0]);
      }
    });
  }

  // Different screen coordinates after a zoom/pan: we collapse to avoid
  // pins placed at points no longer consistent with the cluster.
  map.on("zoomstart movestart", () => openClusters.forEach((c) => c.collapse()));
  // Click on an empty point of the map: closes any open clusters.
  map.on("click", () => openClusters.forEach((c) => c.collapse()));
  map.on("zoomend", render);

  if (latLngs.length === 1) {
    map.setView(latLngs[0], SINGLE_MARKER_ZOOM);
  } else if (latLngs.length > 1) {
    map.fitBounds(latLngs, { padding: [30, 30] });
  } else {
    map.setView([DEFAULT_CENTER.lat, DEFAULT_CENTER.lng], DEFAULT_ZOOM);
  }
  render();

  // Leaflet sometimes miscalculates the size if the container was
  // hidden: we force a recalculation as soon as possible.
  setTimeout(() => map.invalidateSize(), 200);

  return { instance: map, destroy: () => map.remove() };
}

// Google Maps doesn't directly expose the lat/lng -> screen pixel
// conversion: an "invisible" OverlayView is needed to get the projection
// after the map's first rendering pass.
function getGoogleProjection(google, map) {
  return new Promise((resolve) => {
    const helper = new google.maps.OverlayView();
    helper.onAdd = () => {};
    helper.onRemove = () => {};
    helper.draw = function () {
      resolve(this.getProjection());
    };
    helper.setMap(map);
  });
}

// --- Google Maps map -----------------------------------------------------
async function createGoogleMap(
  element,
  { markers, interactive, apiKey, clusterColor, language }
) {
  const google = await ensureGoogle(apiKey, language);

  const map = new google.maps.Map(element, {
    center: DEFAULT_CENTER,
    zoom: DEFAULT_ZOOM,
    minZoom: MIN_ZOOM,
    gestureHandling: interactive ? "auto" : "none",
    disableDefaultUI: !interactive,
    zoomControl: interactive,
  });

  const points = normalizeMarkers(markers);
  const bounds = new google.maps.LatLngBounds();
  points.forEach((m) => bounds.extend({ lat: m.lat, lng: m.lng }));
  const positionGroups = groupMarkersByPosition(points);

  // Everything drawn for the current zoom: removed and redrawn when the
  // zoom changes and the clusters with it.
  let drawn = [];

  function clusterIcon(count) {
    return {
      url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(clusterSvg(count, clusterColor))}`,
      scaledSize: new google.maps.Size(CLUSTER_SIZE, CLUSTER_SIZE),
      anchor: new google.maps.Point(CLUSTER_SIZE / 2, CLUSTER_SIZE / 2),
    };
  }

  const projectionPromise = getGoogleProjection(google, map);

  // Only one InfoWindow at a time: before opening a pin's, we close any
  // popup left open by a previous click.
  let activeInfoWindow = null;

  function addGoogleMarker(m) {
    const position = { lat: m.lat, lng: m.lng };
    const icon = {
      url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(markerSvg(m.color))}`,
      scaledSize: new google.maps.Size(MARKER_WIDTH, MARKER_HEIGHT),
      anchor: new google.maps.Point(MARKER_WIDTH / 2, MARKER_HEIGHT),
    };
    const marker = new google.maps.Marker({ position, map, icon });
    drawn.push(marker);

    const content = popupContent(m);
    if (content) {
      const info = new google.maps.InfoWindow({ content });
      marker.addListener("click", () => {
        activeInfoWindow?.close();
        info.open(map, marker);
        activeInfoWindow = info;
      });
    }
    return marker;
  }

  // Cluster: a single numbered pin for each position with multiple
  // markers. On click it "opens", showing the individual pins arranged
  // radially around the point (clicks on Google's markers don't
  // propagate to the map, so stopPropagation isn't needed like in Leaflet).
  let openClusters = [];

  function addGoogleCluster(group) {
    const center = { lat: group[0].lat, lng: group[0].lng };
    const clusterMarker = new google.maps.Marker({
      position: center,
      map,
      icon: clusterIcon(group.length),
      zIndex: 1000,
    });
    drawn.push(clusterMarker);

    let spiderMarkers = [];
    let spiderLegs = [];
    let open = false;

    function collapse() {
      if (!open) {
        return;
      }
      spiderMarkers.forEach((mk) => mk.setMap(null));
      spiderLegs.forEach((leg) => leg.setMap(null));
      spiderMarkers = [];
      spiderLegs = [];
      open = false;
      clusterMarker.setOpacity(1);
    }

    async function expand() {
      const projection = await projectionPromise;
      const centerLatLng = new google.maps.LatLng(center);
      const centerPoint = projection.fromLatLngToDivPixel(centerLatLng);
      const offsets = spiderfyOffsets(group.length);
      group.forEach((m, i) => {
        const point = new google.maps.Point(
          centerPoint.x + offsets[i].dx,
          centerPoint.y + offsets[i].dy
        );
        const latlng = projection.fromDivPixelToLatLng(point);
        spiderMarkers.push(addGoogleMarker({ ...m, lat: latlng.lat(), lng: latlng.lng() }));
        const leg = new google.maps.Polyline({
          path: [centerLatLng, latlng],
          strokeColor: "#999999",
          strokeOpacity: 0.8,
          strokeWeight: 1,
          clickable: false,
          map,
        });
        spiderLegs.push(leg);
        drawn.push(leg);
      });
      clusterMarker.setOpacity(0.6);
      open = true;
    }

    clusterMarker.addListener("click", () => {
      if (open) {
        collapse();
      } else {
        openClusters.forEach((c) => c !== api && c.collapse());
        expand();
      }
    });

    const api = { collapse };
    openClusters.push(api);
  }

  // Cluster of nearby positions: on click, zooms in until they split up.
  function addGoogleZoomCluster(members) {
    const marker = new google.maps.Marker({
      position: averagePosition(members),
      map,
      icon: clusterIcon(members.length),
      zIndex: 1000,
    });
    drawn.push(marker);
    marker.addListener("click", () => {
      const memberBounds = new google.maps.LatLngBounds();
      members.forEach((m) => memberBounds.extend({ lat: m.lat, lng: m.lng }));
      map.fitBounds(memberBounds, 40);
    });
  }

  let renderedZoom = null;

  function render() {
    const zoom = map.getZoom();
    const projection = map.getProjection();
    if (!projection || zoom === renderedZoom) {
      return;
    }
    renderedZoom = zoom;
    drawn.forEach((item) => item.setMap(null));
    drawn = [];
    openClusters = [];
    activeInfoWindow?.close();
    // World coordinates are pixels at zoom 0: each zoom level doubles them.
    const toPixel = (m, z) => {
      const world = projection.fromLatLngToPoint(new google.maps.LatLng(m.lat, m.lng));
      return { x: world.x * 2 ** z, y: world.y * 2 ** z };
    };
    clusterGroupsByDistance(positionGroups, zoom, toPixel).forEach((groups) => {
      if (groups.length > 1) {
        addGoogleZoomCluster(groups.flat());
      } else if (groups[0].length > 1) {
        addGoogleCluster(groups[0]);
      } else {
        addGoogleMarker(groups[0][0]);
      }
    });
  }

  // Different screen coordinates after a zoom: we collapse to avoid
  // pins placed at points no longer consistent with the cluster.
  const collapseAll = () => openClusters.forEach((c) => c.collapse());
  map.addListener("zoom_changed", collapseAll);
  map.addListener("dragstart", collapseAll);
  // Click on an empty point of the map: closes any open clusters.
  map.addListener("click", collapseAll);
  map.addListener("idle", render);

  if (points.length === 1) {
    map.setCenter(bounds.getCenter());
    map.setZoom(SINGLE_MARKER_ZOOM);
  } else if (points.length > 1) {
    map.fitBounds(bounds);
  }

  return { instance: map, destroy: () => {} };
}

/**
 * Creates a map in the given container using the configured provider.
 * @param {HTMLElement} element - the div that will host the map
 * @param {Object} options - { provider, apiKey, markers, interactive, language }
 * @returns {Promise<{instance:Object, destroy:Function}>}
 */
export async function createMap(element, options) {
  const opts = { interactive: true, markers: [], ...options };

  if (opts.provider === "google") {
    return createGoogleMap(element, opts);
  }
  return createLeafletMap(element, opts);
}
