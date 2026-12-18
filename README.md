![gtamaplib](gtageolib.png)

# gtageolib

Geodata for all of Leonida, in JavaScript and Python.

## Documentation

<!-- reference -->

### Module `gtageolib` (0.1.0)

#### `gtageolib.load(base, land=False, roads=True, places=True, landmarks=None, elevation=False, routing=False, icons=None, landmark_distance=25, road_distance=25)`

Load the data folder and return a Geo.
base: path of the data folder. land: also load the 1 m land mask (33 MB; exact water outlines).
roads, places: load the road network and the places (ATMs, bus stops, charging stations).
landmarks: path of another landmarks file (False: none; default: the copy in the data folder).
elevation: load the 10 m elevation grid. routing: everything compute_routes needs.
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

Routes (Google's Routes API, computeRoutes). request: {origin: [x, y], destination,
intermediates, travelMode (DRIVE, WALK, TRANSIT), transitPreferences: {allowedTravelModes: [BUS,
RAIL, SUBWAY, TRAIN, FERRY]}, routeModifiers: {avoidFerries}, departureTime (ms or ISO 8601;
default now), timeType (real, game)}. Returns {routes: [{legs: [{steps, ...}], distanceMeters,
duration, polyline, viewport, startTime, endTime, timeType}], status}. Needs routing.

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