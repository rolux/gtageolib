"""gtageolib: Leonida geodata lookups. One file, Python standard library only.

    import gtageolib
    geo = gtageolib.load("data")                    # the data folder (data/manifest.json)
    geo.geocode(location=(x, y))                    # reverse geocoding, Google's response format
    geo.geocode(address="Jack of Hearts")           # forward geocoding (also "M15+I6E2")
    geo.search("jack of")                           # autocomplete items
    geo.place("L172")                               # Place Details: icon, color, photos, real life
    geo.get_categories("cl")                        # category suggestions
    geo.places_in_category("clothes")
    geo.get_address(x, y)
    geo.get_elevation(locations=[(x, y)])           # load(..., elevation=True)
    geo.compute_routes({"origin": ..., ...})        # load(..., routing=True)
    geo.static_map(center=(x, y), zoom=5)           # a PIL image (needs Pillow, only for this)
    gtageolib.encode_plus_code(x, y), gtageolib.decode_plus_code(code)

A port of js/gtageolib.js: same data, same rules, same answers (the JSON of the responses is identical;
the Routes request and response keep Google's camelCase names). Coordinates are game meters, x east,
y north. The JS file has the full comments on the formats; this one says what differs.
"""
import heapq
import json
import math
import os
import re
import sys
import time
import unicodedata
from array import array
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

VERSION = "0.1.0"
COUNTRY = {"long_name": "United States of America", "short_name": "USA"}
STATE = {"long_name": "Leonida", "short_name": "LE"}
# the address, most specific first
LEVELS = [
    "neighborhood", "sublocality_level_1", "locality", "administrative_area_level_3",
    "postal_code", "natural_feature", "colloquial_area", "administrative_area_level_2",
    "administrative_area_level_1", "country",
]
TYPES = {
    "sublocality_level_1": ["sublocality_level_1", "sublocality", "political"],
    "neighborhood": ["neighborhood", "political"],
    "locality": ["locality", "political"],
    "administrative_area_level_3": ["administrative_area_level_3", "political"],
    "administrative_area_level_2": ["administrative_area_level_2", "political"],
    "administrative_area_level_1": ["administrative_area_level_1", "political"],
    "colloquial_area": ["colloquial_area", "political"],
    "country": ["country", "political"],
    "postal_code": ["postal_code"],
    "natural_feature": ["natural_feature", "establishment"],
    "premise": ["premise"],
    "route": ["route"],
    "intersection": ["intersection"],          # a corner: "Thompson Ave & Barlow St"
    "point_of_interest": ["point_of_interest", "establishment"],
    "plus_code": ["plus_code"],
}
RANK = {"point_of_interest": -1, "premise": 0, "route": 0.5, "neighborhood": 2, "sublocality_level_1": 3,
        "locality": 4, "administrative_area_level_3": 4, "postal_code": 5, "colloquial_area": 7,
        "administrative_area_level_2": 8, "administrative_area_level_1": 9, "country": 10}
ROAD_SKIP = {"train_track"}                    # road classes that are no route
GRID = 512                                     # spatial index cell, meters
PHOTOS = "https://raw.githubusercontent.com/rolux/gtadb.org/main/map/photos/6/{},{}.jpg"


# ------------------------------------------------------------------------------ small helpers

def js_round(x, digits=0):
    """Round as JavaScript's Math.round (halves up), so both libraries print the same numbers."""
    f = 10 ** digits
    value = math.floor(x * f + 0.5) / f
    return int(value) if digits == 0 else value


def place_component(c):
    """An address component as Places (New) writes it: {longText, shortText, types} (Geocoding: long_name, short_name)."""
    rest = {k: v for k, v in c.items() if k not in ("long_name", "short_name")}
    return {"longText": c["long_name"], "shortText": c["short_name"], **rest}


def mm(point):
    """Coordinates to the millimeter (the landmark file has full doubles); rounds as JS does."""
    return [js_round(c, 3) for c in point]


def normalize(value):
    """Text as search compares it: lowercase, accents removed."""
    text = unicodedata.normalize("NFKD", str(value))
    return "".join(c for c in text if not unicodedata.combining(c)).lower()


def natural_key(text):
    return [int(part) if part.isdigit() else part.casefold() for part in re.split(r"(\d+)", text)]


def joaat(text):
    h = 0
    for c in str(text).lower().encode():
        h = (h + c) & 0xFFFFFFFF
        h = (h + (h << 10)) & 0xFFFFFFFF
        h ^= h >> 6
    h = (h + (h << 3)) & 0xFFFFFFFF
    h ^= h >> 11
    return (h + (h << 15)) & 0xFFFFFFFF


# ------------------------------------------------------------------------------ street names

ROUTE_PREFIX = {"I": "Interstate", "US": "U.S. Route", "SR": "State Road", "CR": "County Road"}
DIRECTION = {"N": "North", "S": "South", "E": "East", "W": "West",
             "NE": "Northeast", "NW": "Northwest", "SE": "Southeast", "SW": "Southwest"}
STREET_TYPE = {"St": "Street", "Rd": "Road", "Dr": "Drive", "Ave": "Avenue", "Ln": "Lane", "Ct": "Court",
               "Cir": "Circle", "Blvd": "Boulevard", "Hwy": "Highway", "Pl": "Place", "Pkwy": "Parkway",
               "Cswy": "Causeway", "Trl": "Trail", "Ter": "Terrace", "Brg": "Bridge"}
STREET = re.compile(r"^(I|US|SR|CR)[- ]\w+$|\b(St|Rd|Dr|Ave|Ln|Ct|Cir|Blvd|Hwy|Pl|Pkwy|Cswy|Trl|Ter|Brg|Way|"
                    r"Loop|Walk|Path|Lane|Street|Road|Drive|Avenue|Boulevard|Highway|Causeway)$")


def long_street_name(name):
    """The long form of a street name as the game writes it (the short form, as on the signs):
    "SW 4th St" -> "Southwest 4th Street", "I-97" -> "Interstate 97"."""
    if " & " in name:
        return " & ".join(long_street_name(part) for part in name.split(" & "))
    m = re.fullmatch(r"(I|US|SR|CR)[- ](\w+)", name)
    if m:
        return f"{ROUTE_PREFIX[m[1]]} {m[2]}"
    words = name.split(" ")
    if len(words) > 1 and words[0] in DIRECTION:
        words[0] = DIRECTION[words[0]]
    if len(words) > 1 and words[-1] in STREET_TYPE:
        words[-1] = STREET_TYPE[words[-1]]
    return " ".join(words)


# ------------------------------------------------------------------------------ plus codes

def encode_plus_code(x, y):
    """The plus code of a point, e.g. (-1088.575, 239.858) -> "L14+X7S7".
    26 x 26 cells of 1000 m (letters A-Z west to east, numbers 1-26 south to north), each divided twice
    more in the same way; "+" after the first pair. None outside x, y in [-13000, 13000)."""
    if not (math.isfinite(x) and math.isfinite(y)) or not (-13000 <= x < 13000 and -13000 <= y < 13000):
        return None
    cf, rf = (x + 13000) / 26000, (y + 13000) / 26000
    parts = []
    for _ in range(3):
        cf, rf = cf * 26, rf * 26
        c, r = min(25, math.floor(cf)), min(25, math.floor(rf))
        parts.append(f"{chr(65 + c)}{r + 1}")
        cf, rf = cf - c, rf - r
    return parts[0] + "+" + parts[1] + parts[2]


def decode_plus_code(code):
    """The cell of a plus code (1 to 3 pairs): {center: [x, y], size (meters), bounds:
    {northeast, southwest}}, or None if it is not one."""
    text = str(code).upper().replace("+", "", 1)
    pairs = re.findall(r"[A-Z]\d{1,2}", text)
    if not pairs or "".join(pairs) != text or len(pairs) > 3:
        return None
    x = y = -13000.0
    size = 26000.0
    for p in pairs:
        c, r = ord(p[0]) - 65, int(p[1:]) - 1
        if not 0 <= r <= 25:
            return None
        size /= 26
        x, y = x + c * size, y + r * size
    return {"center": [x + size / 2, y + size / 2], "size": size,
            "bounds": {"southwest": [x, y], "northeast": [x + size, y + size]}}


# ------------------------------------------------------------------------------ geometry

def rings_of(polygons, nodes):
    """[[ring of node indices, hole, ...], ...] -> all rings as point lists (even-odd needs no nesting)."""
    return [[nodes[i] for i in ring] for poly in polygons for ring in poly]


def box_of(rings):
    xs = [p[0] for ring in rings for p in ring]
    ys = [p[1] for ring in rings for p in ring]
    return [min(xs), min(ys), max(xs), max(ys)]


def inside(rings, x, y):
    """True if (x, y) is inside the rings ([[x, y], ...] each), even-odd: holes and several parts at once."""
    hit = False
    for ring in rings:
        j = len(ring) - 1
        for i in range(len(ring)):
            xi, yi = ring[i][0], ring[i][1]
            xj, yj = ring[j][0], ring[j][1]
            if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
                hit = not hit
            j = i
    return hit


def point_in(rings, b):
    """A point inside the rings: the box center if inside, else the middle of the widest inside run on a
    horizontal line."""
    cx, cy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
    if inside(rings, cx, cy):
        return [cx, cy]
    for f in (0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8):
        y = b[1] + f * (b[3] - b[1])
        xs = []
        for ring in rings:
            j = len(ring) - 1
            for i in range(len(ring)):
                (xi, yi), (xj, yj) = ring[i][:2], ring[j][:2]
                if (yi > y) != (yj > y):
                    xs.append((xj - xi) * (y - yi) / (yj - yi) + xi)
                j = i
        xs.sort()
        best, width = None, 0
        for i in range(0, len(xs) - 1, 2):
            if xs[i + 1] - xs[i] > width:
                width, best = xs[i + 1] - xs[i], [(xs[i] + xs[i + 1]) / 2, y]
        if best:
            return best
    return [cx, cy]


def area_moments(rings):
    """Signed area and first moments. GeoLib outer rings are CCW and holes are CW."""
    area = x_moment = y_moment = 0
    for ring in rings:
        x0, y0 = ring[-1]
        for x1, y1 in ring:
            cross = x0 * y1 - x1 * y0
            area += cross
            x_moment += (x0 + x1) * cross
            y_moment += (y0 + y1) * cross
            x0, y0 = x1, y1
    return area, x_moment, y_moment


def area_search_point(parts, bounds):
    area = x_moment = y_moment = 0
    for part in parts:
        a, mx, my = part["moments"]
        area += a
        x_moment += mx
        y_moment += my
    center = ([x_moment / (3 * area), y_moment / (3 * area)] if area else
              [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2])
    x, y = center
    for part in parts:
        west, south, east, north = part["box"]
        if west <= x <= east and south <= y <= north and inside(part["rings"], x, y):
            return center
    # Islands and holes can leave the centroid outside. Use the closest interior representative.
    best, distance = center, float("inf")
    for part in parts:
        if "representative" not in part:
            point = point_in(part["rings"], part["box"])
            part["representative"] = point if inside(part["rings"], *point) else None
        point = part["representative"]
        if point is None:
            continue
        d = (point[0] - x) ** 2 + (point[1] - y) ** 2
        if d < distance:
            best, distance = point, d
    return best


def area_of(polygons, nodes):
    total = 0.0
    for poly in polygons:
        for k, ring in enumerate(poly):
            a, j = 0.0, len(ring) - 1
            for i in range(len(ring)):
                (xi, yi), (xj, yj) = nodes[ring[i]][:2], nodes[ring[j]][:2]
                a += (xj + xi) * (yj - yi)
                j = i
            total += (-1 if k else 1) * abs(a) / 2
    return total


def box(b):
    return {"northeast": [b[2], b[3]], "southwest": [b[0], b[1]]}


def union(a, b):
    return list(b) if a is None else [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]


def cell_range(lo, hi):
    return range(math.floor(lo / GRID), math.floor(hi / GRID) + 1)


class Index:
    """Items with "box" and "rings", bucketed by GRID cells."""

    def __init__(self, items):
        self.cells = {}
        for item in items:
            x0, y0, x1, y1 = item["box"]
            for i in cell_range(x0, x1):
                for j in cell_range(y0, y1):
                    self.cells.setdefault((i, j), []).append(item)

    def at(self, x, y):
        cell = self.cells.get((math.floor(x / GRID), math.floor(y / GRID)), [])
        return [it for it in cell if it["box"][0] <= x <= it["box"][2] and it["box"][1] <= y <= it["box"][3]
                and inside(it["rings"], x, y)]


# ------------------------------------------------------------------------------ loading

def load(base, land=False, roads=True, places=True, landmarks=None, elevation=False, routing=False,
         icons=None, landmark_distance=25, road_distance=25, buildings=False):
    """Load the data folder and return a Geo.
    base: path of the data folder. land: also load the 1 m land mask (33 MB; exact water outlines).
    roads, places: load the road network and the places (ATMs, bus stops, charging stations).
    landmarks: path of another landmarks file (False: none; default: the copy in the data folder).
    elevation: load the 10 m elevation grid. routing: everything compute_routes needs.
    buildings: load the vector footprints as geo.buildings.
    icons: base URL of the place icons (default: ../images/places/ next to the data).
    landmark_distance, road_distance: meters within which a point snaps to a place or a road (25)."""
    def read(name, binary=False):
        path = os.path.join(base, name)
        if binary:
            with open(path, "rb") as f:
                return f.read()
        with open(path, encoding="utf-8") as f:
            return json.load(f)

    manifest = read("manifest.json")
    if landmarks is False:
        landmarks_data = None
    elif landmarks:
        with open(landmarks, encoding="utf-8") as f:
            landmarks_data = json.load(f)
    else:
        landmarks_data = read(manifest["landmarks"]["file"])
    extra = {
        "routes": read(manifest["routes"]["file"]) if roads or routing else None,
        "landmarks": landmarks_data,
        "buildings": read(manifest["buildings"]["file"]) if buildings else None,
        "places": read(manifest["places"]["file"]) if places else None,
        "categories": read(manifest["categories"]["file"]) if "categories" in manifest else [],
        "elevation": read(manifest["elevation_10m"]["file"], True) if elevation or routing else None,
        "schedules": read(manifest["schedules"]["file"]) if routing else None,
        "terrain": read(manifest["terrain_10m"]["file"], True) if routing else None,
        "aviation": read(manifest["aviation"]["file"]) if routing and "aviation" in manifest else None,
        "game_clock": read(manifest["game_clock"]["file"]) if routing and "game_clock" in manifest else None,
        "vehicles": read(manifest["transit_schedule"]["file"])
        if routing and "game_clock" in manifest and "transit_schedule" in manifest else None,
        "icons": icons if icons is not None else os.path.join(base, "..", "images", "places", ""),
        "landmark_distance": landmark_distance, "road_distance": road_distance,
    }
    geo = Geo(manifest, read(manifest["geocoding"]["file"]), read(manifest["premises"]["file"]),
              read(manifest["land_1m"]["file"], True) if land else None, **extra)
    geo.images = os.path.join(base, "..", "images")
    return geo


