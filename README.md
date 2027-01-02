![gtamaplib](gtageolib.png)

# gtageolib

Geodata for all of Leonida, in JavaScript and Python.

## Documentation

<!-- reference -->

### Module `gtageolib` (0.1.0)

#### `gtageolib.load(base, land=False, roads=True, places=True, landmarks=None, elevation=False, routing=False, icons=None, landmark_distance=25, road_distance=25, buildings=False)`

Load the data folder and return a Geo.
base: path of the data folder. land: also load the 1 m land mask (33 MB; exact water outlines).
roads, places: load the road network and the places (ATMs, bus stops, charging stations).
landmarks: path of another landmarks file (False: none; default: the copy in the data folder).
elevation: load the 10 m elevation grid. routing: everything compute_routes needs.
buildings: load the vector footprints as geo.buildings.
icons: base URL of the place icons (default: ../images/places/ next to the data).
landmark_distance, road_distance: meters within which a point snaps to a place or a road (25).

#### `gtageolib.encode_plus_code(x, y)`

The plus code of a point, e.g. (-1088.575, 239.858) -> "L14+X7S7".
26 x 26 cells of 1000 m (letters A-Z west to east, numbers 1-26 south to north), each divided twice
more in the same way; "+" after the first pair. None outside x, y in [-13000, 13000).

#### `gtageolib.decode_plus_code(code)`

The cell of a plus code (1 to 3 pairs): {center: [x, y], size (meters), bounds:
{northeast, southwest}}, or None if it is not one.

#### `gtageolib.long_street_name(name)`

The long form of a street name as the game writes it (the short form, as on the signs):
"SW 4th St" -> "Southwest 4th Street", "I-97" -> "Interstate 97".

#### `gtageolib.normalize(value)`

Text as search compares it: lowercase, accents removed.

#### `gtageolib.inside(rings, x, y)`

True if (x, y) is inside the rings ([[x, y], ...] each), even-odd: holes and several parts at once.

### `Geo` (returned by `load`)

`geo.buildings` holds the optional 2D footprints from `data/buildings.json`. Enable them with
`buildings=True` in Python or `{buildings: true}` in JavaScript. Each building is `[id, polygons]`
with a game building ID or null. Each polygon contains an exterior ring followed by any holes.
Rings index the shared `nodes` array of `[x, y]` coordinates in game meters. Routing uses the
smaller derived `terrain_10m.bin` grid, whose cells describe water, land, and building obstacles.

#### `geo.geocode(location=None, address=None, limit=10)`

Geocoding (Google's Geocoding API). location=(x, y): reverse, the address of a point,
{plus_code, results, status}, most specific result first. address="...": forward, the places,
roads and areas that match, {results, status}, at most limit.

#### `geo.reverse_geocode(x, y)`

Reverse geocoding: geocode(location=(x, y)).

#### `geo.geocode_address(address, limit=10)`

Forward geocoding: geocode(address=..., limit=...).

#### `geo.get_address(x, y)`

The formatted address of a point (its most specific result), or None.

#### `geo.place(id)`

Place Details (Google's Places API, New) of a place id ("L172", "G3935515280"): {id,
displayName, formattedAddress, addressComponents, location, viewport, plusCode, types,
primaryType, iconMaskBaseUri, iconBackgroundColor, photos, realLife}, or None.

#### `geo.autocomplete(input, limit=10)`

Autocomplete (Google's Places API, New): {suggestions: [{placePrediction: {placeId,
text, structuredFormat, types, location, viewport, ...}}]}, at most limit. Finds places, roads,
areas, water and postal codes; a plus code decodes to its cell.

#### `geo.search(query, limit=10)`

The same hits as autocomplete, as plain dicts: [{type, id, name, detail, point, bounds, ...}].
Every word of the query appears in the name, address, tags or id; best matches first.

#### `geo.get_categories(query='')`

The category keywords that start with the query (all for ""), alphabetical:
[{keyword, categories, icon, iconMaskBaseUri, count}].

#### `geo.places_in_category(keyword_or_category)`

All places of a category keyword (or of one category): [{id, name, point, category,
icon, enterable, ...}].

#### `geo.photo_url(name)`

The image URL of a photo name ("places/L172/photos/ig", or .../rl), or None.

#### `geo.landmark(id)`

The full landmark record of an id (addresses, coordinates, photo sizes, tags), or None.

#### `geo.get_elevation(locations=None, path=None, samples=2)`

