// Cafe Finder: plain JavaScript, no framework, no build step.
// Data: OpenStreetMap (Overpass for cafes, Nominatim for place search). Both are free and keyless.

const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
// Public Overpass instance. Trade-off: free but shared, so it can be slow or rate-limited.
// Several public mirrors: if one is rate-limited (429) or overloaded (504), try the next.
// GUESS: these mirrors exist and allow browser (CORS) requests; dead ones are simply skipped.
const OVERPASS_URLS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];

const $ = (id) => document.getElementById(id);
const statusEl = $("status");
const resultsEl = $("results");

// If Leaflet failed to load (blocked network, offline), say so instead of dying silently.
const mapFallback = document.getElementById("map-fallback");
function showMapProblem(msg, title = "The map has a problem") {
  mapFallback.innerHTML = "";
  const strong = document.createElement("strong");
  strong.textContent = title;
  mapFallback.append(strong, msg);
  mapFallback.hidden = false;
}
if (typeof L === "undefined") {
  showMapProblem("The map library did not load. Make sure the vendor/leaflet folder sits next to index.html, then refresh.", "Map unavailable");
  throw new Error("Leaflet not loaded"); // stop here; nothing below can work without it
}

// --- Map setup -------------------------------------------------------------
// Default view (GUESS: India) is only shown until the user picks a location.
const map = L.map("map").setView([22.5, 79], 5);
// --- Tile layers ---------------------------------------------------------
// Primary: standard OpenStreetMap tiles (keyless). OSM's tile policy REQUIRES the browser to
// send a Referer header, which does not happen when the page is opened as file:// (that gave
// the "Access blocked" 403 tiles). Served from http://localhost it works: see start.bat.
// referrerPolicy keeps the Referer (origin only) on cross-origin tile requests.
const osmTiles = () => L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  referrerPolicy: "origin-when-cross-origin",
  attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
});

// Fallback: Esri "World Street Map" tiles, also keyless. GUESS/CHECK: Esri's terms allow
// light, attributed, non-commercial use, but read them before any real deployment.
// Note the tile path order is {z}/{y}/{x}, not {z}/{x}/{y}.
const fallbackTiles = () => L.tileLayer(
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19,
    attribution: "Tiles © Esri · Data © OpenStreetMap contributors",
  });

let tileLayer = null;
function useTiles(layer) {
  if (tileLayer) map.removeLayer(tileLayer);
  tileLayer = layer.addTo(map);
  tileLayer.on("tileerror", () => showMapProblem(
    "Map pictures could not be loaded. Check your internet connection, turn off any VPN/firewall, and open the site through start.bat (http://localhost:8000). Cafe results still work in the list.",
    "Map tiles unavailable"));
  tileLayer.on("tileload", () => { mapFallback.hidden = true; });
}

// A blocked OSM tile (HTTP 403) still arrives as a picture, so Leaflet's "tileerror" never fires.
// Instead we probe one tiny tile's HTTP status first and switch provider if it isn't OK.
useTiles(osmTiles());
fetch("https://tile.openstreetmap.org/0/0/0.png", { referrerPolicy: "origin-when-cross-origin" })
  .then((res) => { if (!res.ok) throw new Error(String(res.status)); })
  .catch(() => {
    console.warn("OSM tiles unavailable; switching to fallback tiles.");
    useTiles(fallbackTiles());
  });

// The map sits in a flex/grid layout, so make sure Leaflet re-measures its box
// after layout and whenever the window is resized.
setTimeout(() => map.invalidateSize(), 0);
window.addEventListener("resize", () => map.invalidateSize());

// One layer group so we can clear all markers in a single call.
const markerLayer = L.layerGroup().addTo(map);

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.className = isError ? "error" : "";
}

// --- Distance --------------------------------------------------------------
// Haversine formula: great-circle distance in metres. Accurate enough for city scale.
function distanceMetres(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function formatDistance(m) {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`;
}

// --- Fetch helpers ---------------------------------------------------------
// fetch with a timeout so a slow API doesn't leave the UI hanging forever.
async function fetchJson(url, options = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // Also abort when the caller's signal aborts (a newer search replaced this one).
  if (options.signal) options.signal.addEventListener("abort", () => controller.abort());
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) throw new Error(`Server responded with ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Turn a place name into coordinates (manual fallback when GPS is unavailable).
async function geocode(query) {
  const url = `${NOMINATIM_URL}?format=json&limit=1&q=${encodeURIComponent(query)}`;
  const data = await fetchJson(url);
  if (!data.length) return null;
  return { lat: parseFloat(data[0].lat), lon: parseFloat(data[0].lon), label: data[0].display_name };
}

// Ask the mirrors in turn; after a full round of failures wait (1.5 s, then 4 s) and go round again.
// Browsers don't let pages set a User-Agent, so we can't identify the app that way (not a problem
// for Overpass, which rate-limits per IP).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function queryOverpass(query, signal, onRetry) {
  const waits = [0, 1500, 4000];
  let lastErr = new Error("No server answered");
  for (const wait of waits) {
    if (wait) { onRetry && onRetry(); await sleep(wait); }
    for (const url of OVERPASS_URLS) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      try {
        return await fetchJson(url, {
          method: "POST",
          body: "data=" + encodeURIComponent(query),
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          signal,
        });
      } catch (err) {
        if (err.name === "AbortError" && signal.aborted) throw err; // user started a new search
        lastErr = err; // 429 / 5xx / timeout / network: try the next mirror
      }
    }
  }
  throw lastErr;
}