# ------------------------------------------------------------------------------ lookups

class Geo:
    def __init__(self, manifest, geocoding, premises, land=None, routes=None, landmarks=None, places=None,
                 categories=(), elevation=None, schedules=None, terrain=None, icons="", aviation=None,
                 landmark_distance=25, road_distance=25, buildings=None, game_clock=None, vehicles=None):
        self.game_clock = game_clock
        self.manifest = manifest
        self.buildings = buildings
        self.version = VERSION
        self.landmark_distance, self.road_distance = landmark_distance, road_distance
        g, s = geocoding, geocoding["strings"]
        self.fields = g["fields"]
        self.ours = {s[i] for i in g.get("ours", [])}
        self.pieces = []
        for index, p in enumerate(g["pieces"]):
            rings = rings_of(p["polygons"], g["nodes"])
            props = {f: None if v is None else s[v] for f, v in zip(self.fields, p["properties"])}
            self.pieces.append({"index": index, "props": props, "rings": rings, "box": box_of(rings)})
        self.water = []
        for index, w in enumerate(g["water"]):
            rings = rings_of(w["polygons"], g["nodes"])
            self.water.append({"index": index, "name": s[w["natural_feature"]], "rings": rings, "box": box_of(rings)})
        self.premises = []
        for index, p in enumerate(premises["premises"]):
            rings = rings_of(p["polygons"], premises["nodes"])
            self.premises.append({"index": index, "name": p["name"], "ours": p.get("provenance") == "ours",
                                  "approximate": bool(p.get("approximate")), "sources": p.get("sources"),
                                  "rings": rings, "box": box_of(rings), "area": area_of(p["polygons"], premises["nodes"])})
        self.piece_index, self.water_index = Index(self.pieces), Index(self.water)
        self.premise_index = Index(self.premises)
        # bounds of every value at every level (keyed with the county: equal names in other counties)
        self.bounds = {}
        for p in self.pieces:
            for f in self.fields:
                if p["props"][f] is not None:
                    k = self.key(f, p["props"][f], p["props"])
                    self.bounds[k] = union(self.bounds.get(k), p["box"])
        for w in self.water:
            k = "water|" + w["name"]
            self.bounds[k] = union(self.bounds.get(k), w["box"])
        self.land = {"bits": land, **manifest["land_1m"]} if land else None
        self.elevation_grid = None
        if elevation:
            values = array("h", elevation)
            if sys.byteorder == "big":
                values.byteswap()
            self.elevation_grid = {"values": values, **manifest["elevation_10m"]}
        self.load_roads(routes)
        self.category_rows = list(categories or [])
        self.icon_base = icons
        self.load_points(landmarks, places)
        self.router = (Router(self, routes, schedules, terrain, manifest["terrain_10m"], aviation, vehicles)
                       if schedules and terrain and routes else None)
        self.search_index = None

    # -------------------------------------------------------------------------- categories, places

    def resolve_category(self, tags):
        """As Leonida: a mapped "#tag" wins over a mapped plain tag, ties by mapping order; unmapped: generic."""
        plain = None
        for r in self.category_rows:
            if r["category"] == "bus":
                continue                       # bus stops come only from the game
            if "#" + r["category"] in tags:
                return r["category"], r["icon"], self.enterable(r["category"], tags)
            if plain is None and r["category"] in tags:
                plain = r
        if plain:
            return plain["category"], plain["icon"], self.enterable(plain["category"], tags)
        return None, "generic", False

    @staticmethod
    def enterable(category, tags):
        if category in ("atm", "bus", "charger"):
            return True
        if category in ("office", "residential"):
            return "enterable" in tags and "notenterable" not in tags
        return "#" + category in tags

    def get_categories(self, query=""):
        """The category keywords that start with the query (all for ""), alphabetical:
        [{keyword, categories, icon, iconMaskBaseUri, count}]."""
        phrase = re.sub(r"\s+", " ", normalize(query or "").strip())
        by_keyword = {}
        for r in self.category_rows:
            if r.get("search") is False:
                continue
            k = by_keyword.setdefault(r["keyword"], {"keyword": r["keyword"], "categories": [], "icon": r["icon"]})
            k["categories"].append(r["category"])
        out = [k for k in by_keyword.values() if normalize(k["keyword"]).startswith(phrase)]
        out.sort(key=lambda k: natural_key(k["keyword"]))
        return [{**k, "iconMaskBaseUri": self.icon_base + k["icon"], "count": len(self.places_in_category(k["keyword"]))}
                for k in out]

    def places_in_category(self, keyword_or_category):
        """All places of a category keyword (or of one category): [{id, name, point, category,
        icon, enterable, ...}]."""
        cats = {r["category"] for r in self.category_rows
                if keyword_or_category in (r["keyword"], r["category"])}
        return [p for bucket in self.points.values() for p in bucket if p["category"] in cats]

    @staticmethod
    def icon_color(p):
        return "#C0C0FF" if p["enterable"] else "#FFC0C0"

    def place(self, id):
        """Place Details (Google's Places API, New) of a place id ("L172", "G3935515280"): {id,
        displayName, formattedAddress, addressComponents, location, viewport, plusCode, types,
        primaryType, iconMaskBaseUri, iconBackgroundColor, photos, realLife}, or None."""
        p = self.point_by_id.get(id)
        if not p:
            return None
        results = self.reverse_geocode(*p["point"])["results"]
        own = next((r for r in results if r.get("place_id") == id), results[0] if results else None)
        d = self.landmark_distance
        x, y = p["point"]
        out = {
            "id": id, "displayName": {"text": p["name"]},
            "formattedAddress": own["formatted_address"] if own else "",
            "addressComponents": [place_component(c) for c in own["address_components"]] if own else [],
            "location": p["point"], "viewport": box([x - d, y - d, x + d, y + d]),
            "plusCode": {"globalCode": encode_plus_code(x, y)},
            "types": ([p["category"]] if p["category"] else []) + ["point_of_interest", "establishment"],
            "primaryType": p["category"],
            "iconMaskBaseUri": self.icon_base + p["icon"], "iconBackgroundColor": self.icon_color(p),
            "photos": [],
        }
        lm = self.landmark(id) if p["kind"] == "landmark" else None
        attribution = [{"displayName": "gtadb.org (CC BY 4.0)", "uri": "https://gtadb.org"}]
        if lm and lm["ig_photo_size"]:
            out["photos"].append({"name": f"places/{id}/photos/ig", "widthPx": lm["ig_photo_size"][0],
                                  "heightPx": lm["ig_photo_size"][1], "authorAttributions": attribution})
        if lm and (lm["rl_address"] or lm["rl_coordinates"] or lm["rl_photo_size"]):
            rl = lm["rl_coordinates"]
            out["realLife"] = {
                "formattedAddress": lm["rl_address"] or None,
                "location": {"latitude": rl[0], "longitude": rl[1]} if rl else None,
                "photos": [{"name": f"places/{id}/photos/rl", "widthPx": lm["rl_photo_size"][0],
                            "heightPx": lm["rl_photo_size"][1], "authorAttributions": attribution}]
                          if lm["rl_photo_size"] else [],
            }
        return out

    @staticmethod
    def photo_url(name):
        """The image URL of a photo name ("places/L172/photos/ig", or .../rl), or None."""
        m = re.fullmatch(r"places/(L\d+)/photos/(ig|rl)", name)
        return PHOTOS.format(m[1], m[2]) if m else None

    def landmark(self, id):
        """The full landmark record of an id (addresses, coordinates, photo sizes, tags), or None."""
        return self.landmarks.get(id)

    # -------------------------------------------------------------------------- search

    def build_search(self):
        items = []
        d = self.landmark_distance

        def place_of(pt):
            q = self.piece(*pt)
            if not q:
                return ""
            props = q["props"]
            return ", ".join(v for v in (props["neighborhood"] or props["sublocality_level_1"],
                                         props["locality"] or props["administrative_area_level_3"]) if v)

        for bucket in self.points.values():
            for p in bucket:
                lm = self.landmark(p["id"]) if p["kind"] == "landmark" else None
                x, y = p["point"]
                items.append({
                    "type": "point_of_interest", "id": p["id"], "name": p["name"], "point": p["point"],
                    "iconMaskBaseUri": self.icon_base + p["icon"], "iconBackgroundColor": self.icon_color(p),
                    "bounds": [x - d, y - d, x + d, y + d],
                    "detail": ",".join(p["address"].split(",")[1:]).strip() if lm else place_of(p["point"]),
                    "rl_address": lm["rl_address"] if lm else "",
                    "_extra": [lm["rl_address"], *lm["tags"], long_street_name(p["street"]) if p["street"] else ""]
                             if lm else [p.get("group") or ""],
                })
        for pr in self.premises:
            items.append({"type": "premise", "id": f"premise:{pr['index']}", "name": pr["name"],
                          "point": point_in(pr["rings"], pr["box"]), "bounds": pr["box"], "detail": ""})
        # areas: one item per value (and county), centered on the whole area
        fields = ["neighborhood", "sublocality_level_1", "locality", "administrative_area_level_3",
                  "colloquial_area", "administrative_area_level_2", "natural_feature", "postal_code"]
        areas = {}
        for p in self.pieces:
            if not p["props"]["administrative_area_level_1"]:
                continue
            part = {"rings": p["rings"], "box": p["box"], "moments": area_moments(p["rings"])}
            for f in fields:
                v = p["props"][f]
                if v is None:
                    continue
                k = self.key(f, v, p["props"])
                a = areas.setdefault(k, {"field": f, "value": v, "props": p["props"], "parts": []})
                a["parts"].append(part)
        for k, a in areas.items():
            props = a["props"]
            parent = ("Leonida" if a["field"] == "administrative_area_level_2" else
                      ", ".join(v for v in (props["locality"] or props["administrative_area_level_3"],
                                            props["administrative_area_level_2"]) if v and v != a["value"]))
            bounds = self.bounds[k]
            items.append({"type": a["field"], "id": k, "name": a["value"],
                          "point": area_search_point(a["parts"], bounds),
                          "bounds": bounds, "detail": parent})
        ids = {it["id"] for it in items}
        for w in self.water:
            k = "water|" + w["name"]
            if k not in ids:
                ids.add(k)
                items.append({"type": "natural_feature", "id": k, "name": w["name"],
                              "point": point_in(w["rings"], w["box"]), "bounds": self.bounds[k], "detail": "water"})
        # roads: every name once, bounds of all its segments, a point on the segment nearest the middle
        roads = {}
        for bucket in self.roads.values():
            for seg in bucket:
                r = roads.setdefault(seg[4], {"box": None, "segs": {}})
                r["box"] = union(r["box"], [min(seg[0], seg[2]), min(seg[1], seg[3]), max(seg[0], seg[2]), max(seg[1], seg[3])])
                r["segs"][id(seg)] = seg
        for name, r in roads.items():
            cx, cy = (r["box"][0] + r["box"][2]) / 2, (r["box"][1] + r["box"][3]) / 2
            mids = [((s[0] + s[2]) / 2, (s[1] + s[3]) / 2) for s in r["segs"].values()]
            best = min(mids, key=lambda m: (m[0] - cx) ** 2 + (m[1] - cy) ** 2)
            items.append({"type": "route", "id": "route:" + name, "name": name, "point": list(best),
                          "bounds": r["box"], "detail": "", "_extra": [long_street_name(name)]})
        for it in items:
            it["_name"] = normalize(it["name"])
            it["_record"] = ", ".join(normalize(v) for v in [it["name"], it["detail"], *it.get("_extra", []), it["id"]] if v)
        self.search_index = items

    def search(self, query, limit=10):
        """The same hits as autocomplete, as plain dicts: [{type, id, name, detail, point, bounds, ...}].
        Every word of the query appears in the name, address, tags or id; best matches first."""
        query = str(query)
        code = decode_plus_code(query.strip())
        if code and "+" in query:
            c, b = query.strip().upper(), code["bounds"]
            return [{"type": "plus_code", "id": c, "name": c, "detail": "", "point": code["center"],
                     "bounds": [*b["southwest"], *b["northeast"]]}]
        if self.search_index is None:
            self.build_search()
        terms = [t for t in re.split(r"[\s,]+", normalize(query)) if t]
        if not terms:
            return []
        phrase = " ".join(terms)
        ranked = []
        for it in self.search_index:
            name, record = it["_name"], it["_record"]
            if not all(t in record for t in terms):
                continue
            relevance = (0 if name == phrase else 1 if name.startswith(phrase) else 2 if " " + phrase in name
                         else 3 if phrase in name else 4 if all(t in name for t in terms)
                         else 5 if record.startswith(phrase) else 6 if ", " + phrase in record
                         else 7 if phrase in record else 8)
            uncertain = 1 if re.match(r"\s*\?", it["name"]) else 0
            ranked.append((uncertain, relevance, len(name), natural_key(it["name"]), it))
        ranked.sort(key=lambda r: r[:4])
        return [{k: v for k, v in r[4].items() if not k.startswith("_")} for r in ranked[:limit]]

    def autocomplete(self, input, limit=10):
        """Autocomplete (Google's Places API, New): {suggestions: [{placePrediction: {placeId,
        text, structuredFormat, types, location, viewport, ...}}]}, at most limit. Finds places, roads,
        areas, water and postal codes; a plus code decodes to its cell."""
        suggestions = []
        for h in self.search(input, limit):
            p = self.point_by_id.get(h["id"])
            if p:
                types = ([p["category"]] if p["category"] else []) + TYPES["point_of_interest"]
            else:
                types = TYPES.get(h["type"], [h["type"]])
            prediction = {"placeId": h["id"], "text": {"text": ", ".join(v for v in (h["name"], h["detail"]) if v)},
                          "structuredFormat": {"mainText": {"text": h["name"]}}, "types": types,
                          "location": h["point"], "viewport": box(h["bounds"])}
            if h["detail"]:
                prediction["structuredFormat"]["secondaryText"] = {"text": h["detail"]}
            if h.get("iconMaskBaseUri"):
                prediction["iconMaskBaseUri"] = h["iconMaskBaseUri"]
                prediction["iconBackgroundColor"] = h["iconBackgroundColor"]
            suggestions.append({"placePrediction": prediction})
        return {"suggestions": suggestions}

    def geocode_address(self, address, limit=10):
        """Forward geocoding: geocode(address=..., limit=...)."""
        results = []
        for h in self.search(address, limit):
            rev = self.reverse_geocode(*h["point"])["results"]
            head = lambda r: next(c for c in r["address_components"] if c["types"][0] != "plus_code")
            if h["type"] == "plus_code":
                own = rev[0] if rev else None
            else:
                own = next((r for r in rev if r["types"][0] == h["type"]
                            and h["name"] in (head(r)["long_name"], head(r)["short_name"])), None)
            if not own:
                continue
            r = json.loads(json.dumps(own))
            if h["type"] != "plus_code":     # the plus code belongs to points, not to found things
                r["address_components"] = [c for c in r["address_components"] if c["types"][0] != "plus_code"]
                r["formatted_address"] = self.format(r["address_components"])
            if h.get("rl_address"):
                r["irl_address"] = h["rl_address"]
            r["geometry"]["location"] = h["point"]
            r["geometry"]["bounds"] = r["geometry"]["viewport"] = box(h["bounds"])
            r["place_id"] = h["id"]
            if h["type"] == "route":
                r["types"] = TYPES["route"]
            results.append(r)
        return {"results": results, "status": "OK" if results else "ZERO_RESULTS"}

    # -------------------------------------------------------------------------- roads and points

    def load_roads(self, routes):
        """Named road segments, bucketed by GRID cells."""
        self.roads, self.road_names = {}, set()
        if not routes:
            return
        nodes = routes["roads"]["nodes"]
        flags = routes["node_flags"]
        water_bit = 1 << flags.index("PNF_WaterNode") if "PNF_WaterNode" in flags else 0
        for ids, cls, name, *_ in routes["roads"]["ways"]:
            if not name or routes["classes"][cls] in ROAD_SKIP:
                continue
            short = routes["names"][name]
            if not short or "unknown" in short:
                continue
            for a, b in zip(ids, ids[1:]):
                pa, pb = nodes[a], nodes[b]
                if pa[3] & pb[3] & water_bit:
                    continue
                self.road_names.add(short)
                seg = (pa[0], pa[1], pb[0], pb[1], short)
                for gx in cell_range(min(pa[0], pb[0]), max(pa[0], pb[0])):
                    for gy in cell_range(min(pa[1], pb[1]), max(pa[1], pb[1])):
                        self.roads.setdefault((gx, gy), []).append(seg)

    def nearest_road(self, x, y, distance=None):
        """The nearest named road within distance meters (default 25): {short_name, long_name,
        distance, point}, or None."""
        d = self.road_distance if distance is None else distance
        best, best2, seen = None, d * d, set()
        for gx in cell_range(x - d, x + d):
            for gy in cell_range(y - d, y + d):
                for seg in self.roads.get((gx, gy), []):
                    if id(seg) in seen:
                        continue
                    seen.add(id(seg))
                    x0, y0, x1, y1, short = seg
                    dx, dy = x1 - x0, y1 - y0
                    l2 = dx * dx + dy * dy
                    u = max(0, min(1, ((x - x0) * dx + (y - y0) * dy) / l2)) if l2 else 0
                    px, py = x0 + u * dx, y0 + u * dy
                    e2 = (x - px) ** 2 + (y - py) ** 2
                    if e2 <= best2:
                        best2, best = e2, {"short_name": short, "point": [px, py]}
        if not best:
            return None
        return {**best, "long_name": long_street_name(best["short_name"]), "distance": math.sqrt(best2)}

    def load_points(self, landmarks, places):
        """Landmarks (gtadb.org) and, from the game, ATMs, chargers and bus stops."""
        points = []
        premises_by_name = {normalize(p["name"]): p for p in self.premises}
        self.landmarks = {}
        if landmarks:
            items = landmarks.get("landmarks", landmarks)     # the copy, or the live file {id: [...]}
            tag_names = landmarks.get("tags")
            for id, v in items.items():
                tags = [tag_names[t] if isinstance(t, int) and tag_names else t for t in (v[6] if len(v) > 6 else None) or []]
                self.landmarks[id] = {
                    "id": id, "ig_address": v[0] or "", "ig_coordinates": mm(v[1]) if v[1] else None, "ig_photo_size": v[2],
                    "rl_address": v[3] or "", "rl_coordinates": v[4], "rl_photo_size": v[5], "tags": tags,
                    "ig_photo": PHOTOS.format(id, "ig") if v[2] else None,
                    "rl_photo": PHOTOS.format(id, "rl") if v[5] else None,
                }
                parts = [part.strip() for part in str(v[0] or "").split(",")]
                name = parts[0]
                if not name or name == "?" or not v[1]:
                    continue
                street = next((part for part in parts[1:] if part and all(
                    q in self.road_names or STREET.search(q) for q in part.split(" & "))), None)
                premise = next((premises_by_name[normalize(part)] for part in parts[1:]
                                if normalize(part) in premises_by_name), None)
                category, icon, enterable = self.resolve_category([str(t).lower().replace("'", "") for t in tags])
                points.append({"id": id, "kind": "landmark", "name": name, "point": mm(v[1]), "street": street, "premise": premise,
                               "address": v[0], "rl_address": v[3] or "",
                               "category": category, "icon": icon, "enterable": enterable})
        if places:
            def near(category, x, y):
                return any(q["kind"] == "landmark" and q["category"] == category
                           and (q["point"][0] - x) ** 2 + (q["point"][1] - y) ** 2 <= 1 for q in points)
            icon_of = {r["category"]: r["icon"] for r in reversed(self.category_rows)}
            for v in places["places"]:
                group = places["groups"][v[3]]
                type = None if v[4] is None else places["types"][v[4]]
                raw = "" if v[5] is None else places["strings"][v[5]]
                if group == "atm":
                    name, category = "ATM", "atm"
                elif type == "vehiclechargepoint":
                    name, category = "Electric Vehicle Charger", "charger"
                elif group == "bus_stop":
                    name, category = (raw.split(",")[0].strip() + " Bus Stop") if raw else "Bus Stop", "bus"
                else:
                    continue
                if category != "bus" and near(category, v[0], v[1]):
                    continue                   # a game ATM / charger within 1 m of a same-category landmark
                id = f"G{joaat(f'{category}|{js_round(v[0])}|{js_round(v[1])}')}"
                points.append({"id": id, "kind": "place", "group": group, "type": type, "name": name,
                               "point": [v[0], v[1]], "street": None, "category": category,
                               "icon": icon_of.get(category, "generic"), "enterable": True})
        self.point_by_id = {p["id"]: p for p in points}
        self.points = {}
        for p in points:
            self.points.setdefault((math.floor(p["point"][0] / GRID), math.floor(p["point"][1] / GRID)), []).append(p)

    def nearest_point(self, x, y, distance=None):
        """The closest landmark or place within distance meters (default 25), or None."""
        d = self.landmark_distance if distance is None else distance
        best, best2 = None, d * d
        for gx in cell_range(x - d, x + d):
            for gy in cell_range(y - d, y + d):
                for p in self.points.get((gx, gy), []):
                    e2 = (p["point"][0] - x) ** 2 + (p["point"][1] - y) ** 2
                    if e2 <= best2:
                        best2, best = e2, p
        return {**best, "distance": math.sqrt(best2)} if best else None

    @staticmethod
    def key(field, value, props):
        county = "" if field in ("country", "administrative_area_level_1", "administrative_area_level_2") \
            else props["administrative_area_level_2"] or ""
        return f"{field}|{county}|{value}"

    def is_land(self, x, y):
        """True or False from the land mask, None without it (load with land=True)."""
        L = self.land
        if not L:
            return None
        col, row = js_round(x - L["origin"][0]), js_round(L["origin"][1] - y)
        if not (0 <= col < L["size"][0] and 0 <= row < L["size"][1]):
            return False
        i = row * L["size"][0] + col
        return L["bits"][i >> 3] >> (i & 7) & 1 == 1

    def pieces_with(self, field, value):
        """All pieces of an area, e.g. ("natural_feature", "Big Pine"): [{index, props, rings, box}]."""
        return [p for p in self.pieces if p["props"][field] == value]

    # -------------------------------------------------------------------------- elevation

    def elevation_at(self, x, y):
        """The ground elevation at a point in meters (bilinear on the 10 m grid), or None."""
        E = self.elevation_grid
        if not E:
            return None
        fx, fy = (x - E["origin"][0]) / E["spacing"], (E["origin"][1] - y) / E["spacing"]
        c0, r0 = math.floor(fx), math.floor(fy)
        w, h = E["size"]
        if c0 < 0 or r0 < 0 or c0 + 1 >= w or r0 + 1 >= h:
            return None
        v = E["values"]
        q = (v[r0 * w + c0], v[r0 * w + c0 + 1], v[(r0 + 1) * w + c0], v[(r0 + 1) * w + c0 + 1])
        if E["nodata"] in q:
            return None
        u, s = fx - c0, fy - r0
        z = (q[0] * (1 - u) + q[1] * u) * (1 - s) + (q[2] * (1 - u) + q[3] * u) * s
        return js_round(z * E["scale"], 2)

    def get_elevation(self, locations=None, path=None, samples=2):
        """Elevation (Google's Elevation API) at locations [(x, y), ...], or at samples points along
        a path: {results: [{elevation, location, resolution}], status}. Needs elevation or routing."""
        points = [list(p) for p in locations or []]
        if path:
            n = max(2, samples or 2)
            lengths = [0.0]
            for a, b in zip(path, path[1:]):
                lengths.append(lengths[-1] + math.hypot(b[0] - a[0], b[1] - a[1]))
            points = []
            for k in range(n):
                d = lengths[-1] * k / (n - 1)
                i = 1
                while i < len(path) - 1 and lengths[i] < d:
                    i += 1
                seg = lengths[i] - lengths[i - 1]
                f = (d - lengths[i - 1]) / seg if seg else 0
                a, b = path[i - 1], path[i]
                points.append([a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1])])
        spacing = self.elevation_grid["spacing"] if self.elevation_grid else None
        return {"results": [{"elevation": self.elevation_at(x, y), "location": [x, y], "resolution": spacing}
                            for x, y in points],
                "status": "OK" if self.elevation_grid else "INVALID_REQUEST"}

    # -------------------------------------------------------------------------- geocoding

    def piece(self, x, y):
        hits = self.piece_index.at(x, y)
        return hits[0] if hits else None

    def water_body(self, x, y):
        """The water body at a point, or None."""
        if self.is_land(x, y) is True:
            return None
        hits = self.water_index.at(x, y)
        return hits[0] if hits else None

    def component(self, field, value):
        if field == "country":
            return {**COUNTRY, "types": TYPES["country"]}
        if field == "administrative_area_level_1":
            return {**STATE, "types": TYPES["administrative_area_level_1"]}
        c = {"long_name": value, "short_name": value, "types": TYPES[field]}
        if value in self.ours and field != "postal_code":
            c["community"] = True
        return c

    @staticmethod
    def format(components):
        """The formatted address of a list of address components."""
        def get(t):
            return next((c for c in components if c["types"][0] == t), None)
        state = get("administrative_area_level_1")
        first = 1 if components[0]["types"][0] == "plus_code" else 0
        head, name = components[first]["types"][0], components[first]["long_name"]
        if head == "country":
            return COUNTRY["long_name"]
        if head == "administrative_area_level_1":
            return f"{STATE['long_name']}, {COUNTRY['short_name']}"
        if head in ("administrative_area_level_2", "colloquial_area"):
            return f"{name}, {STATE['short_name']}, {COUNTRY['short_name']}"
        parts = []
        for t in ("plus_code", "point_of_interest", "premise", "route", "intersection", "natural_feature",
                  "neighborhood", "sublocality_level_1"):
            c = get(t)
            if t == "natural_feature" and state and head != "natural_feature":
                continue
            v = c and (c["short_name"] if t in ("route", "intersection") else c["long_name"])
            if v and v not in parts:
                parts.append(v)
        place = get("locality") or get("administrative_area_level_3")
        postal = get("postal_code")
        if not state:
            return ", ".join(parts) or "International waters"
        if place and place["long_name"] not in parts:
            parts.append(place["long_name"])
        parts += ["LE" + (" " + postal["long_name"] if postal else ""), COUNTRY["short_name"]]
        return ", ".join(parts)

    def geocode(self, location=None, address=None, limit=10):
        """Geocoding (Google's Geocoding API). location=(x, y): reverse, the address of a point,
        {plus_code, results, status}, most specific result first. address="...": forward, the places,
        roads and areas that match, {results, status}, at most limit."""
        if address is not None:
            return self.geocode_address(address, limit)
        return self.reverse_geocode(*location)

    def reverse_geocode(self, x, y):
        """Reverse geocoding: geocode(location=(x, y))."""
        plus = encode_plus_code(x, y)
        out = {"plus_code": {"global_code": plus}, "results": [], "status": "OK"}
        piece = self.piece(x, y)
        if not piece:
            out["status"] = "ZERO_RESULTS"
            return out
        p = piece["props"]
        in_leonida = bool(p["administrative_area_level_1"])
        water = self.water_body(x, y)
        chain = [(f, p[f]) for f in LEVELS if p[f] is not None and (f != "natural_feature" or in_leonida)]
        land_feature = p["natural_feature"] if in_leonida and p["natural_feature"] else None

        def make(types, components, b, **extra):
            return {"address_components": components, "formatted_address": self.format(components),
                    "geometry": {"location": [x, y], "location_type": "APPROXIMATE", "bounds": box(b), "viewport": box(b)},
                    "types": types, **extra}

        def below(i):
            return [self.component(f, v) for f, v in chain[i:]]

        # the point of interest wins over the road; a landmark keeps the street of its own address
        poi = self.nearest_point(x, y)
        if not in_leonida:
            road = None
        elif poi and poi["street"]:
            road = {"short_name": poi["street"], "long_name": long_street_name(poi["street"])}
        elif poi:
            road = self.nearest_road(*poi["point"])
        else:                                  # on water only roads right there (bridges): within 10 m
            road = self.nearest_road(x, y, min(10, self.road_distance) if water else None)
        route = [{"long_name": road["long_name"], "short_name": road["short_name"],
                  "types": TYPES["intersection" if " & " in road["short_name"] else "route"]}] if road else []
        if poi:
            d = self.landmark_distance
            px, py = poi["point"]
            c = {"long_name": poi["name"], "short_name": poi["name"], "types": TYPES["point_of_interest"]}
            # An explicitly named known premise survives approximate polygon boundaries.
            premise = []
            pr = poi.get("premise")
            if pr:
                component = {"long_name": pr["name"], "short_name": pr["name"], "types": TYPES["premise"]}
                if pr["approximate"]:
                    component["approximate"] = True
                if pr["ours"]:
                    component["community"] = True
                premise.append(component)
            area = below(0)
            if not in_leonida:
                name = (water["name"] if water else p["natural_feature"]) or "International waters"
                area.insert(0, self.component("natural_feature", name))
            r = make(TYPES["point_of_interest"], [c, *premise, *route, *area], [px - d, py - d, px + d, py + d], place_id=poi["id"])
            r["geometry"]["location"], r["geometry"]["location_type"] = poi["point"], "ROOFTOP"
            del r["geometry"]["bounds"]
            out["results"].append(r)
        if road and not poi:
            r = make(TYPES["route"], [*route, *below(0)], [x - 1, y - 1, x + 1, y + 1])
            r["geometry"]["location"], r["geometry"]["location_type"] = road["point"], "GEOMETRIC_CENTER"
            del r["geometry"]["bounds"]
            out["results"].append(r)
        # premises, the smallest first
        for pr in sorted(self.premise_index.at(x, y), key=lambda pr: pr["area"]):
            c = {"long_name": pr["name"], "short_name": pr["name"], "types": TYPES["premise"]}
            if pr["approximate"]:
                c["approximate"] = True
            if pr["ours"]:
                c["community"] = True
            out["results"].append(make(TYPES["premise"], [c, *route, *below(0)], pr["box"]))
        if water:
            c = {"long_name": water["name"], "short_name": water["name"], "types": TYPES["natural_feature"]}
            if water["name"] in self.ours:
                c["community"] = True
            out["results"].append(make(TYPES["natural_feature"], [c, *(below(0) if in_leonida else [])],
                                       self.bounds["water|" + water["name"]]))
        elif not in_leonida:                   # open water outside Leonida
            name = p["natural_feature"] or "International waters"
            comps = [{"long_name": name, "short_name": name, "types": TYPES["natural_feature"]}]
            if p["country"]:
                comps.append(self.component("country", p["country"]))
            out["results"].append(make(TYPES["natural_feature"], comps, piece["box"]))
        for i, (f, v) in enumerate(chain):
            if f not in ("colloquial_area", "postal_code", "natural_feature"):
                out["results"].append(make(TYPES[f], below(i), self.bounds[self.key(f, v, p)]))
        if land_feature:
            c = {"long_name": land_feature, "short_name": land_feature, "types": TYPES["natural_feature"]}
            if land_feature in self.ours:
                c["community"] = True
            i = next(i for i, (f, _) in enumerate(chain) if f == "administrative_area_level_2")
            out["results"].append(make(TYPES["natural_feature"], [c, *below(i)],
                                       self.bounds[self.key("natural_feature", land_feature, p)]))
        for f in ("postal_code", "colloquial_area"):
            i = next((i for i, (g, _) in enumerate(chain) if g == f), -1)
            if i < 0:
                continue
            if f == "postal_code":
                rest = [chain[i], *[(g, v) for g, v in chain if g in ("locality", "administrative_area_level_3")],
                        *[(g, v) for g, v in chain[i + 1:] if g not in ("colloquial_area", "natural_feature")]]
            else:
                rest = chain[i:]
            out["results"].append(make(TYPES[f], [self.component(g, v) for g, v in rest],
                                       self.bounds[self.key(f, chain[i][1], p)]))

        def rank(r):
            t = r["types"][0]
            if t == "natural_feature":
                return 1 if water and r["address_components"][0]["long_name"] == water["name"] else 6
            return RANK[t]
        out["results"].sort(key=rank)
        # no landmark here: the most specific result starts with the plus code
        top = out["results"][0] if out["results"] else None
        if plus and top and top["types"][0] != "point_of_interest":
            top["address_components"].insert(0, {"long_name": plus, "short_name": plus, "types": TYPES["plus_code"]})
            top["formatted_address"] = self.format(top["address_components"])
        return out

    def get_address(self, x, y):
        """The formatted address of a point (its most specific result), or None."""
        results = self.reverse_geocode(x, y)["results"]
        return results[0]["formatted_address"] if results else None

    # -------------------------------------------------------------------------- static maps

    def static_map(self, center, zoom, size=(640, 640), maptype="roadmap", markers=()):
        """A map image (Pillow) of size (w, h) around center (x, y) at zoom 0-6 (32 m per pixel at
        0, halving each level), maptype "roadmap" or "satellite". markers: [{"points": [(x, y), ...],
        "icon": category, "color": "#rrggbb"}, or {"place": id}]."""
        return static_map(self, center, zoom, size, maptype, markers)

    # -------------------------------------------------------------------------- routes

    def compute_routes(self, request):
        """Routes (Google's Routes API, computeRoutes). request: {origin: [x, y], destination,
        intermediates, travelMode (DRIVE, WALK, TRANSIT, MULTIMODAL), transitPreferences: {allowedTravelModes: [BUS,
        RAIL, SUBWAY, TRAIN, FERRY]}, routeModifiers: {avoidFerries, allowBoat, allowBicycle, allowHelicopter, allowPlane}, departureTime (ms or ISO 8601;
        default now), timeType (real, game)}. Returns {routes: [{legs: [{steps, ...}], distanceMeters,
        duration, polyline, viewport, startTime, endTime, timeType}], status}. Needs routing."""
        if not self.router:
            raise RuntimeError("gtageolib: load with routing=True to compute routes")
        R = self.router
        mode = request.get("travelMode", "DRIVE").upper()
        allowed_values = (request.get("transitPreferences") or {}).get("allowedTravelModes")
        allowed = set(["BUS", "RAIL", "SUBWAY", "TRAIN", "FERRY"] if allowed_values is None else allowed_values)
        modifiers = request.get("routeModifiers") or {}
        avoid_ferries = modifiers.get("avoidFerries")
        multimodal = mode == "MULTIMODAL"
        transit = mode == "TRANSIT" or multimodal
        modes = {"car": mode == "DRIVE" or multimodal, "compareWalking": multimodal,
                 "ferry": not avoid_ferries and (not transit or "FERRY" in allowed)}
        if modifiers.get("allowBoat") is True:
            modes["boat"] = R.shipping_grid()
        modes["bicycle"] = modifiers.get("allowBicycle") is True
        modes["helicopter"] = modifiers.get("allowHelicopter") is True
        modes["plane"] = modifiers.get("allowPlane") is True
        if transit:
            modes["bus"] = "BUS" in allowed
            modes["train"] = "RAIL" in allowed or "TRAIN" in allowed
            modes["metro"] = "RAIL" in allowed or "SUBWAY" in allowed
        game_request = request.get("gameClock")
        game_date = None
        if game_request is not None:
            if not isinstance(game_request, dict):
                raise ValueError("gtageolib: gameClock must be an object")
            game_date = next((day for day in (self.game_clock or {}).get("days", ())
                              if day["id"] == game_request.get("date")), None)
            game_start = game_request.get("minute")
            if game_date is None or not isinstance(game_start, (int, float)) or not math.isfinite(game_start) or game_start < 0:
                raise ValueError("gtageolib: gameClock needs a supported date and a nonnegative minute")
            game_minute = game_start
        game = request.get("timeType") == "game"
        k = GAME_MS_PER_REAL_SECOND / 1000 if game else 1   # seconds shown per real second
        t0 = parse_time(request.get("departureTime"))

        def clock(seconds):
            return iso(t0 + seconds * 1000 * k)

        stops = [request["origin"], *request.get("intermediates", []), request["destination"]]
        elapsed, legs = 0.0, []
        vehicle_start = None
        if R.vehicles and (modes.get("bus") or modes.get("train") or modes.get("metro")):
            local = datetime.fromtimestamp(t0 / 1000, ZONE)
            modes["vehicleDate"] = game_date["id"] if game_date else "02-07"
            minute = game_start if game_date else local.hour * 60 + local.minute + local.second / 60
            vehicle_start = R.vehicle_clock(modes["vehicleDate"], minute)
        for a, b in zip(stops, stops[1:]):
            same_point = a[0] == b[0] and a[1] == b[1]
            offset = (game_minute - game_start) * 60000 if game_date else elapsed * GAME_MS_PER_REAL_SECOND
            if vehicle_start is not None:
                modes["vehicleElapsed"] = vehicle_start + elapsed
            raw = [] if same_point else R.leg(a, b, modes, t0 + offset)
            if not same_point and not raw:
                return {"routes": [], "status": "ZERO_RESULTS"}
            steps, start = [], elapsed
            for s in raw:
                elapsed += s.get("wait") or 0          # waiting at the stop: a gap between steps
                step = {"distanceMeters": js_round(s["meters"]), "staticDuration": duration(s["seconds"] * k),
                        "polyline": {"points": [xy(p) for p in s["points"]]}, "startLocation": xy(s["points"][0]),
                        "endLocation": xy(s["points"][-1]), "travelMode": TRAVEL_MODE.get(s["mode"], s["mode"].upper()),
                        "startTime": clock(elapsed), "endTime": clock(elapsed + s["seconds"])}
                if game_date:
                    wait_start = game_minute
                    if s.get("wait"):
                        game_minute = advance_game_clock(game_date, game_minute, s["wait"], s["points"][0][1])
                    start_minute = game_minute
                    game_minute = game_clock_along(game_date, game_minute, s["seconds"], s["points"])
                    step["gameClock"] = {"waitStartMinute": wait_start, "startMinute": start_minute, "endMinute": game_minute}
                if s.get("flight"):
                    step["aviationDetails"] = s["flight"]
                if s.get("name") and not s.get("line"):
                    step["waterBodyName" if s["mode"] == "boat" else "streetName"] = s["name"]
                if s.get("line"):
                    ferry = s["mode"] == "ferry"
                    origin = s["line"]["terminals"][0]["name"] if ferry else s["from_call"].get("station") or s["from_call"].get("name") or ""
                    target = s["line"]["terminals"][1]["name"] if ferry else s["to_call"].get("station") or s["to_call"].get("name") or ""
                    step["transitDetails"] = {
                        "stopDetails": {"departureStop": {"name": origin, "location": xy(s["start"])},
                                        "arrivalStop": {"name": target, "location": xy(s["end"])},
                                        "departureTime": clock(elapsed), "arrivalTime": clock(elapsed + s["seconds"])},
                        "headsign": target, "stopCount": s["stops"],
                        "transitLine": {"name": s["name"], "vehicle": {"type": VEHICLE[s["mode"]]}},
                    }
                    if "calls" in s:                   # the stops in between (Google lists none)
                        step["transitDetails"]["intermediateStops"] = s["calls"][:-1]
                elapsed += s["seconds"]
                steps.append(step)
            points = [p for j, s in enumerate(steps) for p in (s["polyline"]["points"][1:] if j else s["polyline"]["points"])]
            if not points:
                points = [xy(a)]
            legs.append({"steps": steps, "distanceMeters": sum(s["distanceMeters"] for s in steps),
                         "duration": duration((elapsed - start) * k), "startLocation": xy(a), "endLocation": xy(b),
                         "startTime": clock(start), "endTime": clock(elapsed), "polyline": {"points": points}})
        everything = [p for leg in legs for p in leg["polyline"]["points"]]
        xs, ys = [p[0] for p in everything], [p[1] for p in everything]
        return {"routes": [{
            "legs": legs, "distanceMeters": sum(leg["distanceMeters"] for leg in legs), "duration": duration(elapsed * k),
            "polyline": {"points": everything}, "viewport": {"low": [min(xs), min(ys)], "high": [max(xs), max(ys)]},
            "startTime": clock(0), "endTime": clock(elapsed), "timeType": "game" if game else "real",
            **({"gameClock": {"date": game_date["id"], "startMinute": game_start, "endMinute": game_minute}}
               if game_date else {})}], "status": "OK"}