Elevation (Google's Elevation API) at locations [(x, y), ...], or at samples points along
a path: {results: [{elevation, location, resolution}], status}. Needs elevation or routing.

#### `geo.elevation_at(x, y)`

The ground elevation at a point in meters (bilinear on the 10 m grid), or None.

#### `geo.compute_routes(request)`

With `routeModifiers.allowBoat` enabled, the router can compare a shipping-lane route with the road
route. It uses the grid to reach the shipping lanes and leave them, and follows a single continuous
boat leg on the shipping network in between. Boat speed is 25 mph in open water and 50 mph on shipping
lanes. The slower lane speeds in the game data remain available for later comparison. Named
shipping edges use the water body covering the greatest length of the edge. Boat steps merge
consecutive edges with the same name and expose it as `waterBodyName`.

Routes (Google's Routes API, computeRoutes). request: {origin: [x, y], destination,
intermediates, travelMode (DRIVE, WALK, TRANSIT), transitPreferences: {allowedTravelModes: [BUS,
RAIL, SUBWAY, TRAIN, FERRY]}, routeModifiers: {avoidFerries, allowBoat, allowBicycle, allowHelicopter, allowPlane}, departureTime (ms or ISO 8601;
default now), timeType (real, game)}. Returns {routes: [{legs: [{steps, ...}], distanceMeters,
duration, polyline, viewport, startTime, endTime, timeType}], status}. Needs routing.

For walking, the router combines the pedestrian graph with off-network travel on the terrain grid.
Scheduled transit and motor-vehicle access retain their existing connectors.
With `allowBicycle` enabled, the router also considers cycling. The terrain speed is 10 mph
with the walking slope penalty. Dedicated bike paths and roads flagged with bike lanes allow up
to 20 mph, capped by the road speed limit. These steps use `BICYCLE`; named road steps carry
`streetName`. Bikes can use mapped bridges but cannot cross open water on the terrain grid.

Passenger transit uses compact, precomputed vehicle lifetimes in `data/transit_schedule.json`.
`make/make_transit_schedule.py` reuses the transit visualization's game-derived route origins,
lap timings and slot placement. Vehicles start at 10:00 and survivors keep their positions
through service changes and midnight. The router looks up the next departure at the boarding
stop and only offers a ride if that vehicle remains active through the alighting stop.
Supply `gameClock: {date: "MM-DD", minute: 600}` to select a seasonal clock. Simulation
service changes use the center-of-map clock, as in the video. Requests without `gameClock`
use February 7 for vehicle timing and the local timetable departure hour. The default omits
weekday-specific overrides beyond the exported game service periods. Missing simulation
data falls back to the older timetable estimate.

With `allowHelicopter` or `allowPlane` enabled, routing compares surface travel with air paths
and their ground access legs. The `HELICOPTER` and `PLANE` steps carry `aviationDetails`
for flight, takeoff, and landing. Aircraft avoid the configured no-fly polygons. Rooftop pad access
uses the elevation difference to the ground-network anchor and the normal walking slope penalty.

#### `geo.static_map(center, zoom, size=(640, 640), maptype='roadmap', markers=())`

A map image (Pillow) of size (w, h) around center (x, y) at zoom 0-6 (32 m per pixel at
0, halving each level), maptype "roadmap" or "satellite". markers: [{"points": [(x, y), ...],
"icon": category, "color": "#rrggbb"}, or {"place": id}].

#### `geo.nearest_point(x, y, distance=None)`

The closest landmark or place within distance meters (default 25), or None.

#### `geo.nearest_road(x, y, distance=None)`

The nearest named road within distance meters (default 25): {short_name, long_name,
distance, point}, or None.

#### `geo.water_body(x, y)`

The water body at a point, or None.

#### `geo.is_land(x, y)`

True or False from the land mask, None without it (load with land=True).

#### `geo.pieces_with(field, value)`

All pieces of an area, e.g. ("natural_feature", "Big Pine"): [{index, props, rings, box}].

#### `geo.format(components)`

The formatted address of a list of address components.

<!-- /reference -->

## Links

[api.gtadb.org](https://api.gtadb.org): a public API based on the gtageolib Python library

[leonida.gtadb.org](https://leonida.gtadb.org): an interactive map that uses the gtageolib JavaScript library

## License

MIT (code) / CC BY 4.0 (data). Attribution: gtadb.org and all contributors.

## Disclaimer

GTAGEOLIB (THE "SOFTWARE") AND ANY ACCOMPANYING GEOGRAPHIC DATA (THE "DATA") ARE PROVIDED "AS IS" AND "AS AVAILABLE", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, POSITIONAL ACCURACY, AND NONINFRINGEMENT.

**1. No Guarantee of Accuracy.** The Data may contain errors, omissions, or outdated information. Roads, waterways, buildings, businesses, and administrative boundaries in the State of Leonida are subject to change without notice. Nothing in the Data constitutes a legal survey, a nautical or aeronautical chart, or evidence of title to real property.

**2. Navigation.** The Data is not intended to be the sole means of navigation on land, at sea, or in the air. Users operating a vehicle, vessel, or aircraft in Leonida do so at their own risk and remain solely responsible for observing posted signs, prevailing conditions, wildlife, and the lawful instructions of local authorities. A route returned by the Software does not imply that such route is safe, lawful, or passable, or that the user has a right of access.

**3. Third-Party Rights.** The Data may contain names, trademarks, service marks, and trade dress of businesses, institutions, and public bodies operating in Leonida. All such marks are the property of their respective owners and are used for identification purposes only. Their inclusion does not imply any affiliation with, or sponsorship or endorsement by, such owners, nor any opinion as to the quality, legality, or continued existence of their goods and services. No warranty of noninfringement is given in this respect. For the avoidance of doubt, neither gtadb.org nor the authors of the Software are affiliated with rockstargames.com.

**4. Limitation of Liability.** IN NO EVENT SHALL THE AUTHORS, CONTRIBUTORS, OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES, OR OTHER LIABILITY, WHETHER IN CONTRACT, TORT, OR OTHERWISE, ARISING FROM OR IN CONNECTION WITH THE USE OF THE DATA IN LEONIDA, INCLUDING BUT NOT LIMITED TO LOSS OF VEHICLE, CARGO, INCOME, OR LIBERTY, MEDICAL EXPENSES, IMPOUND FEES, MISSED APPOINTMENTS, AND ENCOUNTERS WITH PREDATORY SPECIES, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

**5. Emergencies.** The Data must not be relied upon in an emergency, including any emergency caused by the user.

**6. Severability.** If any provision of this disclaimer is held to be unenforceable in Leonida or any other jurisdiction, the remaining provisions shall remain in full force and effect.
