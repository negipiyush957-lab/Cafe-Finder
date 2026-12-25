# Cafe Finder

Find the nearest cafes using OpenStreetMap data (Overpass + Nominatim) and a Leaflet map.
Plain HTML/CSS/JS, no build step. Leaflet is bundled in `vendor/leaflet`.

## Run it (important: use http://localhost, not a double-click)
Opening `index.html` as a file (`file://`) breaks the map: OpenStreetMap's tile servers
block requests with no Referer header, and browsers may block geolocation too.

**Option A - one click (needs Python):** double-click `start.bat`, then use the page that opens
at http://localhost:8000. Close the black window to stop the server.

**Option B - VS Code Live Server:** install the "Live Server" extension (ritwickdey.LiveServer),
then right-click `index.html` > "Open with Live Server".

Hard-refresh (Ctrl+F5) after changing files.

## Map tiles
Primary: OpenStreetMap tiles. If they are blocked (HTTP 403) the app switches automatically to
Esri World Street Map tiles. Check both providers' usage terms before any public deployment.

## Files
- `index.html` page structure, `style.css` styling
- `app.js` geolocation, search, Overpass query, map and list rendering
- `start.bat` starts a local web server (Windows)

## Area search
Type 3+ letters in the search box to get area suggestions (Photon geocoder), or press "Search area"
(Nominatim). Pick any city or neighbourhood to see that area's cafes.

## Cafe photos
Photos come only from legal, keyless sources: the OpenStreetMap `image` tag and the
`wikimedia_commons` tag. Many cafes have neither, so a placeholder is shown.
Google Maps review photos are NOT scraped (against Google's terms). The legitimate route is the
official Google Places API (Place Photos): needs your own billing-enabled API key, restricted by
HTTP referrer, kept in a local config file that is never committed. Not implemented yet.

## Study mode (v1)
Target user: a student who needs a place to work for 2-3 hours (WiFi, power, quiet, cheap).
Filter chips: WiFi, Power outlets, Quiet, Good seating, Open late, Budget. Tags come from OSM
(`internet_access`, `power_supply`, seating tags, `opening_hours`) and from students' own edits
(+ a 1-5 study rating) saved in localStorage. A student's edit overrides OSM.

How we'd know it beats Google Maps: 5-student test, task "find a quiet cafe with WiFi under Rs 200
within 1 km, in under a minute", compare time-to-answer and whether the pick was actually good when visited.

Failure modes: OSM rarely has WiFi/power data (filters may return nothing at first); "quiet" and
"budget" exist only from student input; tags are unverified and local to one browser.
Next step: a small backend (database + login/abuse control) so ratings are shared and can be verified.

## Design v2 (Beanline)
Sticky nav, hero (original SVG illustration), filters (name, distance 2/5/10 km, rating, open now/closed,
sort), discovery cards, map with popups, "Popular nearby", categories, "Why Beanline", footer.

Honest data rules: no fake data. Rating = student ratings only (saved locally; "No ratings yet" otherwise,
and rating filters only match rated cafes). Price = OSM `price_range`/`price`/`charge` if present, else student-set.
Open/Closed = parsed from OSM `opening_hours` (simple patterns only, else "Hours unknown"), using the device clock.
Categories: coffee = amenity=cafe; bakery = shop=bakery or bakery/pastry/cake in name/cuisine;
rooftop = rooftop/terrace/sky in name (heuristic); study = WiFi + (power or quiet), or study/library/cowork in name.
Social links in the footer are placeholders.