# ------------------------------------------------------------------------------ static maps

STATIC_CELL = 512                               # meters per tile (images/staticmaps/<maptype>/<cell>)
STATIC_ZOOM = range(0, 7)                       # 0: 32 m per pixel (the whole map) ... 5: 1 m, 6: 0.5 m
STATIC_FILES = {"roadmap": "jpg", "satellite": "jpg"}
STATIC_BACKGROUND = {"roadmap": (47, 144, 176), "satellite": (17, 49, 74)}
ICON_BOX = 28                                   # marker icon: box size in pixels


def cell_name(i, j):
    """Grid cell (column i, row j, 512 m each, from the origin) -> "n01e01" (n / s, e / w from 01)."""
    return (f"n{j + 1:02d}" if j >= 0 else f"s{-j:02d}") + (f"e{i + 1:02d}" if i >= 0 else f"w{-i:02d}")


def static_map(geo, center, zoom, size=(640, 640), maptype="roadmap", markers=()):
    """Google's Static Maps: the map around center (x, y) at a zoom level (meters per pixel: 2 ** (5 - zoom)),
    as a PIL image of size (w, h). markers: [{"points": [(x, y), ...], "icon": category | None,
    "color": "#rrggbb"}, {"place": "L172"}, ...]: a category icon in its box, a place's own icon at its
    location, or a dot. Tiles: images/staticmaps/<maptype>/<cell>.jpg, 1024 px per 512 m."""
    from PIL import Image, ImageDraw   # Pillow: only needed here

    if zoom not in STATIC_ZOOM:
        raise ValueError(f"zoom must be 0..{STATIC_ZOOM[-1]}")
    if maptype not in STATIC_FILES:
        raise ValueError(f"maptype must be one of {', '.join(STATIC_FILES)}")
    w, h = size
    scale = 2 ** (zoom - 5)                    # pixels per meter
    west, north = center[0] - w / 2 / scale, center[1] + h / 2 / scale
    east, south = center[0] + w / 2 / scale, center[1] - h / 2 / scale
    image = Image.new("RGB", (w, h), STATIC_BACKGROUND[maptype])
    px = lambda x: round((x - west) * scale)
    py = lambda y: round((north - y) * scale)
    for i in range(math.floor(west / STATIC_CELL), math.floor(east / STATIC_CELL) + 1):
        for j in range(math.floor(south / STATIC_CELL), math.floor(north / STATIC_CELL) + 1):
            left, right = px(i * STATIC_CELL), px((i + 1) * STATIC_CELL)
            top, bottom = py((j + 1) * STATIC_CELL), py(j * STATIC_CELL)
            tile = static_tile(geo.images, maptype, cell_name(i, j), right - left, bottom - top)
            if tile is not None:
                with tile:
                    image.paste(tile, (left, top))
    draw = ImageDraw.Draw(image)
    for marker in markers:
        if marker.get("place"):
            p = geo.point_by_id.get(marker["place"])
            if not p:
                raise ValueError(f"unknown place: {marker['place']}")
            draw_icon(image, draw, geo.images, p["icon"], Geo.icon_color(p), px(p["point"][0]), py(p["point"][1]))
            continue
        for x, y in marker.get("points", []):
            if marker.get("icon"):
                draw_icon(image, draw, geo.images, marker["icon"], marker.get("color") or "#C0C0FF", px(x), py(y))
            else:
                r = 6
                draw.ellipse((px(x) - r, py(y) - r, px(x) + r, py(y) + r), fill=marker.get("color") or "#FF0000",
                             outline="#FFFFFF", width=2)
    return image