// sessionStorage cache: the same place + radius within 10 minutes costs zero requests.
const CACHE_MS = 10 * 60 * 1000;
function cacheKey(lat, lon, radius) { return `cafes3:${lat.toFixed(3)},${lon.toFixed(3)},${radius}`; }
function readCache(key) {
  try {
    const hit = JSON.parse(sessionStorage.getItem(key));
    return hit && Date.now() - hit.t < CACHE_MS ? hit.cafes : null;
  } catch (_) { return null; }
}
function writeCache(key, cafes) {
  try { sessionStorage.setItem(key, JSON.stringify({ t: Date.now(), cafes })); } catch (_) { /* storage full/blocked: ignore */ }
}

// Real photos, keyless and legal: only what OpenStreetMap contributors have linked.
//  - `image` tag: a direct URL (https only, so we never load mixed content).
//  - `wikimedia_commons` tag "File:Name.jpg": Commons serves a resized copy via Special:FilePath.
// Most cafes have neither, so the card falls back to a placeholder. We deliberately do NOT
// scrape Google Maps photos: that breaks Google's terms (see README for the official option).
function photoFromTags(t) {
  if (t.image && /^https:\/\//i.test(t.image)) return t.image;
  const c = t.wikimedia_commons || "";
  if (/^File:/i.test(c)) {
    return "https://commons.wikimedia.org/wiki/Special:FilePath/" + encodeURIComponent(c.slice(5)) + "?width=500";
  }
  return null;
}

// Query cafes around a point. "nwr" = node, way or relation, because some
// cafes are mapped as building outlines; "center" gives us one point for them.
async function fetchCafes(lat, lon, radius, signal, onRetry) {
  const query = `[out:json][timeout:25];
    (
      nwr["amenity"="cafe"](around:${radius},${lat},${lon});
      nwr["shop"="bakery"](around:${radius},${lat},${lon});
    );
    out center tags;`;
  const data = await queryOverpass(query, signal, onRetry);
  return data.elements
    .map((el) => {
      const cLat = el.lat ?? el.center?.lat;
      const cLon = el.lon ?? el.center?.lon;
      if (cLat == null || cLon == null) return null;
      const t = el.tags || {};
      return {
        name: t.name || "Unnamed cafe", // many OSM cafes have no name
        named: Boolean(t.name),
        id: `${el.type}/${el.id}`, // stable OSM id: key for locally saved study data
        osmStudy: studyFromTags(t),
        lat: cLat,
        lon: cLon,
        address: [t["addr:housenumber"], t["addr:street"]].filter(Boolean).join(" "),
        hours: t.opening_hours || "",
        phone: t.phone || t["contact:phone"] || "",
        website: t.website || t["contact:website"] || "",
        photo: photoFromTags(t),
        cats: categoriesFromTags(t),
        price: priceFromTags(t),
        distance: distanceMetres(lat, lon, cLat, cLon),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.distance - b.distance); // nearest first
}

// ============================================================================
// Data helpers: categories, price, opening hours, study tags
// ============================================================================

// --- Categories (guessed from OSM tags; no category field exists for "study" or "rooftop") ---
//  coffee  : amenity=cafe (anything that isn't only a bakery shop)
//  bakery  : shop=bakery, or a cafe whose cuisine/name mentions bakery, pastry, cake
//  rooftop : name or tags mention rooftop/terrace/sky (HEURISTIC: OSM has no standard rooftop tag)
//  study   : computed live from study tags (see isStudyCafe), because students can edit them
const CATS = [
  { key: "all",     label: "All cafes",     icon: "☕" },
  { key: "coffee",  label: "Coffee Shops",  icon: "☕" },
  { key: "bakery",  label: "Bakeries",      icon: "🥐" },
  { key: "study",   label: "Study Cafes",   icon: "📚" },
  { key: "rooftop", label: "Rooftop Cafes", icon: "🌇" },
];

function categoriesFromTags(t) {
  const cats = [];
  const text = `${t.name || ""} ${t.cuisine || ""}`;
  if (t.amenity === "cafe") cats.push("coffee");
  if (t.shop === "bakery" || /bakery|pastry|cake|patisserie/i.test(text)) cats.push("bakery");
  if (/roof ?top|terrace|\bsky\b/i.test(text) || t.rooftop === "yes") cats.push("rooftop");
  return cats;
}

// "Study cafe" = named like one, OR has WiFi plus (power or quiet). Students' edits count.
function isStudyCafe(cafe) {
  if (/study|library|co-?work/i.test(cafe.name)) return true;
  return tagValue(cafe, "wifi") === true && (tagValue(cafe, "power") === true || tagValue(cafe, "quiet") === true);
}
function inCategory(cafe, key) {
  if (key === "all") return true;
  if (key === "study") return isStudyCafe(cafe);
  return cafe.cats.includes(key);
}

// --- Price: OSM rarely has it. Accept "$$"-style values or cheap/moderate/expensive words. ---
function priceFromTags(t) {
  const v = (t.price_range || t.price || t.charge || "").trim().toLowerCase();
  if (/^[$€£₹]{1,3}$/.test(v)) return v.length;
  if (v === "cheap" || v === "low") return 1;
  if (v === "moderate" || v === "medium") return 2;
  if (v === "expensive" || v === "high") return 3;
  return 0; // unknown
}
function effectivePrice(cafe) {
  const mine = (loadUserData()[cafe.id] || {}).price;
  return mine || cafe.price || 0;
}

// --- Opening hours -> Open/Closed/unknown ------------------------------------
// A small parser for the common OSM patterns ("Mo-Su 08:00-22:00; Sa 09:00-23:00", "24/7",
// "Mo-Fr 09:00-13:00,15:00-19:00", "Su off"). Anything fancier (PH, sunrise, months, weeks)
// returns null, which the UI shows as "Hours unknown" instead of guessing.
// CAVEAT: it uses YOUR device's clock. For a cafe in another time zone the status can be wrong.
const DAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
function parseHours(str) {
  if (!str) return null;
  const s = str.trim();
  const week = new Array(7).fill(undefined);
  if (/^24\/7$/.test(s)) return week.fill([[0, 1440]]);
  const ruleRe = /^(?:([A-Za-z]{2}(?:[-,][A-Za-z]{2})*)\s+)?((?:\d{1,2}:\d{2}-\d{1,2}:\d{2}(?:\s*,\s*)?)+|off|closed)$/i;
  for (const raw of s.split(";")) {
    const rule = raw.trim();
    if (!rule) continue;
    const m = rule.match(ruleRe);
    if (!m) return null; // unsupported syntax
    let days = [0, 1, 2, 3, 4, 5, 6];
    if (m[1]) {
      days = [];
      for (const part of m[1].split(",")) {
        const [a, b] = part.split("-").map((d) => DAYS.indexOf(d[0].toUpperCase() + d[1].toLowerCase()));
        if (a < 0 || (part.includes("-") && b < 0)) return null;
        if (b === undefined) days.push(a);
        else for (let d = a; ; d = (d + 1) % 7) { days.push(d); if (d === b) break; }
      }
    }
    let ranges = [];
    if (!/^(off|closed)$/i.test(m[2])) {
      for (const r of m[2].split(",")) {
        const t = r.trim().match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
        if (!t) return null;
        const start = +t[1] * 60 + +t[2];
        let end = +t[3] * 60 + +t[4];
        if (end <= start) end += 1440; // closes after midnight
        ranges.push([start, end]);
      }
    }
    days.forEach((d) => { week[d] = ranges; }); // later rules override earlier ones
  }
  return week;
}
// true = open now, false = closed now, null = can't tell
function openStatus(hours) {
  const week = parseHours(hours);
  if (!week) return null;
  const now = new Date();
  const dow = (now.getDay() + 6) % 7; // JS: Sunday=0; ours: Monday=0
  const t = now.getHours() * 60 + now.getMinutes();
  const today = week[dow] || [];
  const yesterday = week[(dow + 6) % 7] || [];
  return today.some(([a, b]) => t >= a && t < b) || yesterday.some(([, b]) => b > 1440 && t < b - 1440);
}

// ============================================================================
// Study-friendly info (OSM tags + students' own edits in localStorage)
// ============================================================================
// LIMIT: localStorage is private to one browser. Shared ratings across students need a backend.
const STUDY_TAGS = [
  { key: "wifi",    label: "WiFi",          icon: "📶" },
  { key: "power",   label: "Power outlets", icon: "🔌" },
  { key: "quiet",   label: "Quiet",         icon: "🤫" },
  { key: "seating", label: "Good seating",  icon: "🪑" },
  { key: "late",    label: "Open late",     icon: "🌙" },
  { key: "budget",  label: "Budget",        icon: "💸" },
];

// Only wifi, power, seating and late can come from OSM; "quiet" and "budget" come from students.
function studyFromTags(t) {
  const out = {};
  const net = t.internet_access || t.wifi;
  if (net) out.wifi = ["wlan", "wifi", "yes"].includes(net.toLowerCase()) ? true : net.toLowerCase() === "no" ? false : undefined;
  if (t.power_supply) out.power = t.power_supply === "yes" ? true : t.power_supply === "no" ? false : undefined;
  if (t.indoor_seating === "yes" || t.outdoor_seating === "yes") out.seating = true;
  if (opensLate(t.opening_hours || "")) out.late = true;
  return out;
}
// HEURISTIC: "late" = something closes 22:00 or later, closes after midnight (00:00-03:59), or 24/7.
function opensLate(hours) {
  if (/24\/7/.test(hours)) return true;
  for (const m of hours.matchAll(/-\s*(\d{1,2}):(\d{2})/g)) {
    const h = parseInt(m[1], 10);
    if (h >= 22 || h <= 3) return true;
  }
  return false;
}

const USER_KEY = "cafefinder:study:v1";
function loadUserData() {
  try { return JSON.parse(localStorage.getItem(USER_KEY)) || {}; } catch (_) { return {}; }
}
function saveUserData(all) {
  try { localStorage.setItem(USER_KEY, JSON.stringify(all)); }
  catch (_) { setStatus("Couldn't save (browser storage is blocked or full).", true); }
}
function userEntry(all, id) { return (all[id] = all[id] || { tags: {} }); }

function tagValue(cafe, key) {
  const mine = (loadUserData()[cafe.id] || {}).tags || {};
  return key in mine ? mine[key] : cafe.osmStudy[key];
}
function tagSource(cafe, key) {
  const mine = (loadUserData()[cafe.id] || {}).tags || {};
  return key in mine ? "you" : cafe.osmStudy[key] !== undefined ? "OSM" : "";
}
function getRating(cafe) { return (loadUserData()[cafe.id] || {}).rating || 0; }

// ============================================================================
// Filters and state
// ============================================================================
const filters = { name: "", minRating: 0, open: "any", sort: "nearest", cat: "all", tags: new Set() };
let current = { origin: null, cafes: [], radius: 2000 };
const MAX_SHOWN = 120; // keep the page fast in dense cities

function buildChips() {
  const catBar = $("cat-filters");
  catBar.innerHTML = "";
  CATS.forEach((c) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "filter-chip" + (c.key === filters.cat ? " on" : "");
    b.dataset.cat = c.key;
    b.setAttribute("aria-pressed", String(c.key === filters.cat));
    b.textContent = `${c.icon} ${c.label}`;
    b.addEventListener("click", () => setCategory(c.key));
    catBar.appendChild(b);
  });

  const bar = $("filters");
  bar.innerHTML = "";
  STUDY_TAGS.forEach((tag) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "filter-chip";
    b.setAttribute("aria-pressed", "false");
    b.textContent = `${tag.icon} ${tag.label}`;
    b.addEventListener("click", () => {
      const on = !filters.tags.has(tag.key);
      on ? filters.tags.add(tag.key) : filters.tags.delete(tag.key);
      b.setAttribute("aria-pressed", String(on));
      b.classList.toggle("on", on);
      if (current.origin) render();
    });
    bar.appendChild(b);
  });
}

function setCategory(key) {
  filters.cat = key;
  document.querySelectorAll("#cat-filters .filter-chip").forEach((b) => {
    const on = b.dataset.cat === key;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
  if (current.origin) render();
}

function applyFilters(cafes) {
  const q = filters.name.trim().toLowerCase();
  let out = cafes.filter((c) => {
    if (q && !c.name.toLowerCase().includes(q)) return false;
    // Rating filters only pass cafes that students have rated (we have no other rating source).
    if (filters.minRating && getRating(c) < filters.minRating) return false;
    if (filters.open !== "any") {
      const st = openStatus(c.hours);
      if (st === null) return false; // unknown hours can't be proven open or closed
      if ((filters.open === "open") !== st) return false;
    }
    if (!inCategory(c, filters.cat)) return false;
    return [...filters.tags].every((k) => tagValue(c, k) === true);
  });
  if (filters.sort === "rating") {
    out.sort((a, b) => getRating(b) - getRating(a) || a.distance - b.distance); // unrated last
  } else if (filters.sort === "az") {
    out.sort((a, b) => (a.named === b.named ? a.name.localeCompare(b.name) : a.named ? -1 : 1));
  } else {
    out.sort((a, b) => a.distance - b.distance);
  }
  return out;
}

// Re-draw everything from the stored results (no network call).
function render() {
  const { origin, cafes, radius } = current;
  const matched = applyFilters(cafes);
  const shown = matched.slice(0, MAX_SHOWN);
  drawResults(origin, shown, radius, cafes.length);
  $("results-count").textContent = cafes.length
    ? `${matched.length} of ${cafes.length} cafes${matched.length > MAX_SHOWN ? ` (showing the first ${MAX_SHOWN})` : ""}`
    : "";
  renderPopular(cafes);
  renderTiles(cafes);
}

// ============================================================================
// Rendering
// ============================================================================
function showSkeletons() {
  resultsEl.innerHTML = "";
  for (let i = 0; i < 3; i++) {
    const li = document.createElement("li");
    li.className = "skeleton";
    resultsEl.appendChild(li);
  }
}

function showEmpty(radius, filtered = false) {
  resultsEl.innerHTML = "";
  const li = document.createElement("li");
  li.className = "empty";
  const big = document.createElement("div");
  big.className = "big";
  big.setAttribute("aria-hidden", "true");
  big.textContent = "🫖";
  const strong = document.createElement("strong");
  strong.textContent = filtered ? "No cafes match these filters" : "No cafes found here";
  li.append(big, strong, filtered
    ? "OpenStreetMap often lacks WiFi, power, hours and ratings. Remove a filter, or open a cafe and add what you know."
    : `Nothing within ${formatDistance(radius)}. Try a wider distance or another place.`);
  resultsEl.appendChild(li);
}

function pinIcon(n) {
  return L.divIcon({ className: "", html: `<div class="pin"><span>${n}</span></div>`, iconSize: [34, 34], iconAnchor: [17, 34], popupAnchor: [0, -32] });
}

// Photo area: placeholder first, real <img> on top only if it loads.
function makeThumb(cafe) {
  const thumb = document.createElement("div");
  thumb.className = "thumb";
  const ph = document.createElement("span");
  ph.className = "ph";
  ph.setAttribute("aria-hidden", "true");
  ph.textContent = cafe.cats.includes("bakery") && !cafe.cats.includes("coffee") ? "🥐" : "☕";
  thumb.append(ph);
  if (cafe.photo) {
    const img = document.createElement("img");
    img.alt = `Photo of ${cafe.name}`;
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.addEventListener("error", () => img.remove());
    img.src = cafe.photo;
    thumb.append(img);
  }
  return thumb;
}

function ratingNode(cafe) {
  const r = getRating(cafe);
  const span = document.createElement("span");
  span.className = "rating" + (r ? "" : " none");
  span.textContent = r ? `⭐ ${r.toFixed(1)}` : "No ratings yet";
  if (r) span.title = "Student rating (saved in this browser)";
  return span;
}

function statusBadge(cafe) {
  const st = openStatus(cafe.hours);
  const b = document.createElement("span");
  b.className = "badge " + (st === true ? "open" : st === false ? "closed" : "");
  b.textContent = st === true ? "Open now" : st === false ? "Closed" : "Hours unknown";
  return b;
}

function priceBadge(cafe) {
  const p = effectivePrice(cafe);
  if (!p) return null;
  const b = document.createElement("span");
  b.className = "badge price";
  b.textContent = "$".repeat(p);
  b.title = "Price range";
  return b;
}

function tagPills(cafe) {
  const wrap = document.createElement("div");
  wrap.className = "pills";
  STUDY_TAGS.forEach((tag) => {
    if (tagValue(cafe, tag.key) === true) {
      const p = document.createElement("span");
      p.className = "pill";
      p.textContent = `${tag.icon} ${tag.label}`;
      wrap.append(p);
    }
  });
  return wrap;
}

function directionsUrl(cafe) {
  return "https://www.google.com/maps/dir/?api=1&destination=" + encodeURIComponent(`${cafe.lat},${cafe.lon}`);
}

function focusCafe(cafe, marker) {
  document.getElementById("map").scrollIntoView({ block: "nearest", behavior: "smooth" });
  map.setView([cafe.lat, cafe.lon], 17);
  if (marker) marker.openPopup();
}

function drawResults(origin, cafes, radius, totalCount = cafes.length) {
  markerLayer.clearLayers();
  resultsEl.innerHTML = "";

  L.marker([origin.lat, origin.lon], {
    icon: L.divIcon({ className: "", html: '<div class="me-dot"></div>', iconSize: [18, 18] }),
    keyboard: false,
  }).bindPopup("You are here").addTo(markerLayer);

  const bounds = L.latLngBounds([[origin.lat, origin.lon]]);
  if (cafes.length === 0) {
    showEmpty(radius, totalCount > 0);
    map.setView([origin.lat, origin.lon], 15);
    return;
  }

  cafes.forEach((cafe, i) => {
    const marker = L.marker([cafe.lat, cafe.lon], { icon: pinIcon(i + 1), title: cafe.name }).addTo(markerLayer);

    // Marker popup: quick info + a button to the full detail panel (DOM nodes, never innerHTML).
    const pop = document.createElement("div");
    const pn = document.createElement("div");
    pn.className = "pop-name";
    pn.textContent = cafe.name;
    const pm = document.createElement("div");
    pm.className = "pop-meta";
    pm.textContent = `${formatDistance(cafe.distance)} · ${getRating(cafe) ? "⭐ " + getRating(cafe).toFixed(1) : "No ratings yet"}`;
    const pb = document.createElement("button");
    pb.type = "button";
    pb.className = "pop-btn";
    pb.textContent = "View details";
    pb.addEventListener("click", () => openDetail(cafe));
    pop.append(pn, pm, pb);
    marker.bindPopup(pop);

    // Mirror each cafe through the user's position so the user stays centred in the view.
    bounds.extend([cafe.lat, cafe.lon]);
    bounds.extend([2 * origin.lat - cafe.lat, 2 * origin.lon - cafe.lon]);

    const li = document.createElement("li");
    const card = document.createElement("article");
    card.className = "card";
    card.style.animationDelay = `${Math.min(i, 8) * 40}ms`;

    const body = document.createElement("div");
    body.className = "card-body";

    const top = document.createElement("div");
    top.className = "card-top";
    const name = document.createElement("div");
    name.className = "card-name";
    name.textContent = `${i + 1}. ${cafe.name}`;
    top.append(name, ratingNode(cafe));

    const meta = document.createElement("div");
    meta.className = "card-meta";
    const dist = document.createElement("span");
    dist.className = "badge";
    dist.textContent = `📍 ${formatDistance(cafe.distance)}`;
    meta.append(dist, statusBadge(cafe));
    const pr = priceBadge(cafe);
    if (pr) meta.append(pr);

    const addr = document.createElement("p");
    addr.className = "card-addr";
    addr.textContent = cafe.address || "Address not listed";

    const actions = document.createElement("div");
    actions.className = "card-actions";
    const view = document.createElement("button");
    view.type = "button";
    view.className = "btn btn-primary";
    view.textContent = "View details";
    view.addEventListener("click", () => { map.setView([cafe.lat, cafe.lon], 17); openDetail(cafe); });
    const dir = document.createElement("a");
    dir.className = "btn btn-outline";
    dir.textContent = "Get directions";
    dir.href = directionsUrl(cafe);
    dir.target = "_blank";
    dir.rel = "noopener noreferrer";
    const onMap = document.createElement("button");
    onMap.type = "button";
    onMap.className = "btn btn-outline";
    onMap.textContent = "Show on map";
    onMap.addEventListener("click", () => focusCafe(cafe, marker));
    actions.append(view, dir, onMap);

    body.append(top, meta, addr, tagPills(cafe), actions);
    card.append(makeThumb(cafe), body);
    li.append(card);
    resultsEl.appendChild(li);
  });

  map.invalidateSize();
  map.fitBounds(bounds, { padding: [40, 40], maxZoom: 17, animate: false });
}

// --- Popular nearby ---------------------------------------------------------
// No popularity data exists, so: student rating, then listing completeness, then distance.
function completeness(c) {
  return [c.hours, c.website, c.phone, c.photo, c.address, c.price, Object.keys(c.osmStudy).length].filter(Boolean).length;
}
function renderPopular(cafes) {
  const sec = $("popular-section");
  const box = $("popular");
  box.innerHTML = "";
  if (!cafes.length) { sec.hidden = true; return; }
  sec.hidden = false;
  const top = [...cafes]
    .sort((a, b) => (getRating(b) * 10 + completeness(b)) - (getRating(a) * 10 + completeness(a)) || a.distance - b.distance)
    .slice(0, 6);
  top.forEach((cafe) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "mini";
    const body = document.createElement("div");
    body.className = "mini-body";
    const n = document.createElement("div");
    n.className = "mini-name";
    n.textContent = cafe.name;
    const m = document.createElement("div");
    m.className = "mini-meta";
    m.textContent = `${formatDistance(cafe.distance)} · ${getRating(cafe) ? "⭐ " + getRating(cafe).toFixed(1) : "No ratings yet"}`;
    body.append(n, m);
    b.append(makeThumb(cafe), body);
    b.addEventListener("click", () => openDetail(cafe));
    box.appendChild(b);
  });
}

// --- Category tiles -----------------------------------------------------------
function renderTiles(cafes) {
  const box = $("cat-tiles");
  box.innerHTML = "";
  CATS.filter((c) => c.key !== "all").forEach((c) => {
    const n = cafes.filter((x) => inCategory(x, c.key)).length;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "tile";
    const ico = document.createElement("span");
    ico.className = "ico";
    ico.setAttribute("aria-hidden", "true");
    ico.textContent = c.icon;
    const st = document.createElement("strong");
    st.textContent = c.label;
    const cnt = document.createElement("span");
    cnt.className = "count";
    cnt.textContent = cafes.length ? `${n} nearby` : "Search to see counts";
    b.append(ico, st, cnt);
    b.addEventListener("click", () => {
      setCategory(c.key);
      $("explore").scrollIntoView({ behavior: "smooth" });
    });
    box.appendChild(b);
  });
}

// ============================================================================
// Detail dialog
// ============================================================================
const detailEl = $("detail");
$("detail-close").addEventListener("click", () => detailEl.close());
detailEl.addEventListener("click", (e) => { if (e.target === detailEl) detailEl.close(); });

function addInfoRow(dl, label, node) {
  const dt = document.createElement("dt");
  dt.textContent = label;
  const dd = document.createElement("dd");
  dd.append(node);
  dl.append(dt, dd);
}

function openDetail(cafe) {
  $("detail-name").textContent = cafe.name;
  $("detail-distance").textContent = `${formatDistance(cafe.distance)} away`;
  $("detail-photo").replaceWith(Object.assign(makeThumb(cafe), { id: "detail-photo", className: "thumb detail-photo" }));

  const dl = $("detail-info");
  dl.innerHTML = "";
  addInfoRow(dl, "Status", statusBadge(cafe));
  addInfoRow(dl, "Rating", ratingNode(cafe));
  const p = effectivePrice(cafe);
  addInfoRow(dl, "Price", document.createTextNode(p ? "$".repeat(p) : "Not listed"));
  if (cafe.address) addInfoRow(dl, "Address", document.createTextNode(cafe.address));
  if (cafe.hours) addInfoRow(dl, "Hours", document.createTextNode(cafe.hours));
  if (cafe.phone) {
    const a = document.createElement("a");
    a.href = "tel:" + cafe.phone.replace(/[^+\d]/g, "");
    a.textContent = cafe.phone;
    addInfoRow(dl, "Phone", a);
  }
  if (/^https?:\/\//i.test(cafe.website)) { // http(s) only: never javascript: URLs from OSM data
    const a = document.createElement("a");
    a.href = cafe.website;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = cafe.website.replace(/^https?:\/\/(www\.)?/i, "");
    addInfoRow(dl, "Website", a);
  }
  addInfoRow(dl, "Coordinates", document.createTextNode(`${cafe.lat.toFixed(5)}, ${cafe.lon.toFixed(5)}`));

  // GUESS: "name + coordinates" lands on the right Google listing most of the time.
  const coords = `${cafe.lat},${cafe.lon}`;
  const query = cafe.named ? `${cafe.name} ${coords}` : coords;
  $("detail-gmaps").href = "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(query);
  $("detail-directions").href = directionsUrl(cafe);

  buildStudyEditor(cafe);
  if (!detailEl.open) detailEl.showModal();
}

function buildStudyEditor(cafe) {
  const box = $("detail-study");
  box.innerHTML = "";
  const h = document.createElement("h3");
  h.textContent = "Study-friendliness (add what you know)";
  box.append(h);

  const refresh = () => { if (current.origin) render(); };

  STUDY_TAGS.forEach((tag) => {
    const row = document.createElement("label");
    row.className = "study-row";
    const lab = document.createElement("span");
    lab.textContent = `${tag.icon} ${tag.label}`;
    const sel = document.createElement("select");
    [["", "Not sure"], ["yes", "Yes"], ["no", "No"]].forEach(([v, t]) => sel.add(new Option(t, v)));
    const cur = tagValue(cafe, tag.key);
    sel.value = cur === true ? "yes" : cur === false ? "no" : "";
    const src = document.createElement("small");
    const showSrc = () => { src.textContent = tagSource(cafe, tag.key) ? `(${tagSource(cafe, tag.key)})` : ""; };
    showSrc();
    sel.addEventListener("change", () => {
      const all = loadUserData();
      const entry = userEntry(all, cafe.id);
      entry.tags = entry.tags || {};
      if (sel.value === "") delete entry.tags[tag.key]; else entry.tags[tag.key] = sel.value === "yes";
      saveUserData(all);
      showSrc();
      refresh();
    });
    row.append(lab, sel, src);
    box.append(row);
  });

  const addSelect = (labelText, options, value, onChange) => {
    const row = document.createElement("label");
    row.className = "study-row";
    const l = document.createElement("span");
    l.textContent = labelText;
    const sel = document.createElement("select");
    options.forEach(([v, t]) => sel.add(new Option(t, v)));
    sel.value = String(value);
    sel.addEventListener("change", () => onChange(sel.value));
    row.append(l, sel);
    box.append(row);
  };

  addSelect("⭐ Your rating", [["0", "No rating"], ...[1, 2, 3, 4, 5].map((n) => [String(n), `${n} / 5`])], getRating(cafe), (v) => {
    const all = loadUserData();
    userEntry(all, cafe.id).rating = parseInt(v, 10) || 0;
    saveUserData(all);
    refresh();
  });
  addSelect("💵 Price range", [["0", "Not sure"], ["1", "$ (cheap)"], ["2", "$$ (moderate)"], ["3", "$$$ (pricey)"]], (loadUserData()[cafe.id] || {}).price || 0, (v) => {
    const all = loadUserData();
    userEntry(all, cafe.id).price = parseInt(v, 10) || 0;
    saveUserData(all);
    refresh();
  });

  const note = document.createElement("p");
  note.className = "detail-note";
  note.textContent = "(OSM) = from OpenStreetMap, (you) = your edit. Saved only in this browser. Treat tags as unverified.";
  box.append(note);
}

// ============================================================================
// Main flow: searching
// ============================================================================
let requestId = 0;
let searchController = null;

async function searchNear(origin) {
  const myRequest = ++requestId;
  if (searchController) searchController.abort(); // cancel the previous in-flight search
  searchController = new AbortController();
  const radius = parseInt($("radius").value, 10);
  const key = cacheKey(origin.lat, origin.lon, radius);

  const countMsg = (n) => n ? `Found ${n} place${n === 1 ? "" : "s"}, nearest first.` : `No cafes found within ${formatDistance(radius)}.`;

  const cached = readCache(key);
  if (cached) {
    showResults(origin, cached, radius);
    setStatus(countMsg(cached.length));
    return;
  }

  setStatus("Looking for cafes…");
  showSkeletons();
  try {
    const cafes = await fetchCafes(origin.lat, origin.lon, radius, searchController.signal,
      () => { if (myRequest === requestId) setStatus("The map server is busy, retrying…"); });
    if (myRequest !== requestId) return;
    writeCache(key, cafes);
    showResults(origin, cafes, radius);
    setStatus(countMsg(cafes.length));
  } catch (err) {
    if (myRequest !== requestId) return;
    resultsEl.innerHTML = "";
    const busy = /429|50\d/.test(err.message) || err.name === "AbortError";
    setStatus(busy
      ? "The free cafe servers are busy right now (a 10 km search is heavy). Please wait a few seconds and try again, or pick a smaller distance."
      : `Could not load cafes (${err.message}). Check your internet connection and try again.`, true);
  }
}

function showResults(origin, cafes, radius) {
  current = { origin, cafes, radius };
  render();
}

let lastOrigin = null;
function run(origin) {
  lastOrigin = origin;
  searchNear(origin);
  $("explore").scrollIntoView({ behavior: "smooth" });
}

// --- Area suggestions (autocomplete via Photon; Nominatim for the explicit Search button) ---
// Nominatim's public policy discourages search-as-you-type, so suggestions come from Photon.
// GUESS: Photon's GeoJSON response format as documented; if suggestions don't appear, the Search button still works.
const PHOTON_URL = "https://photon.komoot.io/api/";
const inputEl = $("search-input");
const sugEl = $("suggestions");
let sugTimer = null, sugController = null, sugItems = [], sugIndex = -1;

function hideSuggestions() {
  sugEl.hidden = true;
  sugEl.innerHTML = "";
  inputEl.setAttribute("aria-expanded", "false");
  sugItems = [];
  sugIndex = -1;
}
function chooseSuggestion(item) {
  inputEl.value = item.label;
  hideSuggestions();
  setStatus(`Showing cafes around ${item.label}`);
  run({ lat: item.lat, lon: item.lon });
}
function renderSuggestions(items) {
  sugEl.innerHTML = "";
  sugItems = items;
  sugIndex = -1;
  if (!items.length) { hideSuggestions(); return; }
  items.forEach((item) => {
    const li = document.createElement("li");
    li.setAttribute("role", "option");
    const main = document.createElement("span");
    main.textContent = item.title;
    const sub = document.createElement("small");
    sub.textContent = item.subtitle;
    li.append(main, sub);
    li.addEventListener("mousedown", (e) => { e.preventDefault(); chooseSuggestion(item); });
    sugEl.appendChild(li);
  });
  sugEl.hidden = false;
  inputEl.setAttribute("aria-expanded", "true");
}
async function loadSuggestions(q) {
  if (sugController) sugController.abort();
  sugController = new AbortController();
  try {
    const res = await fetch(`${PHOTON_URL}?limit=5&q=${encodeURIComponent(q)}`, { signal: sugController.signal });
    if (!res.ok) return; // suggestions are optional: fail quietly
    const data = await res.json();
    renderSuggestions((data.features || []).map((f) => {
      const p = f.properties || {};
      const [lon, lat] = f.geometry.coordinates;
      const subtitle = [p.city || p.county, p.state, p.country].filter(Boolean).join(", ");
      const title = p.name || subtitle;
      return { title, subtitle, label: [title, subtitle].filter(Boolean).join(", "), lat, lon };
    }));
  } catch (_) { /* aborted or offline */ }
}
inputEl.addEventListener("input", () => {
  clearTimeout(sugTimer);
  const q = inputEl.value.trim();
  if (q.length < 3) { hideSuggestions(); return; }
  sugTimer = setTimeout(() => loadSuggestions(q), 400);
});
inputEl.addEventListener("keydown", (e) => {
  if (sugEl.hidden) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    sugIndex = (sugIndex + (e.key === "ArrowDown" ? 1 : -1) + sugItems.length) % sugItems.length;
    [...sugEl.children].forEach((li, i) => li.setAttribute("aria-selected", String(i === sugIndex)));
  } else if (e.key === "Enter" && sugIndex >= 0) {
    e.preventDefault();
    chooseSuggestion(sugItems[sugIndex]);
  } else if (e.key === "Escape") {
    hideSuggestions();
  }
});
inputEl.addEventListener("blur", () => setTimeout(hideSuggestions, 100));

// --- Location buttons (nav + hero) ---
document.querySelectorAll(".js-locate").forEach((btn) => btn.addEventListener("click", () => {
  $("nav-links").classList.remove("open");
  if (!navigator.geolocation) {
    setStatus("Your browser doesn't support location. Please search for a place instead.", true);
    return;
  }
  setStatus("Getting your location…");
  navigator.geolocation.getCurrentPosition(
    (pos) => run({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
    (err) => {
      const reason = err.code === err.PERMISSION_DENIED ? "Location permission was denied." : "Couldn't determine your location.";
      setStatus(`${reason} Type a place name above to search instead.`, true);
      inputEl.focus();
    },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 }
  );
}));

$("search-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = inputEl.value.trim();
  if (!q) return;
  clearTimeout(sugTimer);
  hideSuggestions();
  setStatus(`Searching for "${q}"…`);
  try {
    const place = await geocode(q);
    if (!place) { setStatus(`Couldn't find a place called "${q}". Try a different spelling or add the city.`, true); return; }
    run(place);
  } catch (err) {
    setStatus(`Place search failed (${err.message}). Please try again.`, true);
  }
});

// --- Filter controls ---
$("radius").addEventListener("change", () => { if (lastOrigin) run(lastOrigin); });
$("name-filter").addEventListener("input", (e) => { filters.name = e.target.value; if (current.origin) render(); });
$("rating-filter").addEventListener("change", (e) => { filters.minRating = parseFloat(e.target.value); if (current.origin) render(); });
$("open-filter").addEventListener("change", (e) => { filters.open = e.target.value; if (current.origin) render(); });
$("sort").addEventListener("change", (e) => { filters.sort = e.target.value; if (current.origin) render(); });

// --- Nav (mobile menu) and scroll-reveal ---
$("nav-toggle").addEventListener("click", () => {
  const open = $("nav-links").classList.toggle("open");
  $("nav-toggle").setAttribute("aria-expanded", String(open));
});
document.querySelectorAll(".nav-links a").forEach((a) => a.addEventListener("click", () => $("nav-links").classList.remove("open")));

const revealEls = document.querySelectorAll(".reveal");
if ("IntersectionObserver" in window) {
  const io = new IntersectionObserver((entries) => entries.forEach((en) => {
    if (en.isIntersecting) { en.target.classList.add("in"); io.unobserve(en.target); }
  }), { threshold: 0.08 });
  revealEls.forEach((el) => io.observe(el));
} else {
  revealEls.forEach((el) => el.classList.add("in"));
}

// --- Start up ---
buildChips();
renderTiles([]);
setStatus(location.protocol === "file:"
  ? "Tip: you opened this as a file. For the most reliable map, double-click start.bat and use http://localhost:8000."
  : "Use “Find cafes near me” or search for a place to begin.");
