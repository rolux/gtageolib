/* gtageolib.js: Leonida geodata lookups (browser and node), one file, no dependencies.

    const geo = await gtageolib.load("https://gtadb.org/gtageolib/1/data/")   // or a relative URL / path
    geo.geocode({location: [x, y]})   // Google-style reverse geocoding: {plus_code, results: [...]}
    geo.geocode({address: "..."})     // forward geocoding (also "M15+I6E2")
    geo.search(query, limit)          // autocomplete items: {type, id, name, detail, point, bounds}
    geo.place(id)                     // Place Details (Google Places API): icon, color, photos, real life
    geo.photoUrl(name)                // Place Photos: "places/L172/photos/ig" -> image URL
    geo.getCategories(query)          // category suggestions (keyword, categories, icon, count)
    geo.placesInCategory(keyword)     // all places of a category keyword
    geo.landmark(id)                  // full gtadb.org landmark record (real-life address, photos, tags)
    geo.getAddress(x, y)              // formatted address of the most specific result
    geo.getElevation({locations} | {path, samples})   // Google's Elevation API ({elevation: true})
    geo.computeRoutes({origin, destination, ...})     // Google's Routes API ({routing: true})
    gtageolib.encodePlusCode(x, y), gtageolib.decodePlusCode(code)

Coordinates are game meters, x east, y north. Data: data/manifest.json and the files it lists
(geocoding, premises; land_1m only with {land: true}: 32 MB, makes water names exact at 1 m).

Results follow the Google Geocoding API (reverse geocoding): one result per level, most specific
first, each with address_components {long_name, short_name, types}, formatted_address, types and
geometry {location, location_type, bounds, viewport}; bounds and viewport are boxes
{northeast: [x, y], southwest: [x, y]}, never polygons. Additions on components: community (a name given by the
community, not taken from the game), approximate (premise outline only approximate). Forward results for landmarks:
irl_address (the real-life address).

Formatted address: "[<plus code> if no landmark], <premise>, <neighborhood>, <district>, <locality or territory>, LE <postal code>,
USA". The county, the colloquial area and natural features on land are components, not printed
(except in their own result). Water: "<water body>, <locality or territory>, LE <postal code>, USA"
inside Leonida; outside: the water body alone (or "International waters").
*/
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory()
    else root.gtageolib = factory()
}(typeof self !== "undefined" ? self : this, function () {
    "use strict"

    const VERSION = "0.1.0"
    const COUNTRY = {long_name: "United States of America", short_name: "USA"}
    const STATE = {long_name: "Leonida", short_name: "LE"}
    // order of the address, most specific first (data field -> Google type)
    const LEVELS = [
        "neighborhood", "sublocality_level_1", "locality", "administrative_area_level_3",
        "postal_code", "natural_feature", "colloquial_area", "administrative_area_level_2",
        "administrative_area_level_1", "country",
    ]
    const TYPES = {
        sublocality_level_1: ["sublocality_level_1", "sublocality", "political"],
        neighborhood: ["neighborhood", "political"],
        locality: ["locality", "political"],
        administrative_area_level_3: ["administrative_area_level_3", "political"],
        administrative_area_level_2: ["administrative_area_level_2", "political"],
        administrative_area_level_1: ["administrative_area_level_1", "political"],
        colloquial_area: ["colloquial_area", "political"],
        country: ["country", "political"],
        postal_code: ["postal_code"],
        natural_feature: ["natural_feature", "establishment"],
        premise: ["premise"],
        route: ["route"],
        intersection: ["intersection"],   // a corner: "Thompson Ave & Barlow St"
        point_of_interest: ["point_of_interest", "establishment"],
        plus_code: ["plus_code"],
    }
    // meters: snapping to a landmark / place (as Leonida's nearestLandmark) and to a road. A landmark whose
    // address names a street keeps that street; otherwise it gets the nearest road within roadDistance.
    const DEFAULTS = {landmarkDistance: 25, roadDistance: 25}
    const ROAD_SKIP = new Set(["train_track"])                   // road classes that are no route

    // ---------------------------------------------------------------- street names
    // The game's names are the short form (as on the signs); the long form expands route prefixes,
    // directions and street types. "Way", "Loop", "Walk", "Path", ... stay as they are.
    const ROUTE_PREFIX = {"I": "Interstate", "US": "U.S. Route", "SR": "State Road", "CR": "County Road"}
    const DIRECTION = {N: "North", S: "South", E: "East", W: "West",
                       NE: "Northeast", NW: "Northwest", SE: "Southeast", SW: "Southwest"}
    const STREET_TYPE = {St: "Street", Rd: "Road", Dr: "Drive", Ave: "Avenue", Ln: "Lane", Ct: "Court",
                         Cir: "Circle", Blvd: "Boulevard", Hwy: "Highway", Pl: "Place", Pkwy: "Parkway",
                         Cswy: "Causeway", Trl: "Trail", Ter: "Terrace", Brg: "Bridge"}
    const STREET = /^(I|US|SR|CR)[- ]\w+$|\b(St|Rd|Dr|Ave|Ln|Ct|Cir|Blvd|Hwy|Pl|Pkwy|Cswy|Trl|Ter|Brg|Way|Loop|Walk|Path|Lane|Street|Road|Drive|Avenue|Boulevard|Highway|Causeway)$/
    // "Thompson Ave & Barlow St": an intersection; every part is expanded
    function longStreetName(name) {
        if (name.includes(" & ")) return name.split(" & ").map(longStreetName).join(" & ")
        const m = /^(I|US|SR|CR)[- ](\w+)$/.exec(name)
        if (m) return ROUTE_PREFIX[m[1]] + " " + m[2]
        const words = name.split(" ")
        if (words.length > 1 && DIRECTION[words[0]]) words[0] = DIRECTION[words[0]]
        if (words.length > 1 && STREET_TYPE[words[words.length - 1]])
            words[words.length - 1] = STREET_TYPE[words[words.length - 1]]
        return words.join(" ")
    }
    const GRID = 512   // spatial index cell, meters
    const RANK = {point_of_interest: -1, premise: 0, route: 0.5, neighborhood: 2, sublocality_level_1: 3, locality: 4, administrative_area_level_3: 4,
                  postal_code: 5, colloquial_area: 7, administrative_area_level_2: 8,
                  administrative_area_level_1: 9, country: 10}

    // ---------------------------------------------------------------- plus codes
    // 26 x 26 cells of 1000 m (letters A..Z west to east, numbers 1..26 south to north; M/N and 13/14
    // meet at the origin), subdivided 26 x 26 twice more; "+" after the first pair. x, y in [-13000, 13000).
    function encodePlusCode(x, y) {
        if (!Number.isFinite(x) || !Number.isFinite(y) ||
            x < -13000 || x >= 13000 || y < -13000 || y >= 13000) return null
        let cf = (x + 13000) / 26000, rf = (y + 13000) / 26000
        const parts = []
        for (let level = 0; level < 3; level++) {
            cf *= 26; rf *= 26
            const c = Math.min(25, Math.floor(cf)), r = Math.min(25, Math.floor(rf))
            parts.push(String.fromCharCode(65 + c) + (r + 1))
            cf -= c; rf -= r
        }
        return parts[0] + "+" + parts[1] + parts[2]
    }

    // code -> {center: [x, y], bounds: {northeast, southwest}, size} or null (1 to 3 pairs)
    function decodePlusCode(code) {
        const pairs = String(code).toUpperCase().replace("+", "").match(/[A-Z]\d{1,2}/g)
        if (!pairs || pairs.join("") !== String(code).toUpperCase().replace("+", "") || pairs.length > 3) return null
        let x = -13000, y = -13000, size = 26000
        for (const p of pairs) {
            const c = p.charCodeAt(0) - 65, r = parseInt(p.slice(1), 10) - 1
            if (r < 0 || r > 25) return null
            size /= 26
            x += c * size; y += r * size
        }
        return {center: [x + size / 2, y + size / 2], size,
                bounds: {southwest: [x, y], northeast: [x + size, y + size]}}
    }

    // ---------------------------------------------------------------- geometry
    function ringsOf(polygons, nodes) {
        // polygons: [[ring of node indices, hole, ...], ...] -> [[[x, y], ...], ...] (all rings flat)
        const rings = []
        for (const poly of polygons) for (const ring of poly) rings.push(ring.map(i => nodes[i]))
        return rings
    }
    function joaat(s) {
        let h = 0
        for (const c of new TextEncoder().encode(String(s).toLowerCase())) {
            h = (h + c) >>> 0; h = (h + (h << 10)) >>> 0; h = (h ^ (h >>> 6)) >>> 0
        }
        h = (h + (h << 3)) >>> 0; h = (h ^ (h >>> 11)) >>> 0
        return (h + (h << 15)) >>> 0
    }
    function normalize(value) {
        return String(value).normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLowerCase()
    }
    // a point inside the rings: the box center if inside, else the middle of the widest inside run on the
    // horizontal line through the center
    function pointIn(rings, b) {
        const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2
        if (inside(rings, cx, cy)) return [cx, cy]
        for (const f of [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8]) {
            const y = b[1] + f * (b[3] - b[1]), xs = []
            for (const ring of rings) for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
                const [xi, yi] = ring[i], [xj, yj] = ring[j]
                if ((yi > y) !== (yj > y)) xs.push((xj - xi) * (y - yi) / (yj - yi) + xi)
            }
            xs.sort((p, q) => p - q)
            let best = null, w = 0
            for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > w) { w = xs[i + 1] - xs[i]; best = [(xs[i] + xs[i + 1]) / 2, y] }
            if (best) return best
        }
        return [cx, cy]
    }
    // GeoLib rings are counterclockwise on the outside and clockwise around holes.
    function areaMoments(rings) {
        let area = 0, xMoment = 0, yMoment = 0
        for (const ring of rings) for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [x0, y0] = ring[j], [x1, y1] = ring[i]
            const cross = x0 * y1 - x1 * y0
            area += cross
            xMoment += (x0 + x1) * cross
            yMoment += (y0 + y1) * cross
        }
        return [area, xMoment, yMoment]
    }

    function areaSearchPoint(parts, bounds) {
        let area = 0, xMoment = 0, yMoment = 0
        for (const part of parts) {
            area += part.moments[0]
            xMoment += part.moments[1]
            yMoment += part.moments[2]
        }
        const center = area ? [xMoment / (3 * area), yMoment / (3 * area)]
            : [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2]
        const [x, y] = center
        for (const part of parts) {
            const [west, south, east, north] = part.box
            if (x >= west && x <= east && y >= south && y <= north && inside(part.rings, x, y)) return center
        }
        // If the centroid falls between islands or in a hole, use the closest
        // representative point that lies inside a piece of this same region.
        let best = center, distance = Infinity
        for (const part of parts) {
            if (part.representative === undefined) {
                const point = pointIn(part.rings, part.box)
                part.representative = inside(part.rings, ...point) ? point : null
            }
            const point = part.representative
            if (!point) continue
            const d = (point[0] - x) ** 2 + (point[1] - y) ** 2
            if (d < distance) { best = point; distance = d }
        }
        return best
    }

    // area of polygons [[outer, hole, ...], ...] (node indices), holes subtracted
    function areaOf(polygons, nodes) {
        let total = 0
        for (const poly of polygons) poly.forEach((ring, k) => {
            let a = 0
            for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
                const [xi, yi] = nodes[ring[i]], [xj, yj] = nodes[ring[j]]
                a += (xj + xi) * (yj - yi)
            }
            total += (k ? -1 : 1) * Math.abs(a) / 2
        })
        return total
    }
    function boxOf(rings) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
        for (const ring of rings) for (const [x, y] of ring) {
            if (x < x0) x0 = x; if (x > x1) x1 = x
            if (y < y0) y0 = y; if (y > y1) y1 = y
        }
        return [x0, y0, x1, y1]
    }
    // even-odd over all rings: holes and multipolygons in one test
    function inside(rings, x, y) {
        let hit = false
        for (const ring of rings) {
            for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
                const [xi, yi] = ring[i], [xj, yj] = ring[j]
                if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) hit = !hit
            }
        }
        return hit
    }
    function box(b) {
        return {northeast: [b[2], b[3]], southwest: [b[0], b[1]]}
    }
    function union(a, b) {
        return a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : b.slice()
    }
    class Index {   // items with .box, bucketed by GRID cells
        constructor(items) {
            this.cells = new Map()
            for (const item of items) {
                const [x0, y0, x1, y1] = item.box
                for (let i = Math.floor(x0 / GRID); i <= Math.floor(x1 / GRID); i++)
                    for (let j = Math.floor(y0 / GRID); j <= Math.floor(y1 / GRID); j++) {
                        const k = i + "," + j
                        if (!this.cells.has(k)) this.cells.set(k, [])
                        this.cells.get(k).push(item)
                    }
            }
        }
        at(x, y) {
            const list = this.cells.get(Math.floor(x / GRID) + "," + Math.floor(y / GRID)) || []
            return list.filter(it => x >= it.box[0] && x <= it.box[2] && y >= it.box[1] && y <= it.box[3]
                                     && inside(it.rings, x, y))
        }
    }

    // an address component as Places (New) writes it: {longText, shortText, types} (Geocoding: long_name, short_name)
    const placeComponent = ({long_name, short_name, ...rest}) => ({longText: long_name, shortText: short_name, ...rest})

    // coordinates to the millimeter (the landmark file has full doubles)
    const mm = p => p.map(c => Math.round(c * 1000) / 1000)

    // ---------------------------------------------------------------- loading
    async function fetchData(base, file, binary) {
        const url = base + file
        // node: files from disk (unless a URL); browsers: fetch, also for "/..." paths
        const node = typeof process !== "undefined" && process.versions && process.versions.node
        if (!node || /^https?:\/\//.test(url)) {
            // Revalidate so cached files from different graph releases are not mixed.
            const r = await fetch(url, {cache: "no-cache"})
            if (!r.ok) throw new Error(`gtageolib: ${url}: ${r.status}`)
            return binary ? new Uint8Array(await r.arrayBuffer()) : r.json()
        }
        const fs = require("fs")   // node, local path
        const data = fs.readFileSync(url)
        return binary ? new Uint8Array(data.buffer, data.byteOffset, data.length) : JSON.parse(data.toString("utf8"))
    }

    // options: land (load land_1m: exact water names), roads, places (default true), landmarks (URL of a
    // landmarks file, e.g. the live gtadb.org/map/data/6/landmarks.json; false: none; default: the copy),
    // elevation (load the 10 m elevation grid, 5.9 MB), routing (also schedules and the 10 m terrain grid), landmarkDistance, roadDistance (meters, default 25)
    // buildings: load the vector footprints as geo.buildings.
    async function load(base, options) {
        options = options || {}
        base = base.endsWith("/") ? base : base + "/"
        const manifest = await fetchData(base, "manifest.json")
        const landmarks = options.landmarks === false ? null
            : options.landmarks ? fetchData("", options.landmarks) : fetchData(base, manifest.landmarks.file)
        const [geocoding, premises, land, routes, lm, places, categories, elevation, buildings] = await Promise.all([
            fetchData(base, manifest.geocoding.file),
            fetchData(base, manifest.premises.file),
            options.land ? fetchData(base, manifest.land_1m.file, true) : null,
            options.roads === false ? null : fetchData(base, manifest.routes.file),
            landmarks,
            options.places === false ? null : fetchData(base, manifest.places.file),
            manifest.categories ? fetchData(base, manifest.categories.file) : [],
            options.elevation || options.routing ? fetchData(base, manifest.elevation_10m.file, true) : null,
            options.buildings ? fetchData(base, manifest.buildings.file) : null,
        ])
        const [schedules, terrain, aviation] = options.routing ? await Promise.all([
            fetchData(base, manifest.schedules.file), fetchData(base, manifest.terrain_10m.file, true),
            manifest.aviation ? fetchData(base, manifest.aviation.file) : null]) : [null, null, null]
        const gameClock = (options.routing || options.gameClock) && manifest.game_clock
            ? await fetchData(base, manifest.game_clock.file) : null
        const vehicles = options.routing && gameClock && manifest.transit_schedule
            ? await fetchData(base, manifest.transit_schedule.file) : null
        const icons = options.icons || base + "../images/places/"
        return new Geo(manifest, geocoding, premises, land, {...options, routes, landmarks: lm, places, categories, icons, elevation, schedules, terrain, buildings, aviation, gameClock, vehicles})
    }

    // ---------------------------------------------------------------- lookups
    class Geo {
        constructor(manifest, geocoding, premises, land, extra) {
            extra = extra || {}
            this.options = {...DEFAULTS}
            for (const k of Object.keys(DEFAULTS)) if (extra[k] !== undefined) this.options[k] = extra[k]
            this.manifest = manifest
            this.gameClock = extra.gameClock
            this.buildings = extra.buildings ?? null
            this.version = VERSION
            const g = geocoding, s = g.strings
            this.fields = g.fields
            this.ours = new Set((g.ours || []).map(i => s[i]))
            this.pieces = g.pieces.map((p, index) => {
                const rings = ringsOf(p.polygons, g.nodes)
                const props = {}
                g.fields.forEach((f, i) => { props[f] = p.properties[i] === null ? null : s[p.properties[i]] })
                return {index, props, rings, box: boxOf(rings)}
            })
            this.water = g.water.map((w, index) => {
                const rings = ringsOf(w.polygons, g.nodes)
                return {index, name: s[w.natural_feature], rings, box: boxOf(rings)}
            })
            this.premises = premises.premises.map((p, index) => {
                const rings = ringsOf(p.polygons, premises.nodes)
                return {index, name: p.name, ours: p.provenance === "ours", approximate: !!p.approximate,
                        sources: p.sources, rings, box: boxOf(rings), area: areaOf(p.polygons, premises.nodes)}
            })
            this.pieceIndex = new Index(this.pieces)
            this.waterIndex = new Index(this.water)
            this.premiseIndex = new Index(this.premises)
            // bounds of every value at every level: the union of the boxes of its pieces (keyed with the
            // county, so equal names in different counties stay apart)
            this.bounds = new Map()
            for (const p of this.pieces) {
                for (const f of this.fields) {
                    const v = p.props[f]
                    if (v === null) continue
                    const k = this.key(f, v, p.props)
                    this.bounds.set(k, union(this.bounds.get(k), p.box))
                }
            }
            for (const w of this.water) {
                const k = "water|" + w.name
                this.bounds.set(k, union(this.bounds.get(k), w.box))
            }
            this.land = land ? {bits: land, ...manifest.land_1m} : null
            this.elevationGrid = extra.elevation
                ? {values: new Int16Array(extra.elevation.buffer, extra.elevation.byteOffset, extra.elevation.byteLength >> 1),
                   ...manifest.elevation_10m} : null
            this.loadRoads(extra.routes)
            this.categoryRows = extra.categories || []
            this.iconBase = extra.icons || ""
            this.loadPoints(extra.landmarks, extra.places)
            this.router = extra.schedules && extra.terrain && this.routesData
                ? new Router(this, this.routesData, extra.schedules, extra.terrain, manifest.terrain_10m, extra.aviation, extra.vehicles) : null
            this.searchIndex = null   // built on the first search
        }

        // category of a landmark from its tags, as Leonida: a mapped "#tag" wins over a mapped plain tag;
        // ties go by mapping order. Enterable (blue): "#tag"; office / residential: the enterable tag
        // (notenterable overrides); ATM, bus, charger always. Unmapped: generic, not enterable.
        resolveCategory(tags) {
            let plain = null
            for (const r of this.categoryRows) {
                if (r.category === "bus") continue   // bus stops come only from the game
                if (tags.includes("#" + r.category)) return {category: r.category, icon: r.icon, enterable: this.enterable(r.category, tags)}
                if (!plain && tags.includes(r.category)) plain = r
            }
            if (plain) return {category: plain.category, icon: plain.icon, enterable: this.enterable(plain.category, tags)}
            return {category: null, icon: "generic", enterable: false}
        }
        enterable(category, tags) {
            if (["atm", "bus", "charger"].includes(category)) return true
            if (["office", "residential"].includes(category)) return tags.includes("enterable") && !tags.includes("notenterable")
            return tags.includes("#" + category)
        }

        // the categories, as suggestions: one per keyword (a keyword can stand for several categories),
        // keywords starting with the query (all for an empty query), alphabetical. Like plus codes, a plain
        // function: what a site puts at the top of its autocomplete.
        getCategories(query) {
            const phrase = normalize(query || "").trim().replace(/\s+/g, " ")
            const byKeyword = new Map()
            for (const r of this.categoryRows) {
                if (r.search === false) continue
                if (!byKeyword.has(r.keyword)) byKeyword.set(r.keyword, {keyword: r.keyword, categories: [], icon: r.icon})
                byKeyword.get(r.keyword).categories.push(r.category)
            }
            return [...byKeyword.values()].filter(k => normalize(k.keyword).startsWith(phrase))
                .sort((a, b) => a.keyword.localeCompare(b.keyword))
                .map(k => ({...k, iconMaskBaseUri: this.iconBase + k.icon, count: this.placesInCategory(k.keyword).length}))
        }

        // all places of a keyword's categories (or of one category)
        placesInCategory(keywordOrCategory) {
            const cats = new Set(this.categoryRows.filter(r => r.keyword === keywordOrCategory || r.category === keywordOrCategory)
                                                  .map(r => r.category))
            const out = []
            for (const list of this.points.values()) for (const p of list) if (cats.has(p.category)) out.push(p)
            return out
        }

        iconColor(p) {
            return p.enterable ? "#C0C0FF" : "#FFC0C0"
        }

        // Place Details (Google's Places API, New): see the design in untracked/TODO.md
        place(id) {
            const p = this.pointById.get(id)
            if (!p) return null
            const rev = this.reverseGeocode(p.point[0], p.point[1]).results
            const own = rev.find(r => r.place_id === id) || rev[0]
            const d = this.options.landmarkDistance
            const out = {
                id, displayName: {text: p.name},
                formattedAddress: own ? own.formatted_address : "", addressComponents: own ? own.address_components.map(placeComponent) : [],
                location: p.point, viewport: box([p.point[0] - d, p.point[1] - d, p.point[0] + d, p.point[1] + d]),
                plusCode: {globalCode: encodePlusCode(p.point[0], p.point[1])},
                types: p.category ? [p.category, "point_of_interest", "establishment"] : ["point_of_interest", "establishment"],
                primaryType: p.category || null,
                iconMaskBaseUri: this.iconBase + p.icon, iconBackgroundColor: this.iconColor(p),
                photos: [],
            }
            const lm = p.kind === "landmark" ? this.landmark(id) : null
            const attribution = [{displayName: "gtadb.org (CC BY 4.0)", uri: "https://gtadb.org"}]
            if (lm && lm.ig_photo_size)
                out.photos.push({name: `places/${id}/photos/ig`, widthPx: lm.ig_photo_size[0], heightPx: lm.ig_photo_size[1],
                                 authorAttributions: attribution})
            if (lm && (lm.rl_address || lm.rl_coordinates || lm.rl_photo_size)) {
                out.realLife = {formattedAddress: lm.rl_address || null,
                    location: lm.rl_coordinates ? {latitude: lm.rl_coordinates[0], longitude: lm.rl_coordinates[1]} : null,
                    photos: lm.rl_photo_size ? [{name: `places/${id}/photos/rl`, widthPx: lm.rl_photo_size[0],
                                                 heightPx: lm.rl_photo_size[1], authorAttributions: attribution}] : []}
            }
            return out
        }

        // Place Photos: the image URL of a photo name ("places/L172/photos/ig")
        photoUrl(name) {
            const m = /^places\/(L\d+)\/photos\/(ig|rl)$/.exec(name)
            return m ? `https://raw.githubusercontent.com/rolux/gtadb.org/main/map/photos/6/${m[1]},${m[2]}.jpg` : null
        }

        // the full landmark record (gtadb.org): addresses, real-life address and coordinates, photos, tags
        landmark(id) {
            return this.landmarks.get(id) || null
        }

        // ------------------------------------------------------------ search (forward geocoding)
        // Everything with a name: landmarks, places (ATMs, chargers, bus stops), premises, areas
        // (neighborhoods, districts, localities, territories, counties, colloquial areas, natural
        // features on land), water bodies, roads, postal codes. Items: {type, id, name, detail, point,
        // bounds} (point: inside the thing; for roads on the road).
        buildSearch() {
            const items = []
            const d = this.options.landmarkDistance
            const placeOf = pt => {
                const q = this.piece(pt[0], pt[1])
                return q ? [q.props.neighborhood || q.props.sublocality_level_1,
                            q.props.locality || q.props.administrative_area_level_3].filter(Boolean).join(", ") : ""
            }
            for (const list of this.points.values()) for (const p of list) {
                const lm = p.kind === "landmark" ? this.landmark(p.id) : null
                items.push({type: "point_of_interest", id: p.id, name: p.name, point: p.point,
                            iconMaskBaseUri: this.iconBase + p.icon, iconBackgroundColor: this.iconColor(p),
                            bounds: [p.point[0] - d, p.point[1] - d, p.point[0] + d, p.point[1] + d],
                            detail: lm ? p.address.split(",").slice(1).join(",").trim() : placeOf(p.point),
                            rl_address: lm ? lm.rl_address : "",
                            _extra: lm ? [lm.rl_address, ...lm.tags, p.street ? longStreetName(p.street) : ""]
                                      : [p.group || ""]})
            }
            for (const pr of this.premises)
                items.push({type: "premise", id: "premise:" + pr.index, name: pr.name, point: pointIn(pr.rings, pr.box),
                            bounds: pr.box, detail: ""})
            // areas: one item per value (and county), centered on the whole area
            const areas = new Map()
            const fields = ["neighborhood", "sublocality_level_1", "locality", "administrative_area_level_3",
                            "colloquial_area", "administrative_area_level_2", "natural_feature", "postal_code"]
            for (const p of this.pieces) {
                if (!p.props.administrative_area_level_1) continue
                const part = {rings: p.rings, box: p.box, moments: areaMoments(p.rings)}
                for (const f of fields) {
                    const v = p.props[f]
                    if (v === null) continue
                    const k = this.key(f, v, p.props)
                    const a = areas.get(k) || {field: f, value: v, props: p.props, parts: []}
                    a.parts.push(part)
                    areas.set(k, a)
                }
            }
            for (const [k, a] of areas) {
                const parent = a.field === "administrative_area_level_2" ? "Leonida"
                    : [a.props.locality || a.props.administrative_area_level_3, a.props.administrative_area_level_2]
                        .filter(v => v && v !== a.value).join(", ")
                const bounds = this.bounds.get(k)
                items.push({type: a.field, id: k, name: a.value, point: areaSearchPoint(a.parts, bounds),
                            bounds, detail: parent})
            }
            for (const w of this.water) {
                const k = "water|" + w.name
                if (items.some(i => i.id === k)) continue
                items.push({type: "natural_feature", id: k, name: w.name, point: pointIn(w.rings, w.box),
                            bounds: this.bounds.get(k), detail: "water"})
            }
            // roads: every name once, bounds of all its segments, the point on the segment nearest the middle
            const roads = new Map()
            for (const list of this.roads.values()) for (const s of list) {
                const r = roads.get(s[4]) || {box: null, segs: new Set()}
                r.box = union(r.box, [Math.min(s[0], s[2]), Math.min(s[1], s[3]), Math.max(s[0], s[2]), Math.max(s[1], s[3])])
                r.segs.add(s)
                roads.set(s[4], r)
            }
            for (const [name, r] of roads) {
                const cx = (r.box[0] + r.box[2]) / 2, cy = (r.box[1] + r.box[3]) / 2
                let best = null, bd = Infinity
                for (const s of r.segs) {
                    const mx = (s[0] + s[2]) / 2, my = (s[1] + s[3]) / 2, d = (mx - cx) ** 2 + (my - cy) ** 2
                    if (d < bd) { bd = d; best = [mx, my] }
                }
                items.push({type: "route", id: "route:" + name, name, point: best, bounds: r.box,
                            detail: "", _extra: [longStreetName(name)]})
            }
            for (const it of items) {
                it._name = normalize(it.name)
                it._record = [it.name, it.detail, ...(it._extra || []), it.id].filter(Boolean).map(normalize).join(", ")
            }
            this.searchIndex = items
        }

        // autocomplete: the same matching and ranking as Leonida's search (every word somewhere in the
        // name, address, tags or id; exact name, name start, word start, in the name, then the same
        // for the whole record; "?" names last; shorter names first). A plus code decodes.
        search(query, limit) {
            limit = limit || 10
            const code = decodePlusCode(String(query).trim())
            if (code && /\+/.test(query)) {
                const c = String(query).trim().toUpperCase()
                return [{type: "plus_code", id: c, name: c, detail: "", point: code.center,
                         bounds: [code.bounds.southwest[0], code.bounds.southwest[1],
                                  code.bounds.northeast[0], code.bounds.northeast[1]]}]
            }
            if (!this.searchIndex) this.buildSearch()
            const terms = normalize(String(query)).split(/[\s,]+/).filter(Boolean)
            if (!terms.length) return []
            const phrase = terms.join(" ")
            return this.searchIndex.map(it => {
                const name = it._name, record = it._record
                if (!terms.every(t => record.includes(t))) return null
                const uncertain = /^\s*\?/.test(it.name) ? 1 : 0
                const relevance = name === phrase ? 0 : name.startsWith(phrase) ? 1
                    : name.includes(" " + phrase) ? 2 : name.includes(phrase) ? 3
                    : terms.every(t => name.includes(t)) ? 4 : record.startsWith(phrase) ? 5
                    : record.includes(", " + phrase) ? 6 : record.includes(phrase) ? 7 : 8
                return [uncertain, relevance, name.length, it]
            }).filter(Boolean).sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
                || a[3].name.localeCompare(b[3].name, undefined, {numeric: true}))
                .slice(0, limit).map(x => Object.fromEntries(Object.entries(x[3]).filter(([k]) => !k.startsWith("_"))))
        }

        // Google's Autocomplete (New): the search hits as suggestions, each a placePrediction with placeId,
        // text, structuredFormat and types, plus the Place fields location and viewport (and for places
        // iconMaskBaseUri, iconBackgroundColor). Details of a place: place(placeId).
        autocomplete(input, limit) {
            return {suggestions: this.search(input, limit).map(h => {
                const p = this.pointById.get(h.id)
                const types = p ? (p.category ? [p.category, ...TYPES.point_of_interest] : TYPES.point_of_interest)
                    : TYPES[h.type] || [h.type]
                const prediction = {placeId: h.id, text: {text: [h.name, h.detail].filter(Boolean).join(", ")},
                                    structuredFormat: {mainText: {text: h.name}}, types,
                                    location: h.point, viewport: box(h.bounds)}
                if (h.detail) prediction.structuredFormat.secondaryText = {text: h.detail}
                if (h.iconMaskBaseUri) {
                    prediction.iconMaskBaseUri = h.iconMaskBaseUri
                    prediction.iconBackgroundColor = h.iconBackgroundColor
                }
                return {placePrediction: prediction}
            })}
        }

        // forward geocoding: the search hits as Google-style results (the reverse lookup at the hit's
        // point gives the address components; bounds are the hit's own)
        geocodeAddress(address, limit) {
            const hits = this.search(address, limit || 10)
            const results = hits.map(h => {
                const rev = this.reverseGeocode(h.point[0], h.point[1]).results
                const head = r => r.address_components.find(c => c.types[0] !== "plus_code")
                const own = h.type === "plus_code" ? rev[0]
                    : rev.find(r => r.types[0] === h.type && [head(r).long_name, head(r).short_name].includes(h.name))
                if (!own) return null
                const r = JSON.parse(JSON.stringify(own))
                if (h.type !== "plus_code") {   // the plus code belongs to points, not to found things
                    r.address_components = r.address_components.filter(c => c.types[0] !== "plus_code")
                    r.formatted_address = this.format(r.address_components)
                }
                if (h.rl_address) r.irl_address = h.rl_address
                r.geometry.location = h.point
                r.geometry.bounds = r.geometry.viewport = box(h.bounds)
                r.place_id = h.id
                if (h.type === "route") r.types = TYPES.route
                return r
            }).filter(Boolean)
            return {results, status: results.length ? "OK" : "ZERO_RESULTS"}
        }

        // named road segments, bucketed by GRID cells
        loadRoads(routes) {
            this.routesData = routes
            this.roads = new Map()
            this.roadNames = new Set()
            if (!routes) return
            const nodes = routes.roads.nodes
            const waterIndex = routes.node_flags.indexOf("PNF_WaterNode")
            const waterBit = waterIndex < 0 ? 0 : 1 << waterIndex
            for (const [ids, cls, name] of routes.roads.ways) {
                if (!name || ROAD_SKIP.has(routes.classes[cls])) continue
                const short = routes.names[name]
                if (!short || short === "unknown" || /unknown/.test(short)) continue
                for (let i = 1; i < ids.length; i++) {
                    const a = nodes[ids[i - 1]], b = nodes[ids[i]]
                    if (a[3] & b[3] & waterBit) continue
                    this.roadNames.add(short)
                    const seg = [a[0], a[1], b[0], b[1], short]
                    for (let gx = Math.floor(Math.min(a[0], b[0]) / GRID); gx <= Math.floor(Math.max(a[0], b[0]) / GRID); gx++)
                        for (let gy = Math.floor(Math.min(a[1], b[1]) / GRID); gy <= Math.floor(Math.max(a[1], b[1]) / GRID); gy++) {
                            const k = gx + "," + gy
                            if (!this.roads.has(k)) this.roads.set(k, [])
                            this.roads.get(k).push(seg)
                        }
                }
            }
        }

        // the nearest named road within roadDistance: {short_name, long_name, distance, point} or null
        nearestRoad(x, y, distance) {
            const d = distance === undefined ? this.options.roadDistance : distance
            let best = null, best2 = d * d
            const seen = new Set()
            for (let gx = Math.floor((x - d) / GRID); gx <= Math.floor((x + d) / GRID); gx++)
                for (let gy = Math.floor((y - d) / GRID); gy <= Math.floor((y + d) / GRID); gy++) {
                    for (const s of this.roads.get(gx + "," + gy) || []) {
                        if (seen.has(s)) continue
                        seen.add(s)
                        const [x0, y0, x1, y1] = s, dx = x1 - x0, dy = y1 - y0
                        const l2 = dx * dx + dy * dy
                        const u = l2 ? Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / l2)) : 0
                        const px = x0 + u * dx, py = y0 + u * dy
                        const e2 = (x - px) ** 2 + (y - py) ** 2
                        if (e2 <= best2) { best2 = e2; best = {short_name: s[4], point: [px, py]} }
                    }
                }
            if (!best) return null
            return {...best, long_name: longStreetName(best.short_name), distance: Math.sqrt(best2)}
        }

        // landmarks (gtadb.org) and named places (pause-map markers): points with a name
        loadPoints(landmarks, places) {
            const points = []
            const premisesByName = new Map(this.premises.map(p => [normalize(p.name), p]))
            this.landmarks = new Map()
            if (landmarks) {
                const items = landmarks.landmarks || landmarks   // the copy, or the live file {id: [...]}
                const tagNames = landmarks.tags || null
                for (const [id, v] of Object.entries(items)) {
                    this.landmarks.set(id, {
                        id, ig_address: v[0] || "", ig_coordinates: v[1] ? mm(v[1]) : null, ig_photo_size: v[2] || null,
                        rl_address: v[3] || "", rl_coordinates: v[4] || null, rl_photo_size: v[5] || null,
                        tags: (v[6] || []).map(x => typeof x === "number" && tagNames ? tagNames[x] : x),
                        ig_photo: v[2] ? `https://raw.githubusercontent.com/rolux/gtadb.org/main/map/photos/6/${id},ig.jpg` : null,
                        rl_photo: v[5] ? `https://raw.githubusercontent.com/rolux/gtadb.org/main/map/photos/6/${id},rl.jpg` : null,
                    })
                    const parts = String(v[0] || "").split(",").map(s => s.trim())
                    const name = parts[0]
                    if (!name || name === "?" || !v[1]) continue
                    // the street in the landmark's address (a road-graph name or "... St", "A & B"), if any
                    const street = parts.slice(1).find(s => s && s.split(" & ").every(
                        q => this.roadNames.has(q) || STREET.test(q))) || null
                    const premise = parts.slice(1).map(s => premisesByName.get(normalize(s))).find(Boolean) || null
                    const tags = this.landmarks.get(id).tags.map(s => String(s).toLowerCase().replace(/'/g, ""))
                    const cat = this.resolveCategory(tags)
                    points.push({id, kind: "landmark", name, point: mm(v[1]), street, premise, address: v[0], rl_address: v[3] || "",
                                 category: cat.category, icon: cat.icon, enterable: cat.enterable})
                }
            }
            if (places) {
                // only ATMs, chargers and bus stops come from the map icons; everything else (train stations
                // included) is a landmark (gtadb.org
                // tags), and the icon names are often not the final ones ("Callus - Waning Sands")
                // a game ATM or charger within 1 m of a landmark of the same category defers to the landmark
                const near = (cat, x, y) => points.some(q => q.kind === "landmark" && q.category === cat
                    && (q.point[0] - x) ** 2 + (q.point[1] - y) ** 2 <= 1)
                places.places.forEach(v => {
                    const group = places.groups[v[3]], type = v[4] === null ? null : places.types[v[4]]
                    const raw = v[5] === null ? "" : places.strings[v[5]]
                    let name = null, cat = null
                    if (group === "atm") { name = "ATM"; cat = "atm" }
                    else if (type === "vehiclechargepoint") { name = "Electric Vehicle Charger"; cat = "charger" }
                    else if (group === "bus_stop") { name = raw ? raw.split(",")[0].trim() + " Bus Stop" : "Bus Stop"; cat = "bus" }
                    if (!name || (cat !== "bus" && near(cat, v[0], v[1]))) return
                    // id: G + joaat("<category>|<x>|<y>") in decimal (x, y rounded to 1 m): stable across rebuilds
                    const id = "G" + joaat(`${cat}|${Math.round(v[0])}|${Math.round(v[1])}`)
                    const row = this.categoryRows.find(r => r.category === cat)
                    points.push({id, kind: "place", group, type, name, point: [v[0], v[1]],
                                 category: cat, icon: row ? row.icon : "generic", enterable: true})
                })
            }
            this.pointById = new Map(points.map(p => [p.id, p]))
            this.points = new Map()
            for (const p of points) {
                const k = Math.floor(p.point[0] / GRID) + "," + Math.floor(p.point[1] / GRID)
                if (!this.points.has(k)) this.points.set(k, [])
                this.points.get(k).push(p)
            }
        }

        // the closest landmark or place within landmarkDistance, or null
        nearestPoint(x, y, distance) {
            const d = distance === undefined ? this.options.landmarkDistance : distance
            let best = null, best2 = d * d
            for (let gx = Math.floor((x - d) / GRID); gx <= Math.floor((x + d) / GRID); gx++)
                for (let gy = Math.floor((y - d) / GRID); gy <= Math.floor((y + d) / GRID); gy++)
                    for (const p of this.points.get(gx + "," + gy) || []) {
                        const e2 = (p.point[0] - x) ** 2 + (p.point[1] - y) ** 2
                        if (e2 <= best2) { best2 = e2; best = p }
                    }
            return best ? {...best, distance: Math.sqrt(best2)} : null
        }

        key(field, value, props) {
            const county = ["country", "administrative_area_level_1", "administrative_area_level_2"].includes(field)
                ? "" : (props.administrative_area_level_2 || "")
            return field + "|" + county + "|" + value
        }

        // true / false from land_1m, null without it
        isLand(x, y) {
            const L = this.land
            if (!L) return null
            const col = Math.round(x - L.origin[0]), row = Math.round(L.origin[1] - y)
            if (col < 0 || row < 0 || col >= L.size[0] || row >= L.size[1]) return false
            const i = row * L.size[0] + col
            return (L.bits[i >> 3] >> (i & 7) & 1) === 1
        }

        // all pieces with this value in this field (e.g. "natural_feature", "Big Pine": the whole feature)
        piecesWith(field, value) {
            return this.pieces.filter(p => p.props[field] === value)
        }

        // ------------------------------------------------------------ elevation (Google's Elevation API)
        // meters, bilinear on the 10 m grid (load with {elevation: true}); null outside it or without data
        elevationAt(x, y) {
            const E = this.elevationGrid
            if (!E) return null
            const fx = (x - E.origin[0]) / E.spacing, fy = (E.origin[1] - y) / E.spacing
            const c0 = Math.floor(fx), r0 = Math.floor(fy), [w, h] = E.size
            if (c0 < 0 || r0 < 0 || c0 + 1 >= w || r0 + 1 >= h) return null
            const v = (r, c) => E.values[r * w + c]
            const q = [v(r0, c0), v(r0, c0 + 1), v(r0 + 1, c0), v(r0 + 1, c0 + 1)]
            if (q.includes(E.nodata)) return null
            const u = fx - c0, s = fy - r0
            const z = (q[0] * (1 - u) + q[1] * u) * (1 - s) + (q[2] * (1 - u) + q[3] * u) * s
            return Math.round(z * E.scale * 100) / 100
        }

        // getElevation({locations: [[x, y], ...]}) or ({path: [[x, y], ...], samples: n}): Google's response
        // {results: [{elevation, location, resolution}], status}
        getElevation(request) {
            let pts = request.locations || []
            if (request.path) {
                const path = request.path, n = Math.max(2, request.samples || 2)
                const lens = [0]
                for (let i = 1; i < path.length; i++)
                    lens.push(lens[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]))
                const total = lens[lens.length - 1]
                pts = []
                for (let k = 0; k < n; k++) {
                    const d = total * k / (n - 1)
                    let i = 1
                    while (i < path.length - 1 && lens[i] < d) i++
                    const seg = lens[i] - lens[i - 1], f = seg ? (d - lens[i - 1]) / seg : 0
                    pts.push([path[i - 1][0] + f * (path[i][0] - path[i - 1][0]), path[i - 1][1] + f * (path[i][1] - path[i - 1][1])])
                }
            }
            const results = pts.map(([x, y]) => ({elevation: this.elevationAt(x, y), location: [x, y],
                                                  resolution: this.elevationGrid ? this.elevationGrid.spacing : null}))
            return {results, status: this.elevationGrid ? "OK" : "INVALID_REQUEST"}
        }

        piece(x, y) {
            return this.pieceIndex.at(x, y)[0] || null
        }

        // the water body at (x, y): its outline contains the point and the land mask says water (without
        // the mask: the outline alone)
        waterBody(x, y) {
            if (this.isLand(x, y) === true) return null
            const hits = this.waterIndex.at(x, y)
            return hits.length ? hits[0] : null
        }

        component(field, value) {
            if (field === "country") return {...COUNTRY, types: TYPES.country}
            if (field === "administrative_area_level_1") return {...STATE, types: TYPES.administrative_area_level_1}
            const c = {long_name: value, short_name: value, types: TYPES[field]}
            if (this.ours.has(value) && field !== "postal_code") c.community = true
            return c
        }

        format(components) {
            // components: most specific first; prints premise / water, neighborhood, district,
            // "<locality or territory>", "LE <postal>", "USA"
            const get = t => components.find(c => c.types[0] === t)
            const state = get("administrative_area_level_1")
            const first = components[0].types[0] === "plus_code" ? 1 : 0
            const head = components[first].types[0], name = components[first].long_name
            if (head === "country") return COUNTRY.long_name
            if (head === "administrative_area_level_1") return STATE.long_name + ", " + COUNTRY.short_name
            if (head === "administrative_area_level_2" || head === "colloquial_area")
                return name + ", " + STATE.short_name + ", " + COUNTRY.short_name
            const parts = []
            for (const t of ["plus_code", "point_of_interest", "premise", "route", "intersection", "natural_feature", "neighborhood",
                             "sublocality_level_1"]) {
                const c = get(t)
                if (t === "natural_feature" && state && head !== "natural_feature") continue   // land: component only
                const v = c && (t === "route" || t === "intersection" ? c.short_name : c.long_name)
                if (v && !parts.includes(v)) parts.push(v)
            }
            const place = get("locality") || get("administrative_area_level_3")
            const postal = get("postal_code")
            if (!state) return parts.join(", ") || "International waters"   // open water outside Leonida
            if (place && !parts.includes(place.long_name)) parts.push(place.long_name)
            parts.push("LE" + (postal ? " " + postal.long_name : ""), COUNTRY.short_name)
            return parts.join(", ")
        }

        // geocode({location: [x, y]}) / geocode(x, y): reverse; geocode({address: "..."}): forward
        geocode(a, b) {
            if (a && typeof a === "object" && !Array.isArray(a)) {
                if (a.address !== undefined) return this.geocodeAddress(a.address, a.limit)
                if (a.location) return this.reverseGeocode(a.location[0], a.location[1])
            }
            if (Array.isArray(a)) return this.reverseGeocode(a[0], a[1])
            return this.reverseGeocode(a, b)
        }

        reverseGeocode(x, y) {
            const plus = encodePlusCode(x, y)
            const out = {plus_code: {global_code: plus}, results: [], status: "OK"}
            const piece = this.piece(x, y)
            if (!piece) { out.status = "ZERO_RESULTS"; return out }
            const p = piece.props
            const water = this.waterBody(x, y)
            // the hierarchy of this point, most specific first
            const chain = []
            for (const f of LEVELS) if (p[f] !== null && (f !== "natural_feature" || p.administrative_area_level_1))
                chain.push([f, p[f]])   // natural_feature: on land only (water outside Leonida: below)
            const landFeature = p.administrative_area_level_1 && p.natural_feature ? p.natural_feature : null
            const make = (types, components, b, extra) => {
                return {address_components: components, formatted_address: this.format(components),
                        geometry: {location: [x, y], location_type: "APPROXIMATE",
                                   bounds: box(b), viewport: box(b)},
                        types, ...extra}
            }
            const below = i => chain.slice(i).map(([f, v]) => this.component(f, v))
            // the point of interest wins over the road: a landmark's route is the road nearest to it
            const poi = this.nearestPoint(x, y)
            const roadAt = poi ? poi.point : [x, y]
            // on water, only roads right there (bridges, causeways): within 10 m
            const road = !p.administrative_area_level_1 ? null
                : poi && poi.street ? {short_name: poi.street, long_name: longStreetName(poi.street), from: "landmark"}
                : poi ? this.nearestRoad(roadAt[0], roadAt[1])
                : this.nearestRoad(x, y, water ? Math.min(10, this.options.roadDistance) : undefined)
            const routeC = road ? [{long_name: road.long_name, short_name: road.short_name,
                                    types: road.short_name.includes(" & ") ? TYPES.intersection : TYPES.route}] : []
            if (poi) {
                const c = {long_name: poi.name, short_name: poi.name, types: TYPES.point_of_interest}
                // Keep a known premise explicitly named in the landmark address, even when
                // its approximate outline does not contain the landmark's coordinates.
                const pr = poi.premise
                const premiseC = pr ? [{long_name: pr.name, short_name: pr.name, types: TYPES.premise,
                    ...(pr.approximate ? {approximate: true} : {}), ...(pr.ours ? {community: true} : {})}] : []
                const area = below(0)
                if (!p.administrative_area_level_1) {
                    const name = water?.name || p.natural_feature || "International waters"
                    area.unshift(this.component("natural_feature", name))
                }
                const d = this.options.landmarkDistance
                const r = make(TYPES.point_of_interest, [c, ...premiseC, ...routeC, ...area],
                               [poi.point[0] - d, poi.point[1] - d, poi.point[0] + d, poi.point[1] + d],
                               {place_id: poi.id})
                r.geometry.location = poi.point
                r.geometry.location_type = "ROOFTOP"
                delete r.geometry.bounds
                out.results.push(r)
            }
            if (road && !poi) {
                const r = make(TYPES.route, [...routeC, ...below(0)], [x - 1, y - 1, x + 1, y + 1])
                r.geometry.location = road.point
                r.geometry.location_type = "GEOMETRIC_CENTER"
                delete r.geometry.bounds   // the road's own extent: later
                out.results.push(r)
            }

            // premise
            // overlapping premises (rare): the smallest first
            for (const pr of this.premiseIndex.at(x, y).sort((a, b) => a.area - b.area)) {
                const c = {long_name: pr.name, short_name: pr.name, types: TYPES.premise}
                if (pr.approximate) c.approximate = true
                if (pr.ours) c.community = true
                out.results.push(make(TYPES.premise, [c, ...routeC, ...below(0)], pr.box))
            }
            // water body
            if (water) {
                const c = {long_name: water.name, short_name: water.name, types: TYPES.natural_feature}
                if (this.ours.has(water.name)) c.community = true
                out.results.push(make(TYPES.natural_feature, [c, ...(p.administrative_area_level_1 ? below(0) : [])],
                                      this.bounds.get("water|" + water.name)))
            } else if (!p.administrative_area_level_1) {
                // open water outside Leonida (no land mask, or the mask says land: still the piece's name)
                const name = p.natural_feature || "International waters"
                out.results.push(make(TYPES.natural_feature,
                                      [{long_name: name, short_name: name, types: TYPES.natural_feature},
                                       ...(p.country ? [this.component("country", p.country)] : [])], piece.box))
            }
            // the levels of the piece
            chain.forEach(([f, v], i) => {
                if (["colloquial_area", "postal_code", "natural_feature"].includes(f)) return   // below
                out.results.push(make(TYPES[f], below(i), this.bounds.get(this.key(f, v, p))))
            })
            // natural feature on land ("Big Pine, LE, USA"), colloquial area, postal code: own results with
            // the levels above them
            if (landFeature) {
                const c = {long_name: landFeature, short_name: landFeature, types: TYPES.natural_feature}
                if (this.ours.has(landFeature)) c.community = true
                const i = chain.findIndex(([f]) => f === "administrative_area_level_2")
                out.results.push(make(TYPES.natural_feature, [c, ...below(i)],
                                      this.bounds.get(this.key("natural_feature", landFeature, p))))
            }
            for (const f of ["postal_code", "colloquial_area"]) {
                const i = chain.findIndex(([g]) => g === f)
                if (i < 0) continue
                const rest = f === "postal_code"
                    ? [chain[i], ...chain.filter(([g]) => ["locality", "administrative_area_level_3"].includes(g)),
                       ...chain.slice(i + 1).filter(([g]) => g !== "colloquial_area" && g !== "natural_feature")]
                    : chain.slice(i)
                out.results.push(make(TYPES[f], rest.map(([g, v]) => this.component(g, v)),
                                      this.bounds.get(this.key(f, chain[i][1], p))))
            }
            // Google's order: most specific first (stable sort: premises by input order, water before
            // the natural feature on land)
            const rank = r => {
                const t = r.types[0]
                if (t === "natural_feature") return water && r.address_components[0].long_name === water.name ? 1 : 6
                return RANK[t]
            }
            out.results.sort((a, b) => rank(a) - rank(b))
            // no landmark or place here: the most specific result starts with the plus code (component
            // type plus_code; Google does the same for places without a street address)
            const top = out.results[0]
            if (plus && top && top.types[0] !== "point_of_interest") {
                top.address_components.unshift({long_name: plus, short_name: plus, types: TYPES.plus_code})
                top.formatted_address = this.format(top.address_components)
            }
            return out
        }

        getAddress(x, y) {
            const r = this.reverseGeocode(x, y).results
            return r.length ? r[0].formatted_address : null
        }
    }


    // ================================================================ routing (Google's Routes API)
    // A port of Leonida's route-worker.js: Dijkstra on the road graph (driving, walking), public
    // transport (bus, train, metro, ferry) with waits from the service hours, and paths across open
    // ground on the 10 m terrain grid (walking, swimming; buildings are blocked except the one the start
    // or the end point is in). Costs are real seconds; the clock (departure, schedules) is game time in
    // ms, which runs 12 times faster.
    const KMH_PER_MPH = 1.609344
    const SPEED = {default: 25 * KMH_PER_MPH, walk: 5 * KMH_PER_MPH, swim: 2.5 * KMH_PER_MPH,
                   boat: 25 * KMH_PER_MPH, boat_lane: 50 * KMH_PER_MPH,
                   bicycle: 10 * KMH_PER_MPH, bike_lane: 20 * KMH_PER_MPH}
    const GAME_MS_PER_REAL_SECOND = 1000 * 60 / 5
    const ROUTE_SKIP = new Set(["train_track", "bike_lane"])
    const NEIGHBORS = [[-1, -1, Math.SQRT2], [0, -1, 1], [1, -1, Math.SQRT2], [-1, 0, 1], [1, 0, 1],
                       [-1, 1, Math.SQRT2], [0, 1, 1], [1, 1, Math.SQRT2]]
    const WATER = 0, LAND = 1, BUILDING = 2

    // Leonida's clock: Florida (Miami), US Eastern time
    const ZONE = "America/New_York"
    const zoneFormat = new Intl.DateTimeFormat("en-US", {timeZone: ZONE, hourCycle: "h23", year: "numeric",
        month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric"})
    function zoneParts(ms) {   // epoch ms -> the wall clock in ZONE
        const p = {}
        for (const {type, value} of zoneFormat.formatToParts(new Date(ms))) p[type] = +value
        return {y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second}
    }
    function zoneMs(y, mo, d, minutes) {   // the wall clock in ZONE (day may overflow) -> epoch ms
        const wall = Date.UTC(y, mo - 1, d, 0, minutes)
        const offset = ms => { const p = zoneParts(ms); return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - ms + ms % 1000 }
        let t = wall - offset(wall)
        t = wall - offset(t)
        return t
    }

    class MinHeap {
        constructor() { this.items = [] }
        push(priority, value) {
            const item = [priority, value]
            let i = this.items.push(item) - 1
            while (i > 0) {
                const parent = (i - 1) >> 1
                if (this.items[parent][0] <= priority) break
                this.items[i] = this.items[parent]; i = parent
            }
            this.items[i] = item
        }
        pop() {
            if (!this.items.length) return null
            const first = this.items[0], last = this.items.pop()
            if (this.items.length) {
                let i = 0
                for (;;) {
                    const l = i * 2 + 1, r = l + 1
                    if (l >= this.items.length) break
                    const c = r < this.items.length && this.items[r][0] < this.items[l][0] ? r : l
                    if (this.items[c][0] >= last[0]) break
                    this.items[i] = this.items[c]; i = c
                }
                this.items[i] = last
            }
            return first
        }
    }
    const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1])
    const secondsFor = (meters, kmh) => meters * 3.6 / kmh

    class NoSurfaceRoute extends Error {}

    class Router {
        constructor(geo, routes, schedules, terrain, grid, aviation, vehicles) {
            this.vehicles = vehicles
            this.vehicleClocks = new Map()
            this.aviation = aviation
            this.geo = geo
            this.grid = {cells: terrain, w: grid.size[0], h: grid.size[1], x0: grid.origin[0], y0: grid.origin[1], size: grid.spacing}
            const R = routes.roads
            this.nodes = R.nodes.map(n => [n[0], n[1], n[2]])
            // the game marks highway ramps on their nodes (PNF_HighwayExitRoad, PNF_HighwaySlipRoad)
            const rampBits = ["PNF_HighwayExitRoad", "PNF_HighwaySlipRoad"].map(f => routes.node_flags.indexOf(f))
                .filter(b => b >= 0).reduce((m, b) => m | (1 << b), 0)
            const ramp = i => (R.nodes[i][3] & rampBits) !== 0
            this.names = routes.names
            const waterIndex = routes.node_flags.indexOf("PNF_WaterNode")
            const waterBit = waterIndex < 0 ? 0 : 1 << waterIndex
            this.waterLinks = []
            this.shippingCells = null
            this.boatGraph = null
            this.pavement = routes.pavement
            const bikeFlag = routes.node_flags.indexOf("PNF_HasBikeLane")
            const bikeBit = bikeFlag < 0 ? 0 : 1 << bikeFlag
            const blockedFlags = ["PNF_IsInInterior", "PNF_Elevated", "PNF_DrawBridge", "PNF_Bridge", "PNF_LowBridge", "PNF_InTunnel"]
                .map(flag => routes.node_flags.indexOf(flag)).filter(index => index >= 0)
            const bikeEdges = []
            this.terrainAccessBlocked = R.nodes.map(n => blockedFlags.some(bit => Math.floor(n[3] / 2 ** bit) % 2 === 1))
            this.bikeways = {nodes: this.nodes.slice(), edges: bikeEdges, blocked: this.terrainAccessBlocked}
            this.edges = []   // [a, b, class, oneway (0 both, 1 a->b, 2 b->a), speed km/h, name, ramp]
            // oneway is for routing: 0 also on one-way roads that the game's GPS may use both ways
            const gpsBothWays = new Set(R.gps_both_ways || [])
            for (const [way, [ids, cls, name, mph, fwd, back]] of R.ways.entries()) {
                const c = routes.classes[cls]
                if (c === "train_track") continue
                const oneway = gpsBothWays.has(way) ? 0 : fwd > 0 && back === 0 ? 1 : back > 0 && fwd === 0 ? 2 : 0
                for (let i = 1; i < ids.length; i++) {
                    const a = ids[i - 1], b = ids[i]
                    const shared = R.nodes[a][3] & R.nodes[b][3]
                    if (c === "bike_lane" || (shared & bikeBit)) {
                        if (!(shared & waterBit)) bikeEdges.push([a, b,
                            mph > 0 ? Math.min(SPEED.bike_lane, mph * KMH_PER_MPH) : SPEED.bike_lane,
                            this.names[name], c === "bike_lane" ? 0 : fwd > 0 && back === 0 ? 1 : back > 0 && fwd === 0 ? 2 : 0])
                    }
                    if (ROUTE_SKIP.has(c)) continue
                    if (shared & waterBit) this.waterLinks.push([a, b, oneway, name])
                    else this.edges.push([a, b, c, oneway, mph > 0 ? mph * KMH_PER_MPH : SPEED.default, name, ramp(a) && ramp(b)])
                }
            }
            // node lookup by position (10 m buckets)
            this.nodeBuckets = new Map()
            this.nodes.forEach((p, i) => {
                const k = Math.floor(p[0] / 10) + "," + Math.floor(p[1] / 10)
                if (!this.nodeBuckets.has(k)) this.nodeBuckets.set(k, [])
                this.nodeBuckets.get(k).push(i)
            })
            this.schedules = schedules
            this.prepareFerries()
            const noGpsIndex = routes.node_flags.indexOf("PNF_NoGps")
            const noGpsBit = noGpsIndex < 0 ? 0 : 1 << noGpsIndex
            const noGps = R.nodes.map(n => (n[3] & noGpsBit) !== 0)
            this.drive = this.buildDrive(noGps)
            this.driveGoals = this.buildGoals(this.drive)
            this.walk = null   // built on the first walking / transit request
        }

        nodeAt(point, maxMeters) {
            let best = -1, bd = (maxMeters || 1) ** 2
            const gx = Math.floor(point[0] / 10), gy = Math.floor(point[1] / 10)
            for (let i = gx - 1; i <= gx + 1; i++) for (let j = gy - 1; j <= gy + 1; j++)
                for (const n of this.nodeBuckets.get(i + "," + j) || []) {
                    const d = (this.nodes[n][0] - point[0]) ** 2 + (this.nodes[n][1] - point[1]) ** 2
                    if (d < bd) { bd = d; best = n }
                }
            return best
        }

        // walking speed depends on the slope (as Leonida): uphill slower, downhill a little slower
        elevation(p) {
            return p[2] !== undefined && p[2] !== null ? p[2] : Math.max(0, this.geo.elevationAt(p[0], p[1]) || 0)
        }
        walkSeconds(a, b, horizontal, baseSpeed = SPEED.walk) {
            horizontal = horizontal === undefined ? dist(a, b) : horizontal
            if (horizontal < 0.01) return 0
            const dz = this.elevation(b) - this.elevation(a)
            const angle = Math.atan2(Math.abs(dz), horizontal)
            const penalty = dz > 0 ? 1 : dz < 0 ? 0.5 : 0
            const speed = baseSpeed * Math.max(0, 1 - penalty * angle / (Math.PI / 2))
            return speed < 0.001 ? Infinity : secondsFor(Math.hypot(horizontal, dz), speed)
        }
        modeSeconds(mode, a, b, meters) {
            return mode === "walk" || mode === "bicycle" ? this.walkSeconds(a, b, meters, SPEED[mode])
                : secondsFor(meters === undefined ? dist(a, b) : meters, SPEED[mode])
        }

        prepareFerries() {
            this.ferries = (this.schedules.ferries || []).map(f => {
                const terminals = f.terminals.map(t => {
                    const road = this.nodeAt(t.road, 2)
                    if (road < 0) throw new Error(`gtageolib: no road node at the ferry access of ${t.name}`)
                    return {name: t.name, road, dock: this.nodes.push([t.dock[0], t.dock[1], t.dock[2]]) - 1}
                })
                let meters = 0
                for (let i = 1; i < f.points.length; i++) meters += dist(f.points[i - 1], f.points[i])
                return {...f, terminals, meters}
            })
        }
        addFerryLinks(links, accessSpeed) {
            for (const f of this.ferries) {
                for (const {road, dock} of f.terminals) {
                    const m = dist(this.nodes[road], this.nodes[dock]), s = secondsFor(m, accessSpeed)
                    links[road].push([dock, -1, s, {kind: "ferry-access", meters: m}])
                    links[dock].push([road, -1, s, {kind: "ferry-access", meters: m}])
                }
                const [a, b] = f.terminals.map(t => t.dock)
                const legacySeconds = secondsFor(f.meters, f.speed_kmh)
                const crossings = f.crossings || [{points: f.points, seconds: legacySeconds},
                    {points: f.points.slice().reverse(), seconds: legacySeconds}]
                crossings.forEach(({points, seconds}, i) => {
                    const meters = points.slice(1).reduce((sum, p, k) => sum + dist(points[k], p), 0)
                    const terminals = i ? f.terminals.slice().reverse() : f.terminals
                    links[i ? b : a].push([i ? a : b, -1, seconds,
                        {kind: "ferry", ferry: {...f, terminals}, meters, points}])
                })
            }
        }

        buildDrive(noGps) {
            const links = Array.from({length: this.nodes.length}, () => [])
            this.edges.forEach((e, i) => {
                const [a, b, , oneway, kmh] = e
                if (noGps[a] || noGps[b]) return
                const s = secondsFor(dist(this.nodes[a], this.nodes[b]), kmh)
                if (oneway !== 2) links[a].push([b, i, s])
                if (oneway !== 1) links[b].push([a, i, s])
            })
            this.addFerryLinks(links, SPEED.default)
            return links
        }
        buildWalk() {
            const links = Array.from({length: this.nodes.length}, () => [])
            this.edges.forEach((e, i) => {
                const [a, b, cls, , , , isRamp] = e
                if (cls === "highway" || isRamp) return   // no walking on highways and their ramps
                const pa = this.nodes[a], pb = this.nodes[b], m = dist(pa, pb)
                links[a].push([b, i, this.walkSeconds(pa, pb, m)])
                links[b].push([a, i, this.walkSeconds(pb, pa, m)])
            })
            this.addFerryLinks(links, SPEED.walk)
            this.addTransit(links)
            return links
        }
        addTransit(links) {
            for (const [lineIndex, line] of this.schedules.lines.entries()) {
                const run = {...line, mode: line.metro ? "metro" : line.mode}
                const factor = !run.service && run.mode === "bus" ? (run.overland ? 0.75 : 0.5) : 1
                const first = links.length
                const stopNode = run.calls.map(c => this.nodeAt(c.stop, 1))
                const platNode = run.calls.map((c, i) => c.platform ? this.nodeAt(c.platform, 1) : stopNode[i])
                if (stopNode.includes(-1) || platNode.includes(-1)) throw new Error(`gtageolib: a stop of ${run.name} is off the road graph`)
                const dwell = run.dwell_seconds || 0
                const count = run.calls.length
                const departureOffset = dwell ? count : 0
                const model = this.vehicles?.lines[lineIndex]
                if (model && (model.name !== run.name || model.departureOffsets.length !== count
                    || dist(model.firstStop, run.calls[0].platform || run.calls[0].stop) > 0.01)) {
                    throw new Error(`gtageolib: transit vehicle data does not match the stops of ${run.name}`)
                }
                if (!model) for (let i = 0; i < count + departureOffset; i++) { links.push([]); this.nodes.push(null) }
                run.calls.forEach((call, i) => {
                    const arrival = first + i, departure = arrival + departureOffset, next = (i + 1) % count
                    if (model) {
                        const board = {model, stop: i}
                        for (let offset = 1; offset < count; offset++) {
                            const target = (i + offset) % count
                            const ride = model.departureOffsets[target] - model.departureOffsets[i] - dwell
                                + (target < i ? model.lapSeconds : 0)
                            links[platNode[i]].push([platNode[target], -1, ride,
                                {kind: "scheduledRide", run, board, platform: platNode, arrival: target}])
                        }
                    } else {
                        links[platNode[i]].push([departure, -1, 0, {run, kind: "board"}])
                        links[arrival].push([platNode[i], -1, 0, {run, kind: "alight"}])
                        if (dwell) links[arrival].push([departure, -1, dwell, {run, kind: "dwell"}])
                        links[departure].push([first + next, -1, call.ride.seconds / factor,
                            {run, kind: "ride", call, next: run.calls[next], from: platNode[i], to: platNode[next]}])
                    }
                    if (call.platform && stopNode[i] !== platNode[i]) {
                        const [za, zb] = call.access_z || []
                        const a = [...this.nodes[stopNode[i]].slice(0, 2), za], b = [...this.nodes[platNode[i]].slice(0, 2), zb]
                        const access = {run, kind: "access", meters: call.access_m}
                        links[stopNode[i]].push([platNode[i], -1, this.walkSeconds(a, b), access])
                        links[platNode[i]].push([stopNode[i], -1, this.walkSeconds(b, a), access])
                    }
                })
            }
        }

        // Convert the selected local game minute to real time since the reproducible 10 AM start.
        vehicleClock(date, minute) {
            if (!this.vehicles) return null
            let clock = this.vehicleClocks.get(date)
            if (!clock) {
                const profile = this.geo.gameClock.days.find(day => day.id === date)
                const rates = profile.north && profile.boundaryY <= 0 ? profile.north : profile.south
                clock = [0]
                for (let i = 0; i < rates.length; i++) clock.push(clock[i] + rates[(this.vehicles.startMinute + i) % rates.length])
                this.vehicleClocks.set(date, clock)
            }
            const relative = minute - this.vehicles.startMinute
            const elapsed = relative < 0 ? relative + 1440 : relative
            const whole = Math.floor(elapsed), index = whole % 1440
            return (Math.floor(whole / 1440) * clock[1440] + clock[index]
                + (elapsed - whole) * (clock[index + 1] - clock[index])) / 1000
        }

        // A vehicle can board us at its next stop departure, provided the same
        // vehicle remains in service until the selected alighting stop.
        scheduledDepartures(board, date, now) {
            const {model, stop} = board
            const candidates = []
            const lap = model.lapSeconds, atStop = model.departureOffsets[stop]
            for (const [appears, retires, phase] of model.lives[date]) {
                if (retires < now) continue
                const first = Math.max(now, appears)
                const cycle = Math.ceil((first + phase - atStop - 1e-8) / lap)
                const departure = atStop + cycle * lap - phase
                if (departure <= retires) candidates.push([departure, retires])
            }
            return candidates.sort((a, b) => a[0] - b[0])
        }

        scheduledRideStep(arc, seconds) {
            const [, , ride, {run, platform, board, arrival}] = arc
            const count = run.calls.length
            const from = board.stop
            const points = [this.nodes[platform[from]].slice(0, 2)], calls = []
            let meters = 0
            for (let stop = from; stop !== arrival; stop = (stop + 1) % count) {
                const next = (stop + 1) % count, call = run.calls[next]
                const end = this.nodes[platform[next]].slice(0, 2)
                points.push(...run.calls[stop].ride.points, end)
                calls.push({name: call.station || call.name || "", location: xy(end)})
                meters += run.calls[stop].ride.meters
            }
            return {mode: run.mode, name: run.name, line: run, stops: calls.length, meters, seconds: ride,
                wait: Math.max(0, seconds - ride), start: points[0], end: points.at(-1), points,
                fromCall: run.calls[from], toCall: run.calls[arrival], calls}
        }

        // wait (real seconds) for a line without vehicle simulation at game time `time` (ms): half a headway, as Leonida
        boardingWait(run, time) {
            const S = this.schedules.service
            const metro = run.mode === "metro"
            const airport = run.name === S.airport_line
            const mult = metro ? S.multiplier.metro : run.mode === "bus" && !run.overland ? S.multiplier["city bus"] : S.multiplier.other
            // the service hours are Leonida's (Florida's) local time
            const today = zoneParts(time)
            let earliest = Infinity
            for (let k = 0; k < 2; k++) {
                const date = new Date(Date.UTC(today.y, today.mo - 1, today.d + k))
                const [y, mo, d] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()]
                if (run.service) {
                    for (const [from, to, vehicles, headway] of run.service) {
                        if (!vehicles || time >= zoneMs(y, mo, d, to * 60)) continue
                        const boarding = Math.max(time, zoneMs(y, mo, d, from * 60)) + headway / 2 * GAME_MS_PER_REAL_SECOND
                        earliest = Math.min(earliest, boarding)
                    }
                    continue
                }
                const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6
                const periods = (weekend ? S.weekend : S.weekday).slice()
                if (!metro) periods.unshift(...S.night)
                const midnight = zoneMs(y, mo, d + 1, 0)
                for (const [from, to, airportMin, otherMin] of periods) {
                    const opens = zoneMs(y, mo, d, from * 60), closes = zoneMs(y, mo, d, to * 60)
                    if (time >= closes) continue
                    const boarding = Math.max(opens, time) + (airport ? airportMin : otherMin) * 30000 * mult
                    if (!metro || boarding < midnight) earliest = Math.min(earliest, boarding)
                }
            }
            return (earliest - time) / GAME_MS_PER_REAL_SECOND
        }

        shortestPath(start, end, links, modes, departure, accessSeconds = 0) {
            const n = links.length
            const cost = new Float64Array(n).fill(Infinity)
            const prevNode = new Int32Array(n).fill(-1), prevArc = new Array(n)
            const q = new MinHeap()
            cost[start] = 0; q.push(0, start)
            while (q.items.length) {
                const [c, node] = q.pop()
                if (c !== cost[node]) continue
                if (node === end) break
                let boards
                for (const arc of links[node]) {
                    const [next, , s, tr] = arc
                    if (tr && tr.run && !modes[tr.run.mode]) continue
                    if (tr && (tr.kind === "ferry" || tr.kind === "ferry-access") && !modes.ferry) continue
                    const boarding = tr && tr.kind === "board" ? tr.run : null
                    if (c + s >= cost[next]) continue
                    let wait = boarding ? this.boardingWait(boarding, departure + c * GAME_MS_PER_REAL_SECOND) : 0
                    if (tr?.kind === "scheduledRide") {
                        if (modes.vehicleElapsed == null) continue
                        const now = modes.vehicleElapsed + accessSeconds + c
                        boards ??= new Map()
                        if (!boards.has(tr.board)) boards.set(tr.board, this.scheduledDepartures(tr.board, modes.vehicleDate, now))
                        const vehicle = boards.get(tr.board).find(([leaves, retires]) => leaves + s <= retires + 1e-8)
                        if (!vehicle) continue
                        wait = Math.max(0, vehicle[0] - now)
                    }
                    const cand = c + s + wait
                    if (cand >= cost[next]) continue
                    cost[next] = cand; prevNode[next] = node; prevArc[next] = arc
                    q.push(cand, next)
                }
            }
            if (!Number.isFinite(cost[end])) return null
            const nodes = [end], arcs = []
            for (let cur = end; cur !== start; cur = prevNode[cur]) {
                const p = prevNode[cur]
                arcs.push({arc: prevArc[cur], seconds: cost[cur] - cost[p]}); nodes.push(p)
            }
            nodes.reverse(); arcs.reverse()
            return {nodes, arcs, seconds: cost[end]}
        }

        // largest strongly connected component: the nodes a path across open ground may join
        buildGoals(links, landAccess = true) {
            const count = this.nodes.length, n = Math.min(count, links.length)
            const reverse = Array.from({length: n}, () => [])
            for (let a = 0; a < n; a++) for (const [b] of links[a]) if (b < n) reverse[b].push(a)
            const visited = new Uint8Array(n), order = []
            for (let root = 0; root < n; root++) {
                if (visited[root] || (!links[root].length && !reverse[root].length)) continue
                visited[root] = 1
                const stack = [[root, 0]]
                while (stack.length) {
                    const fr = stack[stack.length - 1], nb = links[fr[0]]
                    if (fr[1] < nb.length) {
                        const next = nb[fr[1]++][0]
                        if (next < n && !visited[next]) { visited[next] = 1; stack.push([next, 0]) }
                    } else { order.push(fr[0]); stack.pop() }
                }
            }
            const assigned = new Uint8Array(n)
            let largest = []
            for (let i = order.length - 1; i >= 0; i--) {
                const root = order[i]
                if (assigned[root]) continue
                assigned[root] = 1
                const comp = [], stack = [root]
                while (stack.length) {
                    const node = stack.pop(); comp.push(node)
                    for (const next of reverse[node]) if (!assigned[next]) { assigned[next] = 1; stack.push(next) }
                }
                if (comp.length > largest.length) largest = comp
            }
            const docks = new Set(this.ferries.flatMap(f => f.terminals.map(t => t.dock)))
            const goals = new Map()
            for (const node of largest) {
                if (docks.has(node) || !this.nodes[node] || (landAccess && this.terrainAccessBlocked[node])) continue
                const cell = this.cellFor(this.nodes[node])
                if (!goals.has(cell)) goals.set(cell, [])
                goals.get(cell).push(node)
            }
            return goals
        }

        // ------------------------------------------------ the 10 m grid
        cellFor(p) {
            const G = this.grid
            const c = Math.max(0, Math.min(G.w - 1, Math.floor((p[0] - G.x0) / G.size)))
            const r = Math.max(0, Math.min(G.h - 1, Math.floor((G.y0 - p[1]) / G.size)))
            return r * G.w + c
        }
        center(cell) {
            const G = this.grid, r = Math.floor(cell / G.w), c = cell - r * G.w
            return [G.x0 + (c + 0.5) * G.size, G.y0 - (r + 0.5) * G.size]
        }
        shippingGrid() {
            if (this.shippingCells) return this.shippingCells
            const G = this.grid
            this.shippingCells = new Uint8Array(G.cells.length)
            for (const [a, b] of this.waterLinks) {
                const p = this.nodes[a], q = this.nodes[b]
                const count = Math.max(1, Math.ceil(2 * dist(p, q) / G.size))
                for (let i = 0; i <= count; i++) {
                    const x = p[0] + (q[0] - p[0]) * i / count, y = p[1] + (q[1] - p[1]) * i / count
                    if (x < G.x0 || x >= G.x0 + G.w * G.size || y <= G.y0 - G.h * G.size || y > G.y0) continue
                    const cell = this.cellFor([x, y])
                    if (G.cells[cell] === WATER) this.shippingCells[cell] = 1
                }
            }
            return this.shippingCells
        }
        boatNetwork() {
            if (!this.boatGraph) {
                const links = Array.from({length: this.nodes.length}, () => [])
                for (const [a, b, oneway, name] of this.waterLinks) {
                    const seconds = secondsFor(dist(this.nodes[a], this.nodes[b]), SPEED.boat_lane)
                    if (oneway !== 2) links[a].push([b, name, seconds])
                    if (oneway !== 1) links[b].push([a, name, seconds])
                }
                const goals = this.buildGoals(links, false)
                for (const cell of goals.keys()) if (this.grid.cells[cell] !== WATER) goals.delete(cell)
                this.boatGraph = {links, goals}
            }
            return this.boatGraph
        }
        cellMode(cell, boat) {
            if (this.grid.cells[cell] !== WATER) return "walk"
            if (!boat) return "swim"
            return boat[cell] ? "boat_lane" : "boat"
        }
        // the building cells connected to the start / end cell may be crossed (leaving or entering that
        // building); all other building cells are blocked
        openBuildings(...cells) {
            const G = this.grid, open = new Set()
            for (const start of cells) {
                if (G.cells[start] !== BUILDING || open.has(start)) continue
                const stack = [start]; open.add(start)
                while (stack.length) {
                    const cell = stack.pop(), r = Math.floor(cell / G.w), c = cell - r * G.w
                    for (const [dx, dy] of NEIGHBORS) {
                        const nc = c + dx, nr = r + dy
                        if (nc < 0 || nc >= G.w || nr < 0 || nr >= G.h) continue
                        const next = nr * G.w + nc
                        if (G.cells[next] === BUILDING && !open.has(next)) { open.add(next); stack.push(next) }
                    }
                }
            }
            return open
        }
        passable(cell, open) { return this.grid.cells[cell] !== BUILDING || open.has(cell) }
        edgeSeconds(a, b, meters, boat) {
            const pa = this.center(a), pb = this.center(b), ma = this.cellMode(a, boat), mb = this.cellMode(b, boat)
            if (ma === mb) return this.modeSeconds(ma, pa, pb, meters)
            const mid = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2]
            return this.modeSeconds(ma, pa, mid, meters / 2) + this.modeSeconds(mb, mid, pb, meters / 2) + boatTransferSeconds(ma, mb, boat)
        }
        nearestLand(point) {
            const G = this.grid
            let best = -1, bd = Infinity
            for (let i = 0; i < G.cells.length; i++) {
                if (G.cells[i] !== LAND) continue
                const p = this.center(i), d = (p[0] - point[0]) ** 2 + (p[1] - point[1]) ** 2
                if (d < bd) { bd = d; best = i }
            }
            return best
        }
        // steps along grid cells, switching between land and water modes at cell borders
        cellSteps(steps, cells, from, to, boat) {
            let prior = from, priorCell = cells[0]
            const pts = [from]
            for (const cell of cells) {
                const p = this.center(cell), m = dist(prior, p), ma = this.cellMode(priorCell, boat), mb = this.cellMode(cell, boat)
                if (ma === mb) addStep(steps, ma, "", m, this.modeSeconds(ma, prior, p, m), prior, p)
                else {
                    const mid = [(prior[0] + p[0]) / 2, (prior[1] + p[1]) / 2]
                    addStep(steps, ma, "", m / 2, this.modeSeconds(ma, prior, mid, m / 2), prior, mid)
                    addStep(steps, mb, "", m / 2, this.modeSeconds(mb, mid, p, m / 2) + boatTransferSeconds(ma, mb, boat), mid, p)
                }
                if (m > 0.01) pts.push(p)
                prior = p; priorCell = cell
            }
            const last = cells[cells.length - 1], mode = this.cellMode(last, boat), m = dist(prior, to)
            addStep(steps, mode, "", m, this.modeSeconds(mode, prior, to, m), prior, to)
            return pts
        }
        // Some interiors rasterize as a small land pocket surrounded by their own building.
        // On failed access, only open a footprint that encloses the whole reachable pocket.
        enclosingBuilding(closed, open) {
            const G = this.grid, walls = new Set()
            for (let cell = 0; cell < closed.length; cell++) {
                if (!closed[cell]) continue
                const r = Math.floor(cell / G.w), c = cell % G.w
                if (G.cells[cell] !== LAND || r === 0 || c === 0 || r === G.h - 1 || c === G.w - 1) return null
                for (const [dx, dy] of NEIGHBORS) {
                    const next = cell + dy * G.w + dx
                    if (closed[next]) continue
                    if (this.passable(next, open)) return null
                    walls.add(next)
                }
            }
            if (!walls.size) return null
            const footprint = this.openBuildings(walls.values().next().value)
            return [...walls].every(cell => footprint.has(cell)) ? footprint : null
        }
        // from a point across open ground to the nearest (in time) node of the network
        connector(point, goals, open, boat, retryEnclosed = true, waterAccess = false, limit = Infinity) {
            const G = this.grid, total = G.w * G.h
            const startCell = this.cellFor(point)   // in water: swims (Leonida jumped to the nearest land cell)
            const cost = new Float64Array(total).fill(Infinity), prev = new Int32Array(total).fill(-1)
            const closed = new Uint8Array(total), q = new MinHeap()
            cost[startCell] = 0; q.push(0, startCell)
            let goalCell = -1, goalNode = -1, goalCost = limit
            while (q.items.length) {
                const [c, cell] = q.pop()
                if (closed[cell] || c !== cost[cell]) continue
                if (c >= goalCost) break
                closed[cell] = 1
                const ctr = this.center(cell), mode = this.cellMode(cell, boat)
                for (const node of goals.get(cell) || []) {
                    const cand = c + this.modeSeconds(mode, ctr, this.nodes[node])
                    if (cand < goalCost) { goalCost = cand; goalCell = cell; goalNode = node }
                }
                const r = Math.floor(cell / G.w), col = cell - r * G.w
                const onWater = waterAccess && G.cells[cell] === WATER
                for (const [dx, dy, f] of NEIGHBORS) {
                    const nc = col + dx, nr = r + dy
                    if (nc < 0 || nc >= G.w || nr < 0 || nr >= G.h) continue
                    const next = nr * G.w + nc
                    if (closed[next] || !this.passable(next, open) || (onWater && G.cells[next] !== WATER)) continue
                    const cand = c + this.edgeSeconds(cell, next, f * G.size, boat)
                    if (cand >= cost[next]) continue
                    cost[next] = cand; prev[next] = cell; q.push(cand, next)
                }
            }
            if (goalNode < 0) {
                if (retryEnclosed && goals.size && G.cells[startCell] === LAND) {
                    const footprint = this.enclosingBuilding(closed, open)
                    if (footprint) return this.connector(point, goals, new Set([...open, ...footprint]), boat, false, waterAccess, limit)
                }
                if (boat) return null
                throw new NoSurfaceRoute("gtageolib: no road can be reached from this place")
            }
            const cells = [goalCell]
            while (cells[cells.length - 1] !== startCell) cells.push(prev[cells[cells.length - 1]])
            cells.reverse()
            const steps = []
            const first = this.center(startCell), m0 = dist(point, first), mode0 = this.cellMode(startCell, boat)
            addStep(steps, mode0, "", m0, this.modeSeconds(mode0, point, first, m0), point, first)
            this.cellSteps(steps, cells, first, this.nodes[goalNode], boat)
            return {node: goalNode, steps, open}
        }
        directPath(a, b, open, boat, optional = false) {
            const G = this.grid, total = G.w * G.h, start = this.cellFor(a), goal = this.cellFor(b)
            const cost = new Float64Array(total).fill(Infinity), prev = new Int32Array(total).fill(-1)
            const closed = new Uint8Array(total), q = new MinHeap()
            const gr = Math.floor(goal / G.w), gc = goal - gr * G.w, perMeter = secondsFor(1, boat ? SPEED.boat_lane : SPEED.walk)
            cost[start] = 0; q.push(0, start)
            while (q.items.length) {
                const [, cell] = q.pop()
                if (closed[cell]) continue
                if (cell === goal) break
                closed[cell] = 1
                const c = cost[cell], r = Math.floor(cell / G.w), col = cell - r * G.w
                for (const [dx, dy, f] of NEIGHBORS) {
                    const nc = col + dx, nr = r + dy
                    if (nc < 0 || nc >= G.w || nr < 0 || nr >= G.h) continue
                    const next = nr * G.w + nc
                    if (closed[next] || !this.passable(next, open)) continue
                    const cand = c + this.edgeSeconds(cell, next, f * G.size, boat)
                    if (cand >= cost[next]) continue
                    cost[next] = cand; prev[next] = cell
                    q.push(cand + Math.hypot(nc - gc, nr - gr) * G.size * perMeter, next)
                }
            }
            if (!Number.isFinite(cost[goal])) {
                if (optional) return null
                throw new NoSurfaceRoute("gtageolib: no path across open ground connects these places")
            }
            const cells = [goal]
            while (cells[cells.length - 1] !== start) cells.push(prev[cells[cells.length - 1]])
            cells.reverse()
            const steps = []
            this.cellSteps(steps, cells, a, b, boat)
            return steps
        }

        // ------------------------------------------------ one leg
        roadLeg(a, b, roadMode, modes, departure, mainland = false) {
            const open = this.openBuildings(this.cellFor(a), this.cellFor(b))
            if (roadMode === "walk" && !this.walk) { this.walk = this.buildWalk(); this.walkGoals = this.buildGoals(this.walk) }
            const links = roadMode === "drive" ? this.drive : this.walk
            let goals = roadMode === "drive" ? this.driveGoals : this.walkGoals
            if (mainland) {
                this.mainlandGoals ??= this.buildGoals(this.drive.map(arcs => arcs.filter(arc => !arc[3])))
                goals = this.mainlandGoals
            }
            const sc = this.connector(a, goals, open, modes.boat)
            if (!sc) return null
            const access = sc.steps.reduce((s, x) => s + x.meters, 0)
            if (dist(a, b) < access) return this.directPath(a, b, sc.open, modes.boat, Boolean(modes.boat))
            const ec = this.connector(b, goals, open, modes.boat)
            if (!ec) return null
            const accessSeconds = sc.steps.reduce((s, x) => s + x.seconds, 0)
            const path = this.shortestPath(sc.node, ec.node, links, modes, departure + accessSeconds * GAME_MS_PER_REAL_SECOND, accessSeconds)
            // Ferry links can join otherwise disconnected road networks. Try local roads first.
            if (!path && roadMode === "drive" && !modes.ferry && !mainland && this.ferries.length)
                return this.roadLeg(a, b, roadMode, modes, departure, true)
            if (!path) return null
            const steps = sc.steps.map(s => ({...s, points: s.points.slice()}))
            let ride = null, waitBefore = 0
            path.arcs.forEach(({arc, seconds}, i) => {
                const [, edge, s, tr] = arc
                if (tr?.kind === "scheduledRide") {
                    steps.push(this.scheduledRideStep(arc, seconds))
                    return
                }
                if (tr && tr.kind === "ferry") {
                    steps.push({mode: "ferry", name: tr.ferry.name, line: tr.ferry, meters: tr.meters, seconds: s, wait: seconds - s,
                                points: tr.points, start: tr.points[0], end: tr.points[tr.points.length - 1], stops: 1})
                    return
                }
                if (tr && tr.kind === "board") { waitBefore = seconds; ride = null; return }
                if (tr && tr.kind === "alight") return
                if (tr && tr.kind === "dwell") { ride.seconds += seconds; return }
                if (tr && tr.kind === "ride") {
                    const pts = [this.nodes[tr.from].slice(0, 2), ...tr.call.ride.points, this.nodes[tr.to].slice(0, 2)]
                    if (!ride) {
                        ride = {mode: tr.run.mode, name: tr.run.name, line: tr.run, stops: 0, meters: 0, seconds: 0, wait: waitBefore,
                                start: pts[0], points: [], fromCall: tr.call, calls: []}
                        steps.push(ride)
                    }
                    ride.stops += 1; ride.meters += tr.call.ride.meters; ride.seconds += seconds
                    ride.end = pts[pts.length - 1]; ride.toCall = tr.next
                    ride.calls.push({name: tr.next.station || tr.next.name || "", location: xy(ride.end)})
                    ride.points.push(...(ride.points.length ? pts.slice(1) : pts))
                    return
                }
                const from = this.nodes[path.nodes[i]], to = this.nodes[path.nodes[i + 1]]
                if (tr) {
                    if (tr.meters >= 0.01) steps.push({mode: tr.kind === "ferry-access" ? roadMode : "walk", name: "", meters: tr.meters,
                        seconds, start: from, end: to, points: [from, to], separate: true})
                    return
                }
                const e = this.edges[edge]
                const previousEdge = i > 0 ? this.edges[path.arcs[i - 1].arc[1]] : null
                const turn = roadMode === "drive" && !e[5] && previousEdge && !previousEdge[5]
                    && isManeuver(this.nodes[path.nodes[i - 1]], from, to)
                addStep(steps, roadMode, e[5] ? this.names[e[5]] : "", dist(from, to), seconds, from, to, undefined, turn)
            })
            for (const s of ec.steps.slice().reverse())
                addStep(steps, s.mode, s.name, s.meters, s.seconds, s.end, s.start, s.points.slice().reverse())
            return steps
        }

        boatLeg(a, b, boat, limit) {
            const {links, goals} = this.boatNetwork()
            if (!goals.size) return null
            const open = this.openBuildings(this.cellFor(a), this.cellFor(b))
            const start = this.connector(a, goals, open, boat, true, true, limit)
            if (!start) return null
            const end = this.connector(b, goals, open, boat, true, true, limit - routeSeconds(start.steps))
            if (!end) return null
            const path = this.shortestPath(start.node, end.node, links, {}, 0)
            if (!path) return null
            const steps = start.steps
            path.arcs.forEach(({arc}, i) => {
                const p = this.nodes[path.nodes[i]], q = this.nodes[path.nodes[i + 1]]
                addStep(steps, "boat", this.names[arc[1]], dist(p, q), arc[2], p, q)
            })
            for (const s of end.steps.reverse()) {
                addStep(steps, s.mode, "", s.meters, s.seconds, s.end, s.start, s.points.slice().reverse())
            }
            return steps
        }

        networkLeg(a, b, modes, departure) {
            if (!modes.car) return this.roadLeg(a, b, "walk", modes, departure)
            const driving = this.roadLeg(a, b, "drive", modes, departure)
            if (modes.bus || modes.train || modes.metro) {
                const walking = this.roadLeg(a, b, "walk", modes, departure)
                if (walking && walking.some(s => s.stops) && (!driving || routeSeconds(walking) < routeSeconds(driving))) return walking
            }
            return driving
        }

        activeNetwork(bicycle) {
            const key = bicycle ? "bicycleNetwork" : "pavementNetwork"
            if (this[key]) return this[key]
            const network = bicycle ? this.bikeways : this.pavement
            const links = Array.from({length: network.nodes.length}, () => [])
            const cells = new Map(), access = new Map()
            const link = (a, b, speed, name) => {
                const p = network.nodes[a], q = network.nodes[b], meters = dist(p, q)
                const seconds = secondsFor(meters, bicycle ? speed : SPEED.walk)
                links[a].push([b, seconds, name])
            }
            if (bicycle) {
                for (const [a, b, speed, name, oneway] of network.edges) {
                    if (oneway !== 2) link(a, b, speed, name)
                    if (oneway !== 1) link(b, a, speed, name)
                }
            } else {
                for (const ids of network.ways) for (let i = 1; i < ids.length; i++) {
                    const a = ids[i - 1], b = ids[i]
                    link(a, b, 0, ""); link(b, a, 0, "")
                }
            }
            links.forEach((edges, id) => {
                if (!edges.length || network.blocked?.[id]) return
                const point = network.nodes[id], cell = this.cellFor(point)
                const center = this.center(cell)
                if (this.grid.cells[cell] !== LAND || Math.abs(point[2] - this.elevation(center)) > 5) return
                if (!cells.has(cell)) cells.set(cell, [])
                cells.get(cell).push(id)
                access.set(id, cell)
            })
            return this[key] = {nodes: network.nodes, links, cells, access}
        }

        // Search the terrain and active-travel graph together. Indexed graph vertices
        // stay separate from terrain cells so stacked paths do not connect by accident.
        activeLeg(a, b, bicycle, limit) {
            const G = this.grid, count = G.cells.length
            const start = this.cellFor(a), goal = this.cellFor(b)
            if (bicycle && (G.cells[start] === WATER || G.cells[goal] === WATER)) return null
            const mode = bicycle ? "bicycle" : "walk"
            const estimateSpeed = bicycle ? SPEED.bike_lane : SPEED.walk
            if (secondsFor(dist(a, b), estimateSpeed) >= limit) return null
            const graph = this.activeNetwork(bicycle)
            const opened = this.openBuildings(start, goal)
            const goalPoint = this.center(goal), perMeter = secondsFor(1, estimateSpeed)
            const passable = cell => this.passable(cell, opened) && (!bicycle || G.cells[cell] !== WATER)
            const position = id => id < count ? this.center(id) : graph.nodes[id - count]
            const groundMode = cell => G.cells[cell] === WATER ? "swim" : mode
            const cost = new Float64Array(count + graph.nodes.length).fill(Infinity)
            const prev = new Int32Array(cost.length).fill(-1)
            const names = new Map(), closed = new Uint8Array(cost.length), queue = new MinHeap()
            const first = this.modeSeconds(groundMode(start), a, this.center(start))
            const last = this.modeSeconds(groundMode(goal), goalPoint, b)
            cost[start] = first
            queue.push(first + dist(this.center(start), goalPoint) * perMeter, start)
            const relax = (id, next, seconds, name = "") => {
                if (closed[next]) return
                const candidate = cost[id] + seconds
                if (candidate >= cost[next]) return
                const score = candidate + dist(position(next), goalPoint) * perMeter + last
                if (score >= limit) return
                cost[next] = candidate
                prev[next] = id
                if (name) names.set(next, name)
                else names.delete(next)
                queue.push(score, next)
            }
            while (queue.items.length) {
                const [, id] = queue.pop()
                if (closed[id]) continue
                if (id === goal) break
                closed[id] = 1
                if (id >= count) {
                    const node = id - count, cell = graph.access.get(node)
                    for (const [next, seconds, name] of graph.links[node]) relax(id, count + next, seconds, name)
                    if (cell !== undefined) relax(id, cell, this.modeSeconds(mode, graph.nodes[node], this.center(cell)))
                    continue
                }
                const row = Math.floor(id / G.w), col = id % G.w, point = this.center(id)
                for (const [dx, dy, factor] of NEIGHBORS) {
                    const r = row + dy, c = col + dx, next = r * G.w + c
                    if (r < 0 || r >= G.h || c < 0 || c >= G.w || closed[next] || !passable(next)) continue
                    relax(id, next, bicycle ? this.modeSeconds(mode, point, this.center(next), factor * G.size)
                        : this.edgeSeconds(id, next, factor * G.size, null))
                }
                for (const node of graph.cells.get(id) || []) {
                    relax(id, count + node, this.modeSeconds(mode, point, graph.nodes[node]))
                }
            }
            if (!Number.isFinite(cost[goal])) return null
            const chain = [goal], steps = []
            while (chain.at(-1) !== start) chain.push(prev[chain.at(-1)])
            chain.reverse()
            if (chain.length === 1) {
                addStep(steps, groundMode(start), "", dist(a, b), this.modeSeconds(groundMode(start), a, b), a, b)
                return steps
            }
            addStep(steps, groundMode(start), "", dist(a, position(start)), first, a, position(start))
            for (let i = 1; i < chain.length; i++) {
                const from = chain[i - 1], to = chain[i], p = position(from), q = position(to)
                if (!bicycle && from < count && to < count && groundMode(from) !== groundMode(to)) {
                    const mid = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], half = dist(p, q) / 2
                    addStep(steps, groundMode(from), "", half, this.modeSeconds(groundMode(from), p, mid), p, mid)
                    addStep(steps, groundMode(to), "", half, this.modeSeconds(groundMode(to), mid, q), mid, q)
                } else {
                    const unnamedTurn = i > 1 && chain[i - 2] >= count && from >= count && to >= count
                        && !names.has(from) && !names.has(to) && isManeuver(position(chain[i - 2]), p, q)
                    addStep(steps, from < count && to < count ? groundMode(from) : mode,
                        names.get(to) || "", dist(p, q), cost[to] - cost[from], p, q, undefined, unnamedTurn)
                }
            }
            addStep(steps, groundMode(goal), "", dist(goalPoint, b), last, goalPoint, b)
            return bicycle ? this.bicycleInstructions(steps) : steps
        }

        bicycleInstructions(steps) {
            const result = []
            let gapEnd = 0, gapName = ""
            for (const [i, step] of steps.entries()) {
                if (step.name) {
                    gapName = ""
                } else if (i >= gapEnd) {
                    gapEnd = i + 1
                    while (gapEnd < steps.length && !steps[gapEnd].name) gapEnd++
                    const street = steps[i - 1]?.name
                    gapName = street && steps[gapEnd]?.name === street
                        && steps.slice(i, gapEnd).every(part => this.followsRoad(part.points, street)) ? street : ""
                }
                const name = step.name || gapName
                addStep(result, step.mode, name, step.meters, step.seconds, step.start, step.end, step.points,
                    !name && step.maneuver)
            }
            return result
        }

        followsRoad(points, street) {
            const near = (x, y) => this.geo.nearestRoad(x, y, 35)?.short_name === street
            for (let i = 1; i < points.length; i++) {
                const a = points[i - 1], b = points[i], samples = Math.ceil(dist(a, b) / 20)
                for (let j = 0; j < samples; j++) {
                    if (!near(a[0] + (b[0] - a[0]) * j / samples, a[1] + (b[1] - a[1]) * j / samples)) return false
                }
            }
            return near(...points.at(-1).slice(0, 2))
        }

        leg(a, b, modes, departure) {
            const activeWalk = (!modes.car || modes.compareWalking) && this.pavement?.nodes.length
            const useSurface = !activeWalk || modes.car || modes.bus || modes.train || modes.metro || modes.ferry || modes.boat
            let best = useSurface ? this.trySurfaceLeg(a, b, modes, departure) : null
            // A transit search can return a road-only walk. Use the pedestrian graph instead.
            if (activeWalk && best && !best.some(step => step.line || step.mode === "boat" || step.mode === "drive")) best = null
            if (this.aviation && (modes.helicopter || modes.plane)) best = this.airLeg(a, b, modes, departure, best)
            if (modes.bicycle) best = this.activeLeg(a, b, true, best ? routeSeconds(best) : Infinity) || best
            if (activeWalk) best = this.activeLeg(a, b, false, best ? routeSeconds(best) : Infinity) || best
            return best
        }

        trySurfaceLeg(a, b, modes, departure) {
            if (dist(a, b) < 0.01) return []
            try {
                return this.surfaceLeg(a, b, modes, departure)
            } catch (error) {
                if (error instanceof NoSurfaceRoute) return null
                throw error
            }
        }

        airAccess(place, terminal, modes, departure, outbound) {
            if (dist(place, terminal.point) < 0.01) return []
            const link = terminal.access
            const access = link.meters < 0.01 ? [] : [{
                mode: "walk", name: "", meters: link.meters,
                seconds: outbound ? link.secondsIn : link.secondsOut,
                points: outbound ? link.points.slice().reverse() : link.points,
            }]
            const [a, b] = outbound ? [place, link.anchor] : [link.anchor, place]
            const at = outbound ? departure : departure + routeSeconds(access) * GAME_MS_PER_REAL_SECOND
            let surface = this.trySurfaceLeg(a, b, modes, at)
            if (modes.bicycle && dist(a, b) >= 0.01) {
                surface = this.activeLeg(a, b, true, surface ? routeSeconds(surface) : Infinity) || surface
            }
            if (!surface) return null
            return outbound ? surface.concat(access) : access.concat(surface)
        }

        airLeg(a, b, modes, departure, best) {
            const {terminals, paths} = this.aviation
            // Ground access can use an enabled bicycle or car. Transit is
            // compared separately, so a terminal's access path can be reused.
            const accessModes = {car: modes.car, ferry: modes.ferry, bicycle: modes.bicycle}
            const fast = modes.car ? 100 * KMH_PER_MPH : modes.ferry ? 50 * KMH_PER_MPH
                : modes.bicycle ? SPEED.bike_lane : SPEED.walk
            let limit = best ? routeSeconds(best) : Infinity
            const exits = new Map(), entries = new Map()
            const lowerBound = (point, terminal, outbound) => dist(point, terminal.point) < 0.01 ? 0
                : secondsFor(dist(point, terminal.access.anchor), fast)
                  + terminal.access[outbound ? "secondsIn" : "secondsOut"]
            const enabled = paths.filter(path => modes[path.mode])
            const groups = new Map()
            for (const [id, terminal] of Object.entries(terminals)) {
                const key = terminal.kind === "runway" ? terminal.name : id
                if (!groups.has(key)) groups.set(key, [])
                groups.get(key).push(id)
            }
            const nearest = (point, kind) => {
                let best = [], distance = Infinity
                for (const ids of groups.values()) {
                    if (terminals[ids[0]].kind !== kind) continue
                    const center = [0, 0]
                    for (const id of ids) {
                        center[0] += terminals[id].point[0] / ids.length
                        center[1] += terminals[id].point[1] / ids.length
                    }
                    const meters = dist(point, center)
                    if (meters < distance) { best = ids; distance = meters }
                }
                return new Set(best)
            }
            const selections = {}
            for (const [mode, kind] of [["helicopter", "helipad"], ["plane", "runway"]]) {
                if (modes[mode]) selections[mode] = [nearest(a, kind), nearest(b, kind)]
            }
            if (selections.helicopter) {
                const [starts, ends] = selections.helicopter
                const flights = paths.filter(path => path.mode === "helicopter")
                if (!flights.some(path => starts.has(path.from) && ends.has(path.to))) {
                    // A blocked direct flight may still have a nearby legal pair.
                    // Rank existing links geometrically before doing any ground routing.
                    let closest, distance = Infinity
                    for (const path of flights) {
                        const meters = dist(a, terminals[path.from].point) + dist(b, terminals[path.to].point)
                        if (meters < distance) { closest = path; distance = meters }
                    }
                    if (closest) selections.helicopter = [new Set([closest.from]), new Set([closest.to])]
                }
            }
            const candidates = paths.filter(path => {
                const pair = selections[path.mode]
                return pair && pair[0].has(path.from) && pair[1].has(path.to)
            }).map(path => {
                const air = routeSeconds(path.steps)
                return {path, air, bound: lowerBound(a, terminals[path.from], true) + air
                    + lowerBound(b, terminals[path.to], false)}
            }).sort((a, b) => a.bound - b.bound)
            for (const {path, air, bound} of candidates) {
                if (bound >= limit) break
                const from = terminals[path.from], to = terminals[path.to]
                if (!entries.has(path.from)) entries.set(path.from, this.airAccess(a, from, accessModes, departure, true))
                const entry = entries.get(path.from)
                if (!entry) continue
                const onArrival = routeSeconds(entry) + air
                if (onArrival + lowerBound(b, to, false) >= limit) continue
                const at = departure + onArrival * GAME_MS_PER_REAL_SECOND
                if (!exits.has(path.to)) exits.set(path.to, this.airAccess(b, to, accessModes, at, false))
                const exit = exits.get(path.to)
                if (!exit || onArrival + routeSeconds(exit) >= limit) continue
                const steps = path.steps.map(step => ({...step, mode: path.mode, name: "",
                    flight: {action: step.action, runway: step.runway, heading: step.heading,
                        departurePoint: from.name, arrivalPoint: to.name, ...(step.detour ? {detour: true} : {})}}))
                best = [...entry, ...steps, ...exit]
                limit = routeSeconds(best)
            }
            return best
        }

        surfaceLeg(a, b, modes, departure) {
            const {boat} = modes
            const cells = [this.cellFor(a), this.cellFor(b)]
            if (boat && cells.every(cell => this.grid.cells[cell] === WATER)) {
                // Nearby points in open water need no detour via the shipping network.
                if (dist(a, b) > 512 && cells.every(cell => boat[cell])) {
                    const crossing = this.boatLeg(a, b, boat, Infinity)
                    if (crossing) return crossing
                }
                return this.directPath(a, b, this.openBuildings(...cells), boat)
            }
            const network = this.networkLeg(a, b, modes, departure)
            if (!boat) {
                if (network) return network
                if (modes.car) throw new NoSurfaceRoute("gtageolib: no road route connects these places")
                return this.directPath(a, b, this.openBuildings(...cells), null)
            }
            const limit = network ? routeSeconds(network) : Infinity
            // Even a straight crossing at the maximum boat speed could not beat this route.
            if (limit <= secondsFor(dist(a, b), SPEED.boat_lane)) return network
            const crossing = this.boatLeg(a, b, boat, limit)
            if (crossing && crossing.some(s => s.mode === "boat") && routeSeconds(crossing) < limit) return crossing
            return network || this.directPath(a, b, this.openBuildings(...cells), boat)
        }
    }

    // Allow time to launch or land so a route avoids repeatedly switching at narrow shorelines.
    const boatTransferSeconds = (from, to, boat) => boat && (from === "walk") !== (to === "walk") ? 20 : 0
    const routeSeconds = steps => steps.reduce((s, x) => s + x.seconds + (x.wait || 0), 0)

    function isManeuver(a, b, c) {
        if (dist(a, b) < 2 || dist(b, c) < 2) return false
        const east = b[0] - a[0], north = b[1] - a[1]
        const nextEast = c[0] - b[0], nextNorth = c[1] - b[1]
        const dot = east * nextEast + north * nextNorth
        const cross = east * nextNorth - north * nextEast
        return Math.abs(Math.atan2(cross, dot)) >= Math.PI / 4
    }

    // Merge consecutive steps with the same mode and name unless a maneuver starts here.
    function addStep(steps, mode, name, meters, seconds, start, end, points, maneuver = false) {
        if (meters < 0.01) return
        if (mode === "boat_lane") mode = "boat"
        const prior = steps[steps.length - 1]
        if (!maneuver && prior && !prior.separate && !prior.line && prior.mode === mode && prior.name === name) {
            prior.meters += meters; prior.seconds += seconds; prior.end = end
            prior.points.push(...(points ? points.slice(1) : [end]))
            return
        }
        steps.push({mode, name, meters, seconds, start, end, points: points ? points.slice() : [start, end], maneuver})
    }

    const TRAVEL_MODE = {drive: "DRIVE", walk: "WALK", swim: "SWIM", bus: "TRANSIT", train: "TRANSIT", metro: "TRANSIT", ferry: "TRANSIT"}
    const VEHICLE = {bus: "BUS", train: "RAIL", metro: "SUBWAY", ferry: "FERRY"}
    const duration = s => Math.round(s * 10) / 10 + "s"
    const xy = p => [Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100]

    // The seasonal date stays fixed when its clock rolls through midnight.
    function advanceGameClock(day, minute, seconds, y) {
        const rates = day.north && y >= day.boundaryY ? day.north : day.south
        let ms = seconds * 1000
        while (ms > 0) {
            const whole = Math.floor(minute)
            const rate = rates[((whole % 1440) + 1440) % 1440]
            const remaining = rate * (whole + 1 - minute)
            if (ms < remaining) return minute + ms / rate
            ms -= remaining
            minute = whole + 1
        }
        return minute
    }

    function gameClockAlong(day, minute, seconds, points) {
        const lengths = points.slice(1).map((p, i) => dist(points[i], p))
        const total = lengths.reduce((sum, length) => sum + length, 0)
        if (!total) return advanceGameClock(day, minute, seconds, points[0][1])
        lengths.forEach((length, i) => {
            const a = points[i][1], b = points[i + 1][1]
            const elapsed = seconds * length / total
            const crossing = (day.boundaryY - a) / (b - a)
            if (day.north && crossing > 0 && crossing < 1) {
                minute = advanceGameClock(day, minute, elapsed * crossing, a)
                minute = advanceGameClock(day, minute, elapsed * (1 - crossing), b)
            } else {
                minute = advanceGameClock(day, minute, elapsed, (a + b) / 2)
            }
        })
        return minute
    }

    // computeRoutes({origin: [x, y], destination: [x, y], intermediates: [[x, y], ...],
    //   travelMode: "DRIVE" | "WALK" | "TRANSIT" | "MULTIMODAL" (default DRIVE),
    //   transitPreferences: {allowedTravelModes: ["BUS", "RAIL", "SUBWAY", "TRAIN", "FERRY"]} (default all),
    //   routeModifiers: {avoidFerries, allowBoat, allowBicycle, allowHelicopter, allowPlane}, departureTime (ms or ISO; default now),
    //   timeType: "real" | "game" (durations and step times in real or game time; default real)})
    // -> {routes: [{legs: [{steps, distanceMeters, duration, startLocation, endLocation, startTime, endTime,
    //    polyline}], distanceMeters, duration, polyline, viewport, startTime, endTime}]}
    // Steps: distanceMeters, staticDuration, polyline {points: [[x, y], ...]} (not encoded), startLocation,
    // endLocation, travelMode, startTime, endTime (gtadb), streetName, waterBodyName, transitDetails (transit; with
    // intermediateStops [{name, location}]).
    Geo.prototype.computeRoutes = function (req) {
        if (!this.router) throw new Error("gtageolib: load with {routing: true} to compute routes")
        const R = this.router
        const mode = (req.travelMode || "DRIVE").toUpperCase()
        const allowed = new Set((req.transitPreferences && req.transitPreferences.allowedTravelModes) || ["BUS", "RAIL", "SUBWAY", "TRAIN", "FERRY"])
        const avoidFerries = req.routeModifiers && req.routeModifiers.avoidFerries
        const multimodal = mode === "MULTIMODAL"
        const transit = mode === "TRANSIT" || multimodal
        const modes = {car: mode === "DRIVE" || multimodal, compareWalking: multimodal,
            ferry: !avoidFerries && (!transit || allowed.has("FERRY"))}
        if (req.routeModifiers?.allowBoat === true) modes.boat = R.shippingGrid()
        modes.bicycle = req.routeModifiers?.allowBicycle === true
        modes.helicopter = req.routeModifiers?.allowHelicopter === true
        modes.plane = req.routeModifiers?.allowPlane === true
        if (transit) {
            modes.bus = allowed.has("BUS")
            modes.train = allowed.has("RAIL") || allowed.has("TRAIN")
            modes.metro = allowed.has("RAIL") || allowed.has("SUBWAY")
        }
        const gameDate = req.gameClock && this.gameClock?.days.find(day => day.id === req.gameClock.date)
        const gameStart = req.gameClock?.minute
        if (req.gameClock && (!gameDate || !Number.isFinite(gameStart) || gameStart < 0)) {
            throw new Error("gtageolib: gameClock needs a supported date and a nonnegative minute")
        }
        let gameMinute = gameStart
        const game = req.timeType === "game"
        const k = game ? GAME_MS_PER_REAL_SECOND / 1000 : 1   // seconds shown per real second
        const t0 = req.departureTime === undefined ? Date.now() : new Date(req.departureTime).getTime()
        const clock = s => new Date(t0 + s * 1000 * k).toISOString()   // the clock of the chosen time type
        const points = [req.origin, ...(req.intermediates || []), req.destination]
        let elapsed = 0   // real seconds since departure
        let vehicleStart = null
        if (R.vehicles && (modes.bus || modes.train || modes.metro)) {
            const local = zoneParts(t0)
            modes.vehicleDate = gameDate?.id || "02-07"
            vehicleStart = R.vehicleClock(modes.vehicleDate, gameStart ?? local.h * 60 + local.mi + local.s / 60)
        }
        const legs = []
        for (let i = 1; i < points.length; i++) {
            const a = points[i - 1], b = points[i]
            const samePoint = a[0] === b[0] && a[1] === b[1]
            const offset = gameDate ? (gameMinute - gameStart) * 60000 : elapsed * GAME_MS_PER_REAL_SECOND
            if (vehicleStart !== null) modes.vehicleElapsed = vehicleStart + elapsed
            const raw = samePoint ? [] : R.leg(a, b, modes, t0 + offset)
            if (!raw) return {routes: [], status: "ZERO_RESULTS"}
            const steps = [], start = elapsed
            for (const s of raw) {
                if (s.wait) elapsed += s.wait   // waiting at the stop: a gap between steps
                const step = {distanceMeters: Math.round(s.meters), staticDuration: duration(s.seconds * k),
                              polyline: {points: s.points.map(xy)}, startLocation: xy(s.points[0]),
                              endLocation: xy(s.points[s.points.length - 1]), travelMode: TRAVEL_MODE[s.mode] || s.mode.toUpperCase(),
                              startTime: clock(elapsed), endTime: clock(elapsed + s.seconds)}
                if (gameDate) {
                    const waitStartMinute = gameMinute
                    if (s.wait) gameMinute = advanceGameClock(gameDate, gameMinute, s.wait, s.points[0][1])
                    const startMinute = gameMinute
                    gameMinute = gameClockAlong(gameDate, gameMinute, s.seconds, s.points)
                    step.gameClock = {waitStartMinute, startMinute, endMinute: gameMinute}
                }
                if (s.flight) step.aviationDetails = s.flight
                if (s.name && !s.line) step[s.mode === "boat" ? "waterBodyName" : "streetName"] = s.name
                if (s.line) {
                    const fromName = s.mode === "ferry" ? s.line.terminals[0].name : s.fromCall.station || s.fromCall.name || ""
                    const toName = s.mode === "ferry" ? s.line.terminals[1].name : s.toCall.station || s.toCall.name || ""
                    step.transitDetails = {
                        stopDetails: {departureStop: {name: fromName, location: xy(s.start)}, arrivalStop: {name: toName, location: xy(s.end)},
                                      departureTime: clock(elapsed), arrivalTime: clock(elapsed + s.seconds)},
                        headsign: toName, stopCount: s.stops,
                        transitLine: {name: s.name, vehicle: {type: VEHICLE[s.mode]}},
                    }
                    // the stops in between (Google lists none)
                    if (s.calls) step.transitDetails.intermediateStops = s.calls.slice(0, -1)
                }
                elapsed += s.seconds
                steps.push(step)
            }
            const pts = steps.length ? steps.flatMap((s, j) => j ? s.polyline.points.slice(1) : s.polyline.points) : [xy(a)]
            legs.push({steps, distanceMeters: steps.reduce((a, s) => a + s.distanceMeters, 0), duration: duration((elapsed - start) * k),
                       startLocation: xy(a), endLocation: xy(b), startTime: clock(start), endTime: clock(elapsed),
                       polyline: {points: pts}})
        }
        const all = legs.flatMap(l => l.polyline.points)
        const xs = all.map(p => p[0]), ys = all.map(p => p[1])
        return {routes: [{legs, distanceMeters: legs.reduce((a, l) => a + l.distanceMeters, 0), duration: duration(elapsed * k),
                 polyline: {points: all}, viewport: {low: [Math.min(...xs), Math.min(...ys)], high: [Math.max(...xs), Math.max(...ys)]},
                 startTime: clock(0), endTime: clock(elapsed), timeType: game ? "game" : "real",
                 ...(gameDate ? {gameClock: {date: gameDate.id, startMinute: gameStart, endMinute: gameMinute}} : {})}],
                 status: "OK"}
    }

    return {VERSION, load, Geo, encodePlusCode, decodePlusCode, inside, longStreetName, normalize}
}))