def static_tile(images, maptype, name, w, h):
    """Read one tile from disk and decode only as much detail as the request uses."""
    from PIL import Image

    path = os.path.join(images, "staticmaps", maptype, f"{name}.{STATIC_FILES[maptype]}")
    if not os.path.exists(path):
        return None
    with Image.open(path) as source:
        if source.format == "JPEG":
            source.draft("RGB", (w, h))
        tile = source.convert("RGB")
    if tile.size == (w, h):
        return tile
    with tile:
        return tile.resize((w, h), Image.LANCZOS)


def draw_icon(image, draw, images, icon, color, x, y):
    """A place icon as on Leonida: black symbol in a box of its color (blue enterable, red not)."""
    from PIL import Image
    half = ICON_BOX // 2
    draw.rounded_rectangle((x - half, y - half, x + half, y + half), radius=4, fill=color, outline="#000000", width=1)
    path = os.path.join(images, "places", f"{icon}.png")
    if not os.path.exists(path):
        raise ValueError(f"unknown icon: {icon}")
    with Image.open(path) as source:
        symbol = source.convert("RGBA").resize((ICON_BOX - 6, ICON_BOX - 6), Image.LANCZOS)
    black = Image.new("RGBA", symbol.size, (0, 0, 0, 255))
    image.paste(black, (x - symbol.width // 2, y - symbol.height // 2), symbol.getchannel("A"))


# ------------------------------------------------------------------------------ routing

KMH_PER_MPH = 1.609344
SPEED = {"default": 25 * KMH_PER_MPH, "walk": 5 * KMH_PER_MPH, "swim": 2.5 * KMH_PER_MPH,
         "boat": 25 * KMH_PER_MPH, "boat_lane": 50 * KMH_PER_MPH,
         "bicycle": 10 * KMH_PER_MPH, "bike_lane": 20 * KMH_PER_MPH}
GAME_MS_PER_REAL_SECOND = 1000 * 60 / 5         # the game clock runs 12 times faster
ROUTE_SKIP = {"train_track", "bike_lane"}
NEIGHBORS = [(-1, -1, math.sqrt(2)), (0, -1, 1), (1, -1, math.sqrt(2)), (-1, 0, 1), (1, 0, 1),
             (-1, 1, math.sqrt(2)), (0, 1, 1), (1, 1, math.sqrt(2))]
WATER, LAND, BUILDING = 0, 1, 2
TRAVEL_MODE = {"drive": "DRIVE", "walk": "WALK", "swim": "SWIM", "bus": "TRANSIT", "train": "TRANSIT",
               "metro": "TRANSIT", "ferry": "TRANSIT"}
VEHICLE = {"bus": "BUS", "train": "RAIL", "metro": "SUBWAY", "ferry": "FERRY"}


def advance_game_clock(day, minute, seconds, y):
    """Advance the clock without changing the fixed seasonal date at midnight."""
    rates = day["north"] if "north" in day and y >= day["boundaryY"] else day["south"]
    ms = seconds * 1000
    while ms > 0:
        whole = math.floor(minute)
        rate = rates[whole % 1440]
        remaining = rate * (whole + 1 - minute)
        if ms < remaining:
            return minute + ms / rate
        ms -= remaining
        minute = whole + 1
    return minute


def game_clock_along(day, minute, seconds, points):
    lengths = [dist(a, b) for a, b in zip(points, points[1:])]
    total = sum(lengths)
    if not total:
        return advance_game_clock(day, minute, seconds, points[0][1])
    for start, end, length in zip(points, points[1:], lengths):
        a, b = start[1], end[1]
        elapsed = seconds * length / total
        if "north" in day and min(a, b) < day["boundaryY"] < max(a, b):
            crossing = (day["boundaryY"] - a) / (b - a)
            minute = advance_game_clock(day, minute, elapsed * crossing, a)
            minute = advance_game_clock(day, minute, elapsed * (1 - crossing), b)
        else:
            minute = advance_game_clock(day, minute, elapsed, (a + b) / 2)
    return minute


def dist(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1])


def seconds_for(meters, kmh):
    return meters * 3.6 / kmh


def duration(seconds):
    value = js_round(seconds, 1)
    return f"{int(value)}s" if value == int(value) else f"{value}s"


def xy(p):
    return [js_round(p[0], 2), js_round(p[1], 2)]


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_time(value):
    if value is None:
        return time.time() * 1000
    if isinstance(value, (int, float)):
        return float(value)
    return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp() * 1000


ZONE = ZoneInfo("America/New_York")             # Leonida's clock: Florida (Miami), US Eastern time


def zone_ms(day, minutes):
    """A date and minutes after its midnight, on the wall clock in ZONE -> epoch ms."""
    wall = datetime(day.year, day.month, day.day) + timedelta(minutes=minutes)
    return wall.replace(tzinfo=ZONE).timestamp() * 1000


def is_maneuver(a, b, c):
    if dist(a, b) < 2 or dist(b, c) < 2:
        return False
    east, north = b[0] - a[0], b[1] - a[1]
    next_east, next_north = c[0] - b[0], c[1] - b[1]
    dot = east * next_east + north * next_north
    cross = east * next_north - north * next_east
    return abs(math.atan2(cross, dot)) >= math.pi / 4


def add_step(steps, mode, name, meters, seconds, start, end, points=None, maneuver=False):
    """Append a step, merging it into the previous one if mode and name are the same."""
    if meters < 0.01:
        return
    if mode == "boat_lane":
        mode = "boat"
    prior = steps[-1] if steps else None
    if not maneuver and prior and not prior.get("separate") and not prior.get("line") and prior["mode"] == mode and prior["name"] == name:
        prior["meters"] += meters
        prior["seconds"] += seconds
        prior["end"] = end
        prior["points"] += points[1:] if points else [end]
        return
    steps.append({"mode": mode, "name": name, "meters": meters, "seconds": seconds, "start": start, "end": end,
                  "points": list(points) if points else [start, end], "maneuver": maneuver})


def boat_transfer_seconds(start, end, boat):
    """Allow time to launch or land so a route avoids repeated switches at narrow shorelines."""
    return 20 if boat is not None and (start == "walk") != (end == "walk") else 0


def route_seconds(steps):
    return sum(s["seconds"] + (s.get("wait") or 0) for s in steps)


class NoSurfaceRoute(RuntimeError):
    pass


class Router:
    """A port of Leonida's route-worker.js: Dijkstra on the road graph (driving, walking), public transport
    with waits from the service hours, paths across open ground on the 10 m grid (walking, swimming;
    buildings blocked except the one the start or the end point is in). Costs are real seconds; the clock
    (departure, schedules) is game time in ms."""

    def __init__(self, geo, routes, schedules, terrain, grid, aviation=None, vehicles=None):
        self.vehicles = vehicles
        self.vehicle_clocks = {}
        self.aviation = aviation
        self.geo = geo
        self.grid = {"cells": terrain, "w": grid["size"][0], "h": grid["size"][1], "x0": grid["origin"][0],
                     "y0": grid["origin"][1], "size": grid["spacing"]}
        R = routes["roads"]
        self.nodes = [[n[0], n[1], n[2]] for n in R["nodes"]]
        self.names = routes["names"]
        flags = routes["node_flags"]
        water_bit = 1 << flags.index("PNF_WaterNode") if "PNF_WaterNode" in flags else 0
        self.water_links, self.shipping_cells = [], None
        self.boat_graph = None
        ramp_bits = 0
        for flag in ("PNF_HighwayExitRoad", "PNF_HighwaySlipRoad"):
            if flag in routes["node_flags"]:
                ramp_bits |= 1 << routes["node_flags"].index(flag)
        ramp = [(n[3] & ramp_bits) != 0 for n in R["nodes"]]
        # edges: a, b, class, oneway (0 both, 1 a->b, 2 b->a), km/h, name index, ramp
        # oneway is for routing: 0 also on one-way roads that the game's GPS may use both ways
        gps_both_ways = set(R.get("gps_both_ways", ()))
        self.pavement = routes.get("pavement")
        bike_bit = 1 << flags.index("PNF_HasBikeLane") if "PNF_HasBikeLane" in flags else 0
        blocked_bits = sum(1 << flags.index(flag) for flag in (
            "PNF_IsInInterior", "PNF_Elevated", "PNF_DrawBridge", "PNF_Bridge", "PNF_LowBridge", "PNF_InTunnel"
        ) if flag in flags)
        bike_edges = []
        self.terrain_access_blocked = [bool(n[3] & blocked_bits) for n in R["nodes"]]
        self.bikeways = {"nodes": self.nodes[:], "edges": bike_edges, "blocked": self.terrain_access_blocked}
        self.edges = []
        for way, (ids, cls, name, mph, forward, backward, *_) in enumerate(R["ways"]):
            c = routes["classes"][cls]
            if c == "train_track":
                continue
            signed = 1 if forward > 0 and backward == 0 else 2 if backward > 0 and forward == 0 else 0
            oneway = 0 if way in gps_both_ways else signed
            kmh = mph * KMH_PER_MPH if mph > 0 else SPEED["default"]
            for a, b in zip(ids, ids[1:]):
                shared = R["nodes"][a][3] & R["nodes"][b][3]
                if (c == "bike_lane" or shared & bike_bit) and not shared & water_bit:
                    speed = min(SPEED["bike_lane"], mph * KMH_PER_MPH) if mph > 0 else SPEED["bike_lane"]
                    bike_edges.append((a, b, speed, self.names[name], 0 if c == "bike_lane" else signed))
                if c in ROUTE_SKIP:
                    continue
                if shared & water_bit:
                    self.water_links.append((a, b, oneway, name))
                else:
                    self.edges.append((a, b, c, oneway, kmh, name, ramp[a] and ramp[b]))
        self.buckets = {}
        for i, p in enumerate(self.nodes):
            self.buckets.setdefault((math.floor(p[0] / 10), math.floor(p[1] / 10)), []).append(i)
        self.schedules = schedules
        self.prepare_ferries()
        flags = routes["node_flags"]
        no_gps_bit = 1 << flags.index("PNF_NoGps") if "PNF_NoGps" in flags else 0
        no_gps = [bool(n[3] & no_gps_bit) for n in R["nodes"]]
        self.drive = self.build_drive(no_gps)
        self.drive_goals = self.build_goals(self.drive)
        self.mainland_goals = None
        self.walk = self.walk_goals = None         # built on the first walking / transit request

    def node_at(self, point, max_meters=1):
        best, best2 = -1, max_meters ** 2
        gx, gy = math.floor(point[0] / 10), math.floor(point[1] / 10)
        for i in range(gx - 1, gx + 2):
            for j in range(gy - 1, gy + 2):
                for n in self.buckets.get((i, j), []):
                    d = (self.nodes[n][0] - point[0]) ** 2 + (self.nodes[n][1] - point[1]) ** 2
                    if d < best2:
                        best2, best = d, n
        return best

    # ------------------------------------------------------------------------ speeds

    def elevation(self, p):
        if len(p) > 2 and p[2] is not None:
            return p[2]
        return max(0, self.geo.elevation_at(p[0], p[1]) or 0)

    def walk_seconds(self, a, b, horizontal=None, base_speed=SPEED["walk"]):
        """Slope-dependent walking: uphill slower, downhill a little slower (as Leonida)."""
        horizontal = dist(a, b) if horizontal is None else horizontal
        if horizontal < 0.01:
            return 0.0
        dz = self.elevation(b) - self.elevation(a)
        angle = math.atan2(abs(dz), horizontal)
        penalty = 1 if dz > 0 else 0.5 if dz < 0 else 0
        speed = base_speed * max(0, 1 - penalty * angle / (math.pi / 2))
        return math.inf if speed < 0.001 else seconds_for(math.hypot(horizontal, dz), speed)

    def mode_seconds(self, mode, a, b, meters=None):
        if mode in ("walk", "bicycle"):
            return self.walk_seconds(a, b, meters, SPEED[mode])
        return seconds_for(dist(a, b) if meters is None else meters, SPEED[mode])

    # ------------------------------------------------------------------------ graphs

    def prepare_ferries(self):
        self.ferries = []
        for f in self.schedules.get("ferries", []):
            terminals = []
            for t in f["terminals"]:
                road = self.node_at(t["road"], 2)
                if road < 0:
                    raise RuntimeError(f"gtageolib: no road node at the ferry access of {t['name']}")
                self.nodes.append(list(t["dock"][:3]))
                terminals.append({"name": t["name"], "road": road, "dock": len(self.nodes) - 1})
            meters = sum(dist(a, b) for a, b in zip(f["points"], f["points"][1:]))
            self.ferries.append({**f, "terminals": terminals, "meters": meters})

    def add_ferry_links(self, links, access_speed):
        for f in self.ferries:
            for t in f["terminals"]:
                m = dist(self.nodes[t["road"]], self.nodes[t["dock"]])
                s = seconds_for(m, access_speed)
                links[t["road"]].append((t["dock"], -1, s, {"kind": "ferry-access", "meters": m}))
                links[t["dock"]].append((t["road"], -1, s, {"kind": "ferry-access", "meters": m}))
            a, b = (t["dock"] for t in f["terminals"])
            crossings = f.get("crossings")
            if crossings is None:
                seconds = seconds_for(f["meters"], f["speed_kmh"])
                crossings = [{"points": f["points"], "seconds": seconds},
                             {"points": f["points"][::-1], "seconds": seconds}]
            for i, (start, end) in enumerate(((a, b), (b, a))):
                points, seconds = crossings[i]["points"], crossings[i]["seconds"]
                meters = sum(dist(p, q) for p, q in zip(points, points[1:]))
                ferry = {**f, "terminals": f["terminals"][::-1]} if i else f
                links[start].append((end, -1, seconds, {"kind": "ferry", "ferry": ferry,
                                                       "meters": meters, "points": points}))

    def build_drive(self, no_gps):
        links = [[] for _ in self.nodes]
        for i, (a, b, _, oneway, kmh, *_) in enumerate(self.edges):
            if no_gps[a] or no_gps[b]:
                continue
            s = seconds_for(dist(self.nodes[a], self.nodes[b]), kmh)
            if oneway != 2:
                links[a].append((b, i, s, None))
            if oneway != 1:
                links[b].append((a, i, s, None))
        self.add_ferry_links(links, SPEED["default"])
        return links

    def build_walk(self):
        links = [[] for _ in self.nodes]
        for i, (a, b, cls, _, _, _, is_ramp) in enumerate(self.edges):
            if cls == "highway" or is_ramp:            # no walking on highways and their ramps
                continue
            pa, pb = self.nodes[a], self.nodes[b]
            m = dist(pa, pb)
            links[a].append((b, i, self.walk_seconds(pa, pb, m), None))
            links[b].append((a, i, self.walk_seconds(pb, pa, m), None))
        self.add_ferry_links(links, SPEED["walk"])
        self.add_transit(links)
        return links

    def add_transit(self, links):
        for line_index, line in enumerate(self.schedules["lines"]):
            run = {**line, "mode": "metro" if line["metro"] else line["mode"]}
            factor = (0.75 if run["overland"] else 0.5) if "service" not in run and run["mode"] == "bus" else 1
            stop = [self.node_at(c["stop"]) for c in run["calls"]]
            platform = [self.node_at(c["platform"]) if c["platform"] else stop[i] for i, c in enumerate(run["calls"])]
            if -1 in stop or -1 in platform:
                raise RuntimeError(f"gtageolib: a stop of {run['name']} is off the road graph")
            first = len(links)
            n = len(run["calls"])
            dwell = run.get("dwell_seconds", 0)
            departure_offset = n if dwell else 0
            model = self.vehicles["lines"].get(str(line_index)) if self.vehicles else None
            if model and (model["name"] != run["name"] or len(model["departureOffsets"]) != n
                          or dist(model["firstStop"], run["calls"][0]["platform"] or run["calls"][0]["stop"]) > 0.01):
                raise RuntimeError(f"gtageolib: transit vehicle data does not match the stops of {run['name']}")
            if not model:
                for _ in range(n + departure_offset):
                    links.append([])
                    self.nodes.append(None)            # legacy on-board node without a place
            for i, call in enumerate(run["calls"]):
                arrival, nxt = first + i, (i + 1) % n
                departure = arrival + departure_offset
                if model:
                    board = {"model": model, "stop": i}
                    for offset in range(1, n):
                        target = (i + offset) % n
                        ride = (model["departureOffsets"][target] - model["departureOffsets"][i] - dwell
                                + (model["lapSeconds"] if target < i else 0))
                        links[platform[i]].append((platform[target], -1, ride,
                            {"kind": "scheduledRide", "run": run, "board": board, "platform": platform, "arrival": target}))
                else:
                    links[platform[i]].append((departure, -1, 0, {"run": run, "kind": "board"}))
                    links[arrival].append((platform[i], -1, 0, {"run": run, "kind": "alight"}))
                    if dwell:
                        links[arrival].append((departure, -1, dwell, {"run": run, "kind": "dwell"}))
                    links[departure].append((first + nxt, -1, call["ride"]["seconds"] / factor,
                                            {"run": run, "kind": "ride", "call": call, "next": run["calls"][nxt],
                                             "from": platform[i], "to": platform[nxt]}))
                if call["platform"] and stop[i] != platform[i]:
                    za, zb = call.get("access_z") or (None, None)
                    a = [*self.nodes[stop[i]][:2], za]
                    b = [*self.nodes[platform[i]][:2], zb]
                    access = {"run": run, "kind": "access", "meters": call.get("access_m")}
                    links[stop[i]].append((platform[i], -1, self.walk_seconds(a, b), access))
                    links[platform[i]].append((stop[i], -1, self.walk_seconds(b, a), access))

    def vehicle_clock(self, date, minute):
        """Real seconds since the selected day's reproducible 10 AM initialization."""
        if not self.vehicles:
            return None
        clock = self.vehicle_clocks.get(date)
        if clock is None:
            profile = next(day for day in self.geo.game_clock["days"] if day["id"] == date)
            rates = profile["north"] if "north" in profile and profile["boundaryY"] <= 0 else profile["south"]
            anchor = self.vehicles["startMinute"]
            clock = [0]
            for i in range(len(rates)):
                clock.append(clock[-1] + rates[(anchor + i) % len(rates)])
            self.vehicle_clocks[date] = clock
        elapsed = minute - self.vehicles["startMinute"]
        if elapsed < 0:
            elapsed += 1440
        whole = math.floor(elapsed)
        day, index = divmod(whole, 1440)
        return (day * clock[1440] + clock[index] + (elapsed - whole) * (clock[index + 1] - clock[index])) / 1000

    def scheduled_departures(self, board, date, now):
        model, stop = board["model"], board["stop"]
        lap, at_stop = model["lapSeconds"], model["departureOffsets"][stop]
        candidates = []
        for appears, retires, phase in model["lives"][date]:
            if retires < now:
                continue
            first = max(now, appears)
            cycle = math.ceil((first + phase - at_stop - 1e-8) / lap)
            departure = at_stop + cycle * lap - phase
            if departure <= retires:
                candidates.append((departure, retires))
        return sorted(candidates)

    def scheduled_ride_step(self, arc, seconds):
        _, _, ride, tr = arc
        run, platform, origin, arrival = tr["run"], tr["platform"], tr["board"]["stop"], tr["arrival"]
        count = len(run["calls"])
        points, calls, meters = [self.nodes[platform[origin]][:2]], [], 0
        stop = origin
        while stop != arrival:
            nxt = (stop + 1) % count
            call = run["calls"][nxt]
            end = self.nodes[platform[nxt]][:2]
            points.extend([*run["calls"][stop]["ride"]["points"], end])
            calls.append({"name": call.get("station") or call.get("name") or "", "location": xy(end)})
            meters += run["calls"][stop]["ride"]["meters"]
            stop = nxt
        return {"mode": run["mode"], "name": run["name"], "line": run, "stops": len(calls),
                "meters": meters, "seconds": ride, "wait": max(0, seconds - ride), "start": points[0],
                "end": points[-1], "points": points, "from_call": run["calls"][origin],
                "to_call": run["calls"][arrival], "calls": calls}

    def boarding_wait(self, run, clock_ms):
        """Real seconds to wait for a line at a game time (ms): half a headway, from the service hours."""
        S = self.schedules["service"]
        metro = run["mode"] == "metro"
        airport = run["name"] == S["airport_line"]
        if metro:
            mult = S["multiplier"]["metro"]
        elif run["mode"] == "bus" and not run.get("overland"):
            mult = S["multiplier"]["city bus"]
        else:
            mult = S["multiplier"]["other"]
        today = datetime.fromtimestamp(clock_ms / 1000, ZONE).date()   # the service hours are Florida's time
        earliest = math.inf
        for k in range(2):
            day = today + timedelta(days=k)
            if "service" in run:
                for start, end, vehicles, headway, *_ in run["service"]:
                    if not vehicles or clock_ms >= zone_ms(day, end * 60):
                        continue
                    boarding = max(clock_ms, zone_ms(day, start * 60)) + headway / 2 * GAME_MS_PER_REAL_SECOND
                    earliest = min(earliest, boarding)
                continue
            weekend = day.weekday() >= 5
            periods = list(S["weekend"] if weekend else S["weekday"])
            if not metro:
                periods = list(S["night"]) + periods
            midnight = zone_ms(day, 24 * 60)
            for start, end, airport_minutes, other_minutes in periods:
                opens, closes = zone_ms(day, start * 60), zone_ms(day, end * 60)
                if clock_ms >= closes:
                    continue
                boarding = max(opens, clock_ms) + (airport_minutes if airport else other_minutes) * 30000 * mult
                if not metro or boarding < midnight:
                    earliest = min(earliest, boarding)
        return (earliest - clock_ms) / GAME_MS_PER_REAL_SECOND

    def shortest_path(self, start, end, links, modes, departure, access_seconds=0):
        cost = {start: 0.0}
        prev = {}
        queue = [(0.0, start)]
        while queue:
            c, node = heapq.heappop(queue)
            if c != cost.get(node):
                continue
            if node == end:
                break
            boards = None
            for arc in links[node]:
                nxt, _, s, tr = arc
                if tr and "run" in tr and not modes.get(tr["run"]["mode"]):
                    continue
                if tr and tr["kind"] in ("ferry", "ferry-access") and not modes.get("ferry"):
                    continue
                if c + s >= cost.get(nxt, math.inf):
                    continue
                wait = 0
                if tr and tr["kind"] == "board":
                    wait = self.boarding_wait(tr["run"], departure + c * GAME_MS_PER_REAL_SECOND)
                if tr and tr["kind"] == "scheduledRide":
                    if modes.get("vehicleElapsed") is None:
                        continue
                    now = modes["vehicleElapsed"] + access_seconds + c
                    if boards is None:
                        boards = {}
                    key = id(tr["board"])
                    if key not in boards:
                        boards[key] = self.scheduled_departures(tr["board"], modes["vehicleDate"], now)
                    vehicle = next(((leaves, retires) for leaves, retires in boards[key] if leaves + s <= retires + 1e-8), None)
                    if vehicle is None:
                        continue
                    wait = max(0, vehicle[0] - now)
                candidate = c + s + wait
                if candidate >= cost.get(nxt, math.inf):
                    continue
                cost[nxt] = candidate
                prev[nxt] = (node, arc)
                heapq.heappush(queue, (candidate, nxt))
        if end not in cost:
            return None
        nodes, arcs = [end], []
        current = end
        while current != start:
            node, arc = prev[current]
            arcs.append((arc, cost[current] - cost[node]))
            nodes.append(node)
            current = node
        return {"nodes": nodes[::-1], "arcs": arcs[::-1], "seconds": cost[end]}

    def build_goals(self, links, land_access=True):
        """The largest strongly connected component (Kosaraju), by grid cell: where paths across open
        ground may join the network."""
        n = min(len(self.nodes), len(links))
        reverse = [[] for _ in range(n)]
        for a in range(n):
            for b, *_ in links[a]:
                if b < n:
                    reverse[b].append(a)
        visited, order = bytearray(n), []
        for root in range(n):
            if visited[root] or (not links[root] and not reverse[root]):
                continue
            visited[root] = 1
            stack = [(root, 0)]
            while stack:
                node, i = stack[-1]
                if i < len(links[node]):
                    stack[-1] = (node, i + 1)
                    nxt = links[node][i][0]
                    if nxt < n and not visited[nxt]:
                        visited[nxt] = 1
                        stack.append((nxt, 0))
                else:
                    order.append(node)
                    stack.pop()
        assigned, largest = bytearray(n), []
        for root in reversed(order):
            if assigned[root]:
                continue
            assigned[root] = 1
            component, stack = [], [root]
            while stack:
                node = stack.pop()
                component.append(node)
                for nxt in reverse[node]:
                    if not assigned[nxt]:
                        assigned[nxt] = 1
                        stack.append(nxt)
            if len(component) > len(largest):
                largest = component
        docks = {t["dock"] for f in self.ferries for t in f["terminals"]}
        goals = {}
        for node in largest:
            if node in docks or self.nodes[node] is None:
                continue
            if land_access and node < len(self.terrain_access_blocked) and self.terrain_access_blocked[node]:
                continue
            goals.setdefault(self.cell_for(self.nodes[node]), []).append(node)
        return goals

    # ------------------------------------------------------------------------ the 10 m grid

    def cell_for(self, p):
        G = self.grid
        c = max(0, min(G["w"] - 1, math.floor((p[0] - G["x0"]) / G["size"])))
        r = max(0, min(G["h"] - 1, math.floor((G["y0"] - p[1]) / G["size"])))
        return r * G["w"] + c

    def center(self, cell):
        G = self.grid
        r, c = divmod(cell, G["w"])
        return [G["x0"] + (c + 0.5) * G["size"], G["y0"] - (r + 0.5) * G["size"]]

    def shipping_grid(self):
        if self.shipping_cells is None:
            G = self.grid
            self.shipping_cells = bytearray(len(G["cells"]))
            for a, b, _, _ in self.water_links:
                p, q = self.nodes[a], self.nodes[b]
                count = max(1, math.ceil(2 * dist(p, q) / G["size"]))
                for i in range(count + 1):
                    x, y = (p[k] + (q[k] - p[k]) * i / count for k in (0, 1))
                    if G["x0"] <= x < G["x0"] + G["w"] * G["size"] and G["y0"] - G["h"] * G["size"] < y <= G["y0"]:
                        cell = self.cell_for((x, y))
                        if G["cells"][cell] == WATER:
                            self.shipping_cells[cell] = 1
        return self.shipping_cells

    def boat_network(self):
        if self.boat_graph is None:
            links = [[] for _ in self.nodes]
            for a, b, oneway, name in self.water_links:
                seconds = seconds_for(dist(self.nodes[a], self.nodes[b]), SPEED["boat_lane"])
                if oneway != 2:
                    links[a].append((b, name, seconds, None))
                if oneway != 1:
                    links[b].append((a, name, seconds, None))
            goals = {cell: nodes for cell, nodes in self.build_goals(links, land_access=False).items()
                     if self.grid["cells"][cell] == WATER}
            self.boat_graph = links, goals
        return self.boat_graph

    def cell_mode(self, cell, boat):
        if self.grid["cells"][cell] != WATER:
            return "walk"
        if boat is None:
            return "swim"
        return "boat_lane" if boat[cell] else "boat"

    def neighbors(self, cell, open_buildings):
        G = self.grid
        r, c = divmod(cell, G["w"])
        for dx, dy, f in NEIGHBORS:
            nc, nr = c + dx, r + dy
            if 0 <= nc < G["w"] and 0 <= nr < G["h"]:
                nxt = nr * G["w"] + nc
                if G["cells"][nxt] != BUILDING or nxt in open_buildings:
                    yield nxt, f * G["size"], nc, nr

    def open_buildings(self, *cells):
        """The building cells connected to the start / end cell may be crossed (leaving or entering that
        building); all other building cells are blocked."""
        G, opened = self.grid, set()
        for start in cells:
            if G["cells"][start] != BUILDING or start in opened:
                continue
            opened.add(start)
            stack = [start]
            while stack:
                r, c = divmod(stack.pop(), G["w"])
                for dx, dy, _ in NEIGHBORS:
                    nc, nr = c + dx, r + dy
                    if 0 <= nc < G["w"] and 0 <= nr < G["h"]:
                        nxt = nr * G["w"] + nc
                        if G["cells"][nxt] == BUILDING and nxt not in opened:
                            opened.add(nxt)
                            stack.append(nxt)
        return opened

    def edge_seconds(self, a, b, meters, boat):
        pa, pb, ma, mb = self.center(a), self.center(b), self.cell_mode(a, boat), self.cell_mode(b, boat)
        if ma == mb:
            return self.mode_seconds(ma, pa, pb, meters)
        mid = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2]
        return (self.mode_seconds(ma, pa, mid, meters / 2) + self.mode_seconds(mb, mid, pb, meters / 2)
                + boat_transfer_seconds(ma, mb, boat))

    def cell_steps(self, steps, cells, start, end, boat):
        """Steps along grid cells, switching between land and water modes at cell borders."""
        prior, prior_cell = start, cells[0]
        for cell in cells:
            p = self.center(cell)
            m = dist(prior, p)
            ma, mb = self.cell_mode(prior_cell, boat), self.cell_mode(cell, boat)
            if ma == mb:
                add_step(steps, ma, "", m, self.mode_seconds(ma, prior, p, m), prior, p)
            else:
                mid = [(prior[0] + p[0]) / 2, (prior[1] + p[1]) / 2]
                add_step(steps, ma, "", m / 2, self.mode_seconds(ma, prior, mid, m / 2), prior, mid)
                seconds = self.mode_seconds(mb, mid, p, m / 2) + boat_transfer_seconds(ma, mb, boat)
                add_step(steps, mb, "", m / 2, seconds, mid, p)
            prior, prior_cell = p, cell
        mode = self.cell_mode(cells[-1], boat)
        m = dist(prior, end)
        add_step(steps, mode, "", m, self.mode_seconds(mode, prior, end, m), prior, end)

    def enclosing_building(self, closed, open_buildings):
        """Find a single building footprint that encloses the whole reachable land pocket."""
        G, walls = self.grid, set()
        for cell in closed:
            row, col = divmod(cell, G["w"])
            if G["cells"][cell] != LAND or row in (0, G["h"] - 1) or col in (0, G["w"] - 1):
                return None
            for dx, dy, _ in NEIGHBORS:
                nxt = cell + dy * G["w"] + dx
                if nxt in closed:
                    continue
                if G["cells"][nxt] != BUILDING or nxt in open_buildings:
                    return None
                walls.add(nxt)
        if not walls:
            return None
        footprint = self.open_buildings(next(iter(walls)))
        return footprint if walls <= footprint else None

    def connector(self, point, goals, open_buildings, boat, retry_enclosed=True, water_access=False, limit=math.inf):
        """From a point across open ground to the network node that is quickest to reach."""
        start = self.cell_for(point)               # in water it swims (Leonida jumped to the nearest land)
        cost, prev, closed = {start: 0.0}, {}, set()
        queue = [(0.0, start)]
        goal_cell, goal_node, goal_cost = -1, -1, limit
        while queue:
            c, cell = heapq.heappop(queue)
            if cell in closed or c != cost[cell]:
                continue
            if c >= goal_cost:
                break
            closed.add(cell)
            center, mode = self.center(cell), self.cell_mode(cell, boat)
            for node in goals.get(cell, ()):
                candidate = c + self.mode_seconds(mode, center, self.nodes[node])
                if candidate < goal_cost:
                    goal_cost, goal_cell, goal_node = candidate, cell, node
            on_water = water_access and self.grid["cells"][cell] == WATER
            for nxt, meters, _, _ in self.neighbors(cell, open_buildings):
                if nxt in closed or (on_water and self.grid["cells"][nxt] != WATER):
                    continue
                candidate = c + self.edge_seconds(cell, nxt, meters, boat)
                if candidate < cost.get(nxt, math.inf):
                    cost[nxt], prev[nxt] = candidate, cell
                    heapq.heappush(queue, (candidate, nxt))
        if goal_node < 0:
            if retry_enclosed and goals and self.grid["cells"][start] == LAND:
                footprint = self.enclosing_building(closed, open_buildings)
                if footprint:
                    return self.connector(point, goals, open_buildings | footprint, boat, False, water_access, limit)
            if boat is not None:
                return None
            raise NoSurfaceRoute("gtageolib: no road can be reached from this place")
        cells = [goal_cell]
        while cells[-1] != start:
            cells.append(prev[cells[-1]])
        cells.reverse()
        steps = []
        first = self.center(start)
        mode, m = self.cell_mode(start, boat), dist(point, first)
        add_step(steps, mode, "", m, self.mode_seconds(mode, point, first, m), point, first)
        self.cell_steps(steps, cells, first, self.nodes[goal_node], boat)
        return {"node": goal_node, "steps": steps, "open": open_buildings}

    def direct_path(self, a, b, open_buildings, boat, optional=False):
        """A* across open ground, for places closer to each other than to the network."""
        G = self.grid
        start, goal = self.cell_for(a), self.cell_for(b)
        gr, gc = divmod(goal, G["w"])
        per_meter = seconds_for(1, SPEED["boat_lane"] if boat is not None else SPEED["walk"])
        cost, prev, closed = {start: 0.0}, {}, set()
        queue = [(0.0, start)]
        while queue:
            _, cell = heapq.heappop(queue)
            if cell in closed:
                continue
            if cell == goal:
                break
            closed.add(cell)
            c = cost[cell]
            for nxt, meters, nc, nr in self.neighbors(cell, open_buildings):
                if nxt in closed:
                    continue
                candidate = c + self.edge_seconds(cell, nxt, meters, boat)
                if candidate < cost.get(nxt, math.inf):
                    cost[nxt], prev[nxt] = candidate, cell
                    heapq.heappush(queue, (candidate + math.hypot(nc - gc, nr - gr) * G["size"] * per_meter, nxt))
        if goal not in cost:
            if optional:
                return None
            raise NoSurfaceRoute("gtageolib: no path across open ground connects these places")
        cells = [goal]
        while cells[-1] != start:
            cells.append(prev[cells[-1]])
        cells.reverse()
        steps = []
        self.cell_steps(steps, cells, a, b, boat)
        return steps

    # ------------------------------------------------------------------------ legs

    def road_leg(self, a, b, road_mode, modes, departure, mainland=False):
        opened = self.open_buildings(self.cell_for(a), self.cell_for(b))
        if road_mode == "walk" and self.walk is None:
            self.walk = self.build_walk()
            self.walk_goals = self.build_goals(self.walk)
        links = self.drive if road_mode == "drive" else self.walk
        goals = self.drive_goals if road_mode == "drive" else self.walk_goals
        if mainland:
            if self.mainland_goals is None:
                self.mainland_goals = self.build_goals([[arc for arc in arcs if not arc[3]] for arcs in self.drive])
            goals = self.mainland_goals
        boat = modes.get("boat")
        start = self.connector(a, goals, opened, boat)
        if start is None:
            return None
        if dist(a, b) < sum(s["meters"] for s in start["steps"]):
            return self.direct_path(a, b, start["open"], boat, optional=boat is not None)
        end = self.connector(b, goals, opened, boat)
        if end is None:
            return None
        access_seconds = sum(s["seconds"] for s in start["steps"])
        path = self.shortest_path(start["node"], end["node"], links, modes,
                                  departure + access_seconds * GAME_MS_PER_REAL_SECOND, access_seconds)
        # Ferry links can join otherwise disconnected road networks. Try local roads first.
        if not path and road_mode == "drive" and not modes.get("ferry") and not mainland and self.ferries:
            return self.road_leg(a, b, road_mode, modes, departure, mainland=True)
        if not path:
            return None
        steps = [{**s, "points": list(s["points"])} for s in start["steps"]]
        ride, wait_before = None, 0.0
        for i, (arc, seconds) in enumerate(path["arcs"]):
            _, edge, s, tr = arc
            kind = tr["kind"] if tr else None
            if kind == "scheduledRide":
                steps.append(self.scheduled_ride_step(arc, seconds))
            elif kind == "ferry":
                steps.append({"mode": "ferry", "name": tr["ferry"]["name"], "line": tr["ferry"], "meters": tr["meters"],
                              "seconds": s, "wait": seconds - s, "points": tr["points"], "start": tr["points"][0],
                              "end": tr["points"][-1], "stops": 1})
            elif kind == "board":
                wait_before, ride = seconds, None
            elif kind == "alight":
                pass
            elif kind == "dwell":
                ride["seconds"] += seconds
            elif kind == "ride":
                points = [self.nodes[tr["from"]][:2], *tr["call"]["ride"]["points"], self.nodes[tr["to"]][:2]]
                if ride is None:
                    ride = {"mode": tr["run"]["mode"], "name": tr["run"]["name"], "line": tr["run"], "stops": 0,
                            "meters": 0.0, "seconds": 0.0, "wait": wait_before, "start": points[0], "points": [],
                            "from_call": tr["call"], "calls": []}
                    steps.append(ride)
                ride["stops"] += 1
                ride["meters"] += tr["call"]["ride"]["meters"]
                ride["seconds"] += seconds
                ride["end"], ride["to_call"] = points[-1], tr["next"]
                ride["calls"].append({"name": tr["next"].get("station") or tr["next"].get("name") or "",
                                      "location": xy(ride["end"])})
                ride["points"] += points[1:] if ride["points"] else points
            else:
                p, q = self.nodes[path["nodes"][i]], self.nodes[path["nodes"][i + 1]]
                if tr:                                 # access to a platform or a ferry dock
                    if (tr.get("meters") or 0) >= 0.01:
                        steps.append({"mode": road_mode if kind == "ferry-access" else "walk", "name": "",
                                      "meters": tr["meters"], "seconds": seconds, "start": p, "end": q,
                                      "points": [p, q], "separate": True})
                else:
                    e = self.edges[edge]
                    previous_edge = path["arcs"][i - 1][0][1] if i else -1
                    turn = (road_mode == "drive" and not e[5] and previous_edge >= 0
                            and not self.edges[previous_edge][5] and is_maneuver(self.nodes[path["nodes"][i - 1]], p, q))
                    add_step(steps, road_mode, self.names[e[5]] if e[5] else "", dist(p, q), seconds, p, q, maneuver=turn)
        for s in reversed(end["steps"]):
            add_step(steps, s["mode"], s["name"], s["meters"], s["seconds"], s["end"], s["start"], s["points"][::-1])
        return steps

    def boat_leg(self, a, b, boat, limit):
        links, goals = self.boat_network()
        if not goals:
            return None
        opened = self.open_buildings(self.cell_for(a), self.cell_for(b))
        start = self.connector(a, goals, opened, boat, water_access=True, limit=limit)
        if start is None:
            return None
        end = self.connector(b, goals, opened, boat, water_access=True, limit=limit - route_seconds(start["steps"]))
        if end is None:
            return None
        path = self.shortest_path(start["node"], end["node"], links, {}, 0)
        if path is None:
            return None
        steps = start["steps"]
        for i, (arc, _) in enumerate(path["arcs"]):
            p, q = self.nodes[path["nodes"][i]], self.nodes[path["nodes"][i + 1]]
            add_step(steps, "boat", self.names[arc[1]], dist(p, q), arc[2], p, q)
        for step in reversed(end["steps"]):
            add_step(steps, step["mode"], "", step["meters"], step["seconds"],
                     step["end"], step["start"], step["points"][::-1])
        return steps

    def network_leg(self, a, b, modes, departure):
        """Compare driving with walking and enabled transit on the network."""
        if not modes.get("car"):
            return self.road_leg(a, b, "walk", modes, departure)
        driving = self.road_leg(a, b, "drive", modes, departure)
        if modes.get("bus") or modes.get("train") or modes.get("metro"):
            walking = self.road_leg(a, b, "walk", modes, departure)
            if walking and any(s.get("stops") for s in walking) and (not driving or route_seconds(walking) < route_seconds(driving)):
                return walking
        return driving

    def active_network(self, bicycle):
        key = "bicycle_network" if bicycle else "pavement_network"
        cached = getattr(self, key, None)
        if cached is not None:
            return cached
        network = self.bikeways if bicycle else self.pavement
        nodes = network["nodes"]
        links = [[] for _ in nodes]
        cells, access = {}, {}

        def link(a, b, speed=0, name=""):
            p, q = nodes[a], nodes[b]
            meters = dist(p, q)
            seconds = seconds_for(meters, speed if bicycle else SPEED["walk"])
            links[a].append((b, seconds, name))

        if bicycle:
            for a, b, speed, name, oneway in network["edges"]:
                if oneway != 2:
                    link(a, b, speed, name)
                if oneway != 1:
                    link(b, a, speed, name)
        else:
            for ids in network["ways"]:
                for a, b in zip(ids, ids[1:]):
                    link(a, b)
                    link(b, a)

        blocked = network.get("blocked", ())
        for index, edges in enumerate(links):
            if not edges or (blocked and blocked[index]):
                continue
            point = nodes[index]
            cell = self.cell_for(point)
            if self.grid["cells"][cell] != LAND or abs(point[2] - self.elevation(self.center(cell))) > 5:
                continue
            cells.setdefault(cell, []).append(index)
            access[index] = cell
        result = (nodes, links, cells, access)
        setattr(self, key, result)
        return result

    def active_leg(self, a, b, bicycle, limit):
        """A* over separate terrain cells and active-travel vertices."""
        G = self.grid
        count = len(G["cells"])
        start, goal = self.cell_for(a), self.cell_for(b)
        if bicycle and (G["cells"][start] == WATER or G["cells"][goal] == WATER):
            return None
        mode = "bicycle" if bicycle else "walk"
        estimate_speed = SPEED["bike_lane"] if bicycle else SPEED["walk"]
        if seconds_for(dist(a, b), estimate_speed) >= limit:
            return None

        nodes, links, cells, access = self.active_network(bicycle)
        opened = self.open_buildings(start, goal)
        goal_point = self.center(goal)
        per_meter = seconds_for(1, estimate_speed)

        def position(index):
            return self.center(index) if index < count else nodes[index - count]

        def ground_mode(cell):
            return "swim" if G["cells"][cell] == WATER else mode

        first = self.mode_seconds(ground_mode(start), a, self.center(start))
        last = self.mode_seconds(ground_mode(goal), goal_point, b)
        cost, prev, names, closed = {start: first}, {}, {}, set()
        queue = [(first + dist(self.center(start), goal_point) * per_meter, start)]

        def relax(index, nxt, seconds, name=""):
            if nxt in closed:
                return
            candidate = cost[index] + seconds
            if candidate >= cost.get(nxt, math.inf):
                return
            score = candidate + dist(position(nxt), goal_point) * per_meter + last
            if score >= limit:
                return
            cost[nxt], prev[nxt] = candidate, index
            if name:
                names[nxt] = name
            else:
                names.pop(nxt, None)
            heapq.heappush(queue, (score, nxt))

        while queue:
            _, index = heapq.heappop(queue)
            if index in closed:
                continue
            if index == goal:
                break
            closed.add(index)
            if index >= count:
                node = index - count
                for nxt, seconds, name in links[node]:
                    relax(index, count + nxt, seconds, name)
                cell = access.get(node)
                if cell is not None:
                    relax(index, cell, self.mode_seconds(mode, nodes[node], self.center(cell)))
                continue

            point = self.center(index)
            for nxt, meters, _, _ in self.neighbors(index, opened):
                if nxt in closed or (bicycle and G["cells"][nxt] == WATER):
                    continue
                seconds = (self.mode_seconds(mode, point, self.center(nxt), meters) if bicycle
                           else self.edge_seconds(index, nxt, meters, None))
                relax(index, nxt, seconds)
            for node in cells.get(index, ()):
                relax(index, count + node, self.mode_seconds(mode, point, nodes[node]))

        if goal not in cost:
            return None
        chain, steps = [goal], []
        while chain[-1] != start:
            chain.append(prev[chain[-1]])
        chain.reverse()
        if len(chain) == 1:
            add_step(steps, ground_mode(start), "", dist(a, b), self.mode_seconds(ground_mode(start), a, b), a, b)
            return steps
        add_step(steps, ground_mode(start), "", dist(a, position(start)), first, a, position(start))
        for i, (source, target) in enumerate(zip(chain, chain[1:]), 1):
            p, q = position(source), position(target)
            grid_edge = source < count and target < count
            if not bicycle and grid_edge and ground_mode(source) != ground_mode(target):
                mid = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]
                half = dist(p, q) / 2
                add_step(steps, ground_mode(source), "", half, self.mode_seconds(ground_mode(source), p, mid), p, mid)
                add_step(steps, ground_mode(target), "", half, self.mode_seconds(ground_mode(target), mid, q), mid, q)
            else:
                turn = (i > 1 and chain[i - 2] >= count and source >= count and target >= count
                        and source not in names and target not in names and is_maneuver(position(chain[i - 2]), p, q))
                add_step(steps, ground_mode(source) if grid_edge else mode, names.get(target, ""),
                         dist(p, q), cost[target] - cost[source], p, q, maneuver=turn)
        add_step(steps, ground_mode(goal), "", dist(goal_point, b), last, goal_point, b)
        return self.bicycle_instructions(steps) if bicycle else steps

    def bicycle_instructions(self, steps):
        result = []
        gap_end, gap_name = 0, ""
        for i, step in enumerate(steps):
            if step["name"]:
                gap_name = ""
            elif i >= gap_end:
                gap_end = i + 1
                while gap_end < len(steps) and not steps[gap_end]["name"]:
                    gap_end += 1
                street = steps[i - 1]["name"] if i else ""
                gap_name = street if (street and gap_end < len(steps) and steps[gap_end]["name"] == street
                                      and all(self.follows_road(part["points"], street)
                                              for part in steps[i:gap_end])) else ""
            name = step["name"] or gap_name
            add_step(result, step["mode"], name, step["meters"], step["seconds"],
                     step["start"], step["end"], step["points"], not name and step["maneuver"])
        return result

    def follows_road(self, points, street):
        def near(x, y):
            road = self.geo.nearest_road(x, y, 35)
            return road is not None and road["short_name"] == street

        for a, b in zip(points, points[1:]):
            samples = math.ceil(dist(a, b) / 20)
            for i in range(samples):
                if not near(a[0] + (b[0] - a[0]) * i / samples, a[1] + (b[1] - a[1]) * i / samples):
                    return False
        return near(*points[-1][:2])

    def leg(self, a, b, modes, departure):
        active_walk = (not modes.get("car") or modes.get("compareWalking")) and self.pavement and self.pavement["nodes"]
        use_surface = (not active_walk or modes.get("car") or modes.get("bus") or modes.get("train") or modes.get("metro")
                       or modes.get("ferry") or modes.get("boat") is not None)
        best = self.try_surface_leg(a, b, modes, departure) if use_surface else None
        if active_walk and best and not any(step.get("line") or step["mode"] in ("boat", "drive") for step in best):
            best = None
        if self.aviation and (modes.get("helicopter") or modes.get("plane")):
            best = self.air_leg(a, b, modes, departure, best)
        if modes.get("bicycle"):
            best = self.active_leg(a, b, True, route_seconds(best) if best is not None else math.inf) or best
        if active_walk:
            best = self.active_leg(a, b, False, route_seconds(best) if best is not None else math.inf) or best
        return best

    def try_surface_leg(self, a, b, modes, departure):
        if dist(a, b) < 0.01:
            return []
        try:
            return self.surface_leg(a, b, modes, departure)
        except NoSurfaceRoute:
            return None

    def air_access(self, place, terminal, modes, departure, outbound):
        if dist(place, terminal["point"]) < 0.01:
            return []
        link = terminal["access"]
        access = [] if link["meters"] < 0.01 else [{
            "mode": "walk", "name": "", "meters": link["meters"],
            "seconds": link["secondsIn" if outbound else "secondsOut"],
            "points": link["points"][::-1] if outbound else link["points"],
        }]
        a, b = (place, link["anchor"]) if outbound else (link["anchor"], place)
        at = departure if outbound else departure + route_seconds(access) * GAME_MS_PER_REAL_SECOND
        surface = self.try_surface_leg(a, b, modes, at)
        if modes.get("bicycle") and dist(a, b) >= 0.01:
            surface = self.active_leg(a, b, True, route_seconds(surface) if surface is not None else math.inf) or surface
        if surface is None:
            return None
        return surface + access if outbound else access + surface

    def air_leg(self, a, b, modes, departure, best):
        terminals = self.aviation["terminals"]
        # Aircraft access is independent of the public-transit timetable.
        access_modes = {"car": modes.get("car"), "ferry": modes.get("ferry"), "bicycle": modes.get("bicycle")}
        fast = (100 * KMH_PER_MPH if modes.get("car") else 50 * KMH_PER_MPH if modes.get("ferry")
                else SPEED["bike_lane"] if modes.get("bicycle") else SPEED["walk"])
        limit = route_seconds(best) if best is not None else math.inf
        entries, exits = {}, {}

        def lower_bound(point, terminal, outbound):
            if dist(point, terminal["point"]) < 0.01:
                return 0
            link = terminal["access"]
            return seconds_for(dist(point, link["anchor"]), fast) + link["secondsIn" if outbound else "secondsOut"]

        groups = {}
        for identifier, terminal in terminals.items():
            key = terminal["name"] if terminal["kind"] == "runway" else identifier
            groups.setdefault(key, []).append(identifier)

        def nearest(point, kind):
            best, distance = [], math.inf
            for ids in groups.values():
                if terminals[ids[0]]["kind"] != kind:
                    continue
                center = [sum(terminals[identifier]["point"][i] / len(ids) for identifier in ids)
                          for i in range(2)]
                meters = dist(point, center)
                if meters < distance:
                    best, distance = ids, meters
            return set(best)

        selections = {mode: (nearest(a, kind), nearest(b, kind))
                      for mode, kind in (("helicopter", "helipad"), ("plane", "runway")) if modes.get(mode)}
        if "helicopter" in selections:
            starts, ends = selections["helicopter"]
            flights = [path for path in self.aviation["paths"] if path["mode"] == "helicopter"]
            if flights and not any(path["from"] in starts and path["to"] in ends for path in flights):
                # Choose a nearby legal pair before doing any ground routing.
                closest = min(flights, key=lambda path: dist(a, terminals[path["from"]]["point"])
                              + dist(b, terminals[path["to"]]["point"]))
                selections["helicopter"] = ({closest["from"]}, {closest["to"]})
        candidates = []
        for path in self.aviation["paths"]:
            pair = selections.get(path["mode"])
            if pair and path["from"] in pair[0] and path["to"] in pair[1]:
                air = route_seconds(path["steps"])
                bound = lower_bound(a, terminals[path["from"]], True) + air + lower_bound(b, terminals[path["to"]], False)
                candidates.append((bound, air, path))
        candidates.sort(key=lambda candidate: candidate[0])
        for bound, air, path in candidates:
            if bound >= limit:
                break
            start, end = path["from"], path["to"]
            source, target = terminals[start], terminals[end]
            if start not in entries:
                entries[start] = self.air_access(a, source, access_modes, departure, True)
            entry = entries[start]
            if entry is None:
                continue
            on_arrival = route_seconds(entry) + air
            if on_arrival + lower_bound(b, target, False) >= limit:
                continue
            at = departure + on_arrival * GAME_MS_PER_REAL_SECOND
            if end not in exits:
                exits[end] = self.air_access(b, target, access_modes, at, False)
            exit_steps = exits[end]
            if exit_steps is None or on_arrival + route_seconds(exit_steps) >= limit:
                continue
            steps = []
            for step in path["steps"]:
                flight = {field: step[field] for field in ("action", "runway", "heading", "detour") if field in step}
                flight.update(departurePoint=source["name"], arrivalPoint=target["name"])
                steps.append({**step, "mode": path["mode"], "name": "", "flight": flight})
            best = entry + steps + exit_steps
            limit = route_seconds(best)
        return best

    def surface_leg(self, a, b, modes, departure):
        boat = modes.get("boat")
        cells = (self.cell_for(a), self.cell_for(b))
        if boat is not None and all(self.grid["cells"][cell] == WATER for cell in cells):
            # Nearby points in open water need no detour via the shipping network.
            if dist(a, b) > 512 and all(boat[cell] for cell in cells):
                crossing = self.boat_leg(a, b, boat, math.inf)
                if crossing is not None:
                    return crossing
            return self.direct_path(a, b, self.open_buildings(*cells), boat)
        network = self.network_leg(a, b, modes, departure)
        if boat is None:
            if network is not None:
                return network
            if modes.get("car"):
                raise NoSurfaceRoute("gtageolib: no road route connects these places")
            return self.direct_path(a, b, self.open_buildings(*cells), None)
        limit = route_seconds(network) if network is not None else math.inf
        # Even a straight crossing at the maximum boat speed could not beat this route.
        if limit <= seconds_for(dist(a, b), SPEED["boat_lane"]):
            return network
        crossing = self.boat_leg(a, b, boat, limit)
        if crossing and any(s["mode"] == "boat" for s in crossing) and route_seconds(crossing) < limit:
            return crossing
        return network if network is not None else self.direct_path(a, b, self.open_buildings(*cells), boat)
