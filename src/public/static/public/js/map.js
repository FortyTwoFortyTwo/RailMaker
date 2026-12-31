(function () {
    "use strict";

    const mapEl = document.getElementById("map");
    const GB_OUTLINE_URL = mapEl.dataset.gbOutlineUrl;
    const OUTPUT_AREAS_URL = new URL(mapEl.dataset.outputAreasUrl, location.href);
    const JOBS_URL = new URL(mapEl.dataset.jobsUrl, location.href);
    const STORAGE_KEY = "railmaker.mapColouring";
    const JOBS_STORAGE_KEY = "railmaker.jobCategory";
    const TILE = 256;
    // MapLibre zooms run one below Leaflet's here (512 px tiles against 256 px).
    const glZoom = leafletZoom => leafletZoom - 1;

    // ---------------------------------------------------------------- base map
    // Mainland Great Britain, from the Lizard to Dunnet Head and Ardnamurchan to Lowestoft.
    // The map opens fitted to this, so it's centred on GB rather than GB and Ireland.
    const GB_BOUNDS = L.latLngBounds([49.9, -6.4], [58.7, 1.8]);
    const map = L.map(mapEl, {
        minZoom: 5,
        maxZoom: 18,
        // Room to pan to the Western Isles, Shetland and the Channel, not across Ireland.
        maxBounds: [[48.5, -11.0], [62.0, 5.0]],
    });
    map.fitBounds(GB_BOUNDS, { padding: [20, 20] });

    // Esri World Street Map as vector tiles (no API key required), drawn by MapLibre. Vector
    // tiles let us drop label types one by one, which the image tiles can't.
    const ESRI_VECTOR_URL = "https://basemaps.arcgis.com/arcgis/rest/services/World_Basemap_v2/VectorTileServer";
    const ESRI_ATTRIBUTION = 'Map &copy; <a href="https://www.esri.com/">Esri</a> &mdash; Esri, TomTom, Garmin, FAO, NOAA, USGS, &copy; OpenStreetMap contributors';
    // Label groups to keep, by the first part of the style's layer id. Everything else (road
    // names and numbers, shops, parks, rivers and other small print) is hidden.
    // Sea names are left out too: they'd straddle the edge of the GB zone below.
    const KEEP_LABELS = new Set([
        "Admin0 point", "Admin1 area", "Admin2 area",
        "City small scale", "City large scale", "Neighborhood",
    ]);

    // Line groups to hide: the base map's own railways, which ours replace.
    const DROP_LINES = new Set(["Railroad"]);
    // Line groups hidden while the map is coloured, so the colours read clearly.
    const ROAD_LINES = new Set(["Road", "Road tunnel", "Trail or path"]);
    // Roads show from the zoom stations do (STATIONS_MIN_ZOOM in build_railways).
    const ROADS_MIN_ZOOM = 10;

    // Outside Great Britain the base map shows only land, water and urban areas. A plain
    // "ground" map is drawn everywhere, and the street map over it, clipped on screen to this
    // zone. (Clipping per feature doesn't work: Esri merges every road of one kind in a tile
    // into a single shape, so a tile reaching past the zone would lose them all.)
    // The zone runs through open sea, at least 5 km off the GB coast (St Kilda and Shetland
    // included) and 9 km off Ireland, Northern Ireland, the Isle of Man, the Channel Islands
    // and the Continent. Longitude, latitude. (Not the generated GB outline: that follows the
    // coast, which would cut piers and coastal roads, and is far too detailed to clip with.)
    const GB_ZONE = [
        [-0.4, 61.1], [0.3, 60.3], [-0.9, 57.6], [2.4, 52.8], [2.0, 51.55], [1.45, 51.0],
        [1.05, 50.7], [-1.3, 50.2], [-2.5, 50.1], [-3.5, 49.95], [-5.0, 49.75], [-6.4, 49.7],
        [-6.8, 50.0], [-6.0, 51.3], [-5.7, 52.1], [-5.2, 53.0], [-4.9, 53.6], [-4.0, 53.9],
        [-3.9, 54.35], [-4.3, 54.6], [-4.9, 54.55], [-5.3, 54.65], [-5.45, 55.0],
        [-5.85, 55.2], [-6.35, 55.52], [-7.0, 55.5], [-7.8, 55.7], [-8.0, 56.5], [-9.0, 57.5],
        [-8.0, 58.8], [-6.5, 59.4], [-2.6, 60.2], [-1.4, 61.0],
    ];
    // West, south, east, north: the street map never fetches tiles outside this box.
    const GB_ZONE_BOUNDS = [
        Math.min(...GB_ZONE.map(p => p[0])), Math.min(...GB_ZONE.map(p => p[1])),
        Math.max(...GB_ZONE.map(p => p[0])), Math.max(...GB_ZONE.map(p => p[1])),
    ];
    // Labels are single points, so they can also be filtered by the zone (roads can't, see
    // above). That drops outside names whole rather than slicing those near the edge.
    const WITHIN_GB = ["within", { type: "Polygon", coordinates: [[...GB_ZONE, GB_ZONE[0]]] }];

    // Esri's style uses the old filter syntax, which can't be combined with "within", so its
    // filters are rewritten as expressions. It only uses these operators.
    function filterExpression(f) {
        const [op, key, ...values] = f;
        switch (op) {
            case "all": return ["all", ...f.slice(1).map(filterExpression)];
            case "==": return ["==", ["get", key], values[0]];
            case "in": return ["match", ["get", key], values, true, false];
            case "!in": return ["match", ["get", key], values, false, true];
            default: throw new Error(`Base map style: unexpected filter ${JSON.stringify(f)}`);
        }
    }

    // What the ground map keeps, by the first part of the style's layer id: land, sea, green
    // and farmland, urban areas and the coastline. No roads, rail, borders, rivers or labels.
    const GROUND_LAYERS = new Set([
        "Land", "Urban area", "Vegetation small scale", "Openspace or forest", "Park or farming",
        "Admin0 forest or park", "Admin1 forest or park", "Beach", "Bathymetry", "Marine area",
        "Water area", "Water area large scale", "Water area medium scale", "Water area small scale",
        "Coastline",
    ]);

    // The colour layers (tile pane, z-index 200) cover only the land: the base map's areas sit
    // in a pane below them, and its roads, borders and rivers in one above. Its names
    // go in a pane of their own on top of everything, the railways (z-index 260) included, so
    // they're never hidden under a line. The upper panes ignore the mouse so hover still
    // reaches the colour layers.
    map.createPane("basemap");
    map.getPane("basemap").style.zIndex = 150;
    map.createPane("basemapTop");
    map.getPane("basemapTop").style.zIndex = 250;
    map.getPane("basemapTop").style.pointerEvents = "none";
    map.createPane("basemapNames");
    map.getPane("basemapNames").style.zIndex = 270;
    map.getPane("basemapNames").style.pointerEvents = "none";

    // Esri layer ids are grouped by their first part, e.g. "Road/label/Local".
    const layerGroup = layer => layer.id.split("/")[0];

    // The style's URLs are relative to its own address; MapLibre needs them absolute.
    const ESRI_SOURCE = {
        type: "vector",
        tiles: [`${ESRI_VECTOR_URL}/tile/{z}/{y}/{x}.pbf`],
        maxzoom: 16,
    };

    function streetMapStyle() {
        return fetchJson(`${ESRI_VECTOR_URL}/resources/styles/root.json`, "Base map style").then(style => {
            style.sources.esri = { ...ESRI_SOURCE, bounds: GB_ZONE_BOUNDS };
            style.sprite = `${ESRI_VECTOR_URL}/resources/sprites/sprite`;
            style.glyphs = `${ESRI_VECTOR_URL}/resources/fonts/{fontstack}/{range}.pbf`;
            style.layers = style.layers.filter(layer => {
                if (ROAD_LINES.has(layerGroup(layer))) {
                    const from = glZoom(ROADS_MIN_ZOOM);
                    if (layer.maxzoom <= from) return false; // only for zooms without roads
                    layer.minzoom = Math.max(layer.minzoom || 0, from);
                }
                if (layer.type !== "symbol") return !DROP_LINES.has(layerGroup(layer));
                if (!KEEP_LABELS.has(layerGroup(layer))) return false;
                layer.filter = layer.filter ? ["all", filterExpression(layer.filter), WITHIN_GB] : WITHIN_GB;
                if (layer.layout && layer.layout["icon-image"]) {
                    // No town dots (they look like our stations): just the name, centred where
                    // the dot was rather than beside it.
                    delete layer.layout["icon-image"];
                    delete layer.layout["icon-padding"];
                    Object.assign(layer.layout, { "text-anchor": "center", "text-offset": [0, 0], "text-justify": "center" });
                }
                return true;
            });
            return style;
        });
    }

    function groundStyle(style) {
        return {
            ...style,
            sources: { esri: ESRI_SOURCE }, // everywhere, unlike the street map's
            layers: style.layers.filter(layer => layer.type === "background" || GROUND_LAYERS.has(layerGroup(layer))),
        };
    }

    // The street map split in three: areas (land, water, parks, buildings), the lines drawn
    // over them, and the names over those.
    const isArea = layer => layer.type === "background" || layer.type === "fill";
    const isName = layer => layer.type === "symbol";
    const areasStyle = style => ({ ...style, layers: style.layers.filter(isArea) });
    const linesStyle = style => ({ ...style, layers: style.layers.filter(layer => !isArea(layer) && !isName(layer)) });
    const namesStyle = style => ({ ...style, layers: style.layers.filter(isName) });

    // Clips a MapLibre layer's canvas to GB_ZONE. The clip is worked out from MapLibre's own
    // camera each time it draws, and lives on the canvas, so it stays lined up when Leaflet
    // moves or scales the canvas during zoom animations.
    function clipToGbZone(layer) {
        const gl = layer.getMaplibreMap();
        const canvas = layer.getCanvas();
        let clip = "";
        const update = () => {
            const points = GB_ZONE.map(lngLat => gl.project(lngLat));
            const next = `polygon(${points.map(p => `${p.x.toFixed(1)}px ${p.y.toFixed(1)}px`).join(", ")})`;
            if (next !== clip) canvas.style.clipPath = clip = next;
        };
        gl.on("render", update);
        update();
    }

    // Shows or hides the street map's roads, once it has loaded (and from then on).
    let roadsShown = true;
    let roadLines = null; // the MapLibre map drawing the street map's lines
    function applyRoadsShown() {
        if (!roadLines) return;
        const visibility = roadsShown ? "visible" : "none";
        roadLines.getStyle().layers
            .filter(layer => ROAD_LINES.has(layerGroup(layer)))
            .forEach(layer => roadLines.setLayoutProperty(layer.id, "visibility", visibility));
    }
    function showRoads(shown) {
        roadsShown = shown;
        applyRoadsShown();
    }

    // Hides the street map's town and neighbourhood names that a station's name shows (the
    // railways say which: see reportTowns there), once it has loaded. Each label layer keeps
    // its own filter, with those names left out.
    const TOWN_LABELS = new Set(["City small scale", "City large scale", "Neighborhood"]);
    let townNames = null;     // the MapLibre map drawing the street map's names
    let townLayers = [];      // [{ id, filter, field }]: each town label layer, its name's field
    let hiddenTowns = [];
    function applyHiddenTowns() {
        if (!townNames) return;
        for (const { id, filter, field } of townLayers) {
            townNames.setFilter(id, hiddenTowns.length
                ? ["all", filter, ["!", ["in", ["get", field], ["literal", hiddenTowns]]]] : filter);
        }
    }
    function hideTownNames(names) {
        hiddenTowns = names;
        applyHiddenTowns();
    }

    // Resolves with the street map's style once it's drawn; rejects if it can't be.
    const streetMapDrawn = streetMapStyle()
        .then(style => {
            const added = [];
            const add = (layerStyle, pane, attributionControl = false) => {
                const layer = L.maplibreGL({ style: layerStyle, pane, attributionControl }).addTo(map);
                added.push(layer);
                return layer;
            };
            try {
                add(groundStyle(style), "basemap", { customAttribution: ESRI_ATTRIBUTION });
                clipToGbZone(add(areasStyle(style), "basemap"));
                const lines = add(linesStyle(style), "basemapTop");
                clipToGbZone(lines);
                const gl = lines.getMaplibreMap();
                const ready = () => {
                    roadLines = gl;
                    applyRoadsShown();
                };
                if (gl.isStyleLoaded()) ready();
                else gl.once("style.load", ready);
                const namesLayerStyle = namesStyle(style);
                const names = add(namesLayerStyle, "basemapNames");
                clipToGbZone(names);
                const namesGl = names.getMaplibreMap();
                const namesReady = () => {
                    // Their text is one field, e.g. "{_name}".
                    townLayers = namesLayerStyle.layers
                        .filter(layer => TOWN_LABELS.has(layerGroup(layer)) && /^\{\w+\}$/.test(layer.layout["text-field"]))
                        .map(layer => ({ id: layer.id, filter: layer.filter, field: layer.layout["text-field"].slice(1, -1) }));
                    townNames = namesGl;
                    applyHiddenTowns();
                };
                if (namesGl.isStyleLoaded()) namesReady();
                else namesGl.once("style.load", namesReady);
            } catch (err) {
                added.forEach(layer => map.removeLayer(layer));
                throw err;
            }
            return style;
        });
    streetMapDrawn
        .catch(err => {
            // No vector map (style unreachable, or no WebGL): fall back to the image tiles,
            // with roads, rail and labels everywhere.
            console.error(err);
            L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}", {
                attribution: ESRI_ATTRIBUTION,
                pane: "basemap",
                maxZoom: 18,
            }).addTo(map);
        });

    // ----------------------------------------------------------------- helpers
    function escapeHtml(text) {
        const div = document.createElement("div");
        div.textContent = String(text);
        return div.innerHTML;
    }

    const fmt = new Intl.NumberFormat("en-GB");
    const fmtTenths = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

    // Wraps a promise-returning loader so it runs once; a failure is forgotten, so the next
    // call retries.
    function once(load) {
        let promise = null;
        return () => promise || (promise = load().catch(err => {
            promise = null;
            throw err;
        }));
    }

    function fetchJson(url, what, options) {
        return fetch(url, options).then(r => {
            if (!r.ok) throw new Error(`${what} failed to load (${r.status})`);
            return r.json();
        });
    }

    // Resolves with the image; rejects if it fails to load.
    function loadImage(url, { crossOrigin = false } = {}) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            if (crossOrigin) img.crossOrigin = "anonymous";
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error(`${url} failed to load`));
            img.src = url;
        });
    }

    // RGBA pixels of an image, via a reusable scratch canvas per image size.
    const scratchContexts = new Map(); // "w x h" -> 2D context
    function imagePixels(img) {
        const size = `${img.width}x${img.height}`;
        let ctx = scratchContexts.get(size);
        if (!ctx) {
            const canvas = document.createElement("canvas");
            canvas.width = img.width;
            canvas.height = img.height;
            ctx = canvas.getContext("2d", { willReadFrequently: true });
            scratchContexts.set(size, ctx);
        } else {
            ctx.clearRect(0, 0, img.width, img.height);
        }
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, img.width, img.height).data;
    }

    // Least-recently-used cache: get() refreshes an entry; set() evicts the oldest past limit,
    // calling onEvict(key) for it.
    class LruCache {
        constructor(limit, onEvict = () => {}) {
            this.limit = limit;
            this.onEvict = onEvict;
            this.entries = new Map();
        }
        get(key) {
            if (!this.entries.has(key)) return undefined;
            const value = this.entries.get(key);
            this.entries.delete(key);
            this.entries.set(key, value);
            return value;
        }
        set(key, value) {
            this.entries.delete(key);
            this.entries.set(key, value);
            while (this.entries.size > this.limit) this.delete(this.entries.keys().next().value);
        }
        has(key) {
            return this.entries.has(key);
        }
        delete(key) {
            if (this.entries.delete(key)) this.onEvict(key);
        }
    }

    // Floating panel (hover info, legend) with show(html) and hide().
    function panel(position, className) {
        const control = L.control({ position });
        control.onAdd = () => {
            control.div = L.DomUtil.create("div", `map-panel ${className}`);
            control.div.style.display = "none";
            return control.div;
        };
        let shown = null; // skip rewriting the same html, e.g. on every mousemove over one line
        control.show = html => {
            if (html !== shown) control.div.innerHTML = shown = html;
            control.div.style.display = "";
        };
        control.hide = () => {
            control.div.style.display = "none";
        };
        return control.addTo(map);
    }

    // Remembered choices, where the browser allows storage.
    function loadSetting(key) {
        try { return localStorage.getItem(key); } catch (e) { return null; }
    }
    function saveSetting(key, value) {
        try { localStorage.setItem(key, value); } catch (e) { /* storage unavailable */ }
    }

    // A panel of radio buttons, one per option ({value: label}), with ids map-{name}-{value}.
    function radioPicker(title, name, options, onChange) {
        const control = L.control({ position: "topright" });
        control.onAdd = () => {
            const div = L.DomUtil.create("div", "map-panel map-picker");
            div.innerHTML = `<div class="legend-title">${title}</div>` + Object.entries(options).map(([value, label]) => `
                <div class="form-check">
                    <input class="form-check-input" type="radio" name="map-${name}" id="map-${name}-${value}" value="${value}">
                    <label class="form-check-label" for="map-${name}-${value}">${label}</label>
                </div>`).join("");
            L.DomEvent.disableClickPropagation(div);
            L.DomEvent.disableScrollPropagation(div);
            div.addEventListener("change", e => onChange(e.target.value));
            return div;
        };
        return control.addTo(map);
    }

    // cache.get(key), or else load() stored in the cache; a failed load is dropped from it, so
    // the next call retries.
    function cachedLoad(cache, key, load) {
        const cached = cache.get(key);
        if (cached) return cached;
        const promise = load().catch(err => {
            cache.delete(key);
            throw err;
        });
        cache.set(key, promise);
        return promise;
    }

    // Bottom-corner controls stack upwards in the order they're added, so the hover info,
    // added second, sits right on top of the legend.
    const legend = panel("bottomright", "map-legend");
    const info = panel("bottomright", "map-info");
    map.on("mouseout", info.hide);

    // ------------------------------------------------------ population density
    // ColorBrewer YlOrRd as a continuous scale, extended with a darker red for the densest
    // areas: [people per km², colour], blended between neighbouring stops on a log scale
    // (densities span four orders of magnitude), and held at the end colours beyond the
    // first and last.
    const logStops = stops =>
        stops.map(([v, hex]) => [Math.log(v), [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)), v, hex]);
    const DENSITY_STOPS = logStops([
        [10, "#ffffcc"], [50, "#ffeda0"], [100, "#fed976"], [250, "#feb24c"], [500, "#fd8d3c"],
        [1000, "#fc4e2a"], [2500, "#e31a1c"], [5000, "#bd0026"], [10000, "#800026"], [25000, "#4a0016"],
    ]);

    // Writes a density's colour on a scale to out[o..o+3], opaque.
    function densityRgba(value, out, o, stops = DENSITY_STOPS) {
        const x = Math.log(Math.max(value, 1e-9));
        const last = stops.length - 1;
        let s = 0;
        while (s < last - 1 && x > stops[s + 1][0]) s++;
        const [x0, c0] = stops[s];
        const [x1, c1] = stops[s + 1];
        const t = Math.min(Math.max((x - x0) / (x1 - x0), 0), 1);
        for (let k = 0; k < 3; k++) out[o + k] = Math.round(c0[k] + (c1[k] - c0[k]) * t);
        out[o + 3] = 255;
    }

    // RGBA of every 16-bit density value, for the overview levels' per-pixel lookups;
    // 0 (no area) is transparent.
    const DENSITY_LUT = new Uint8Array(65536 * 4);
    for (let v = 1; v < 65536; v++) densityRgba(v, DENSITY_LUT, v * 4);

    // ---------------------------------------------------- Great Britain outline
    // Used to limit the elevation colours to GB. The ultra-generalised boundaries cut corners
    // on the coastline, so the mask is widened by MASK_BUFFER_M into the sea. Sea is
    // transparent anyway, and the buffer is far smaller than the gap to Ireland, the Isle of
    // Man or France.
    const MASK_BUFFER_M = 1500;

    // Every ring projected once to zoom-0 pixel space; scaling to any zoom is then a multiply.
    const loadGbShapes = once(() => fetchJson(GB_OUTLINE_URL, "GB outline").then(data => {
        const shapes = [];
        for (const feature of data.features) {
            const g = feature.geometry;
            const polygons = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
            for (const polygon of polygons) {
                const shape = { rings: [], minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
                for (const ring of polygon) {
                    const pts = new Float64Array(ring.length * 2);
                    ring.forEach(([lng, lat], i) => {
                        const p = L.CRS.EPSG3857.latLngToPoint(L.latLng(lat, lng), 0);
                        pts[i * 2] = p.x;
                        pts[i * 2 + 1] = p.y;
                        if (p.x < shape.minX) shape.minX = p.x;
                        if (p.x > shape.maxX) shape.maxX = p.x;
                        if (p.y < shape.minY) shape.minY = p.y;
                        if (p.y > shape.maxY) shape.maxY = p.y;
                    });
                    shape.rings.push(pts);
                }
                shapes.push(shape);
            }
        }
        return shapes;
    }));

    const maskCanvas = document.createElement("canvas");
    maskCanvas.width = maskCanvas.height = TILE;
    const maskCtx = maskCanvas.getContext("2d", { willReadFrequently: true });

    // Draws GB into the tile at coords. Returns null if the tile doesn't touch GB, otherwise
    // the mask's RGBA pixels (alpha > 0 means "inside GB").
    function gbMaskForTile(shapes, coords) {
        const scale = 2 ** coords.z;
        const ox = coords.x * TILE, oy = coords.y * TILE, size = TILE;
        // Metres per pixel at ~54°N, the middle of GB.
        const metresPerPixel = 156543.03 * Math.cos(54 * Math.PI / 180) / scale;
        const bufferPx = MASK_BUFFER_M / metresPerPixel;

        const path = new Path2D();
        let touches = false;
        for (const s of shapes) {
            if (s.maxX * scale < ox - bufferPx || s.minX * scale > ox + size + bufferPx ||
                s.maxY * scale < oy - bufferPx || s.minY * scale > oy + size + bufferPx) continue;
            touches = true;
            for (const r of s.rings) {
                path.moveTo(r[0] * scale - ox, r[1] * scale - oy);
                for (let i = 2; i < r.length; i += 2) path.lineTo(r[i] * scale - ox, r[i + 1] * scale - oy);
                path.closePath();
            }
        }
        if (!touches) return null;

        maskCtx.clearRect(0, 0, size, size);
        maskCtx.fillStyle = maskCtx.strokeStyle = "#000";
        maskCtx.fill(path);
        maskCtx.lineWidth = bufferPx * 2; // a stroke extends half its width each side
        maskCtx.lineJoin = "round";
        maskCtx.stroke(path);
        return maskCtx.getImageData(0, 0, size, size).data;
    }

    // ---------------------------------------------------------------- elevation
    // Terrain Tiles (Mapzen / AWS Open Data) in "terrarium" encoding:
    //   height_m = R * 256 + G + B / 256 - 32768
    // Each tile is decoded in the browser and recoloured with our own ramp.
    const ELEVATION_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";
    const ELEVATION_MAX_NATIVE_ZOOM = 15;
    const ELEVATION_STOPS = [
        [-3, [0, 90, 90]], // below sea level, darkening on into teal: the Fens go down to about -2.75 m
        [0, [26, 152, 80]],
        [50, [145, 207, 96]],
        [100, [217, 239, 139]],
        [200, [254, 224, 139]],
        [400, [252, 141, 89]],
        [600, [215, 48, 39]],
        [900, [140, 45, 4]],
        [1345, [245, 245, 245]], // Ben Nevis
    ];

    // Lookup table: one RGB entry per tenth of a metre from the bottom stop to the top one
    // (land below sea level spans only a few metres, so whole metres would band it).
    const ELEVATION_LUT_STEP = 10; // entries per metre
    const ELEVATION_MIN = ELEVATION_STOPS[0][0];
    const ELEVATION_LUT = (() => {
        const max = ELEVATION_STOPS[ELEVATION_STOPS.length - 1][0];
        const entries = (max - ELEVATION_MIN) * ELEVATION_LUT_STEP + 1;
        const lut = new Uint8ClampedArray(entries * 3);
        for (let e = 0, s = 0; e < entries; e++) {
            const h = ELEVATION_MIN + e / ELEVATION_LUT_STEP;
            while (s < ELEVATION_STOPS.length - 2 && h > ELEVATION_STOPS[s + 1][0]) s++;
            const [h0, c0] = ELEVATION_STOPS[s];
            const [h1, c1] = ELEVATION_STOPS[s + 1];
            const t = (h - h0) / (h1 - h0);
            for (let k = 0; k < 3; k++) lut[e * 3 + k] = c0[k] + (c1[k] - c0[k]) * t;
        }
        return lut;
    })();
    const ELEVATION_LUT_MAX = ELEVATION_LUT.length / 3 - 1;
    const elevationLutIndex = h =>
        Math.max(0, Math.min(Math.round((h - ELEVATION_MIN) * ELEVATION_LUT_STEP), ELEVATION_LUT_MAX)) * 3;

    // Land below sea level (the Fens, the Somerset Levels) is coloured too. Heights
    // alone can't tell it from the sea (The Wash reads about -2 m, the Fens about -0.5 m), so
    // the base map's sea is drawn again over the colours while they're shown, in a pane
    // between them and the roads. Without the vector map there's no sea to draw, and
    // everything at or below sea level is left clear as before.
    const SEA_GROUPS = new Set(["Marine area", "Bathymetry"]);
    map.createPane("seaCover");
    map.getPane("seaCover").style.zIndex = 210;
    map.getPane("seaCover").style.pointerEvents = "none";

    // Resolves with the sea's style, or null if the vector map isn't drawn.
    const loadSeaStyle = once(() => streetMapDrawn.then(
        style => ({ ...style, layers: style.layers.filter(layer => SEA_GROUPS.has(layerGroup(layer))) }),
        () => null,
    ));
    let seaCover = null;

    function showSeaCover() {
        loadSeaStyle().then(style => {
            if (!style || seaCover || currentMode !== "elevation") return;
            seaCover = L.maplibreGL({ style, pane: "seaCover", attributionControl: false }).addTo(map);
        });
    }
    function hideSeaCover() {
        if (seaCover) map.removeLayer(seaCover);
        seaCover = null;
    }

    // Whether the base map draws sea at latlng (null if there's no sea layer to ask).
    function seaAt(latlng) {
        const gl = seaCover && seaCover.getMaplibreMap();
        if (!gl || !gl.isStyleLoaded()) return null;
        return gl.queryRenderedFeatures(gl.project([latlng.lng, latlng.lat])).length > 0;
    }

    const tileHeights = new Map(); // "x:y:z" -> Float32Array(TILE * TILE)
    const tileKey = c => `${c.x}:${c.y}:${c.z}`;

    function paintElevation(tile, img, mask, coords, seaCovered) {
        const d = imagePixels(img); // a fresh copy, safe to recolour in place
        const heights = new Float32Array(TILE * TILE);
        for (let i = 0, p = 0; i < d.length; i += 4, p++) {
            const h = d[i] * 256 + d[i + 1] + d[i + 2] / 256 - 32768;
            if (mask[i + 3] === 0) {
                heights[p] = NaN; // outside GB
                d[i + 3] = 0;
                continue;
            }
            heights[p] = h;
            if (h <= 0 && !seaCovered) {
                d[i + 3] = 0; // sea: let the base map show through
                continue;
            }
            // Below sea level is the land there, or the sea itself (which the sea cover hides).
            const idx = elevationLutIndex(h);
            d[i] = ELEVATION_LUT[idx];
            d[i + 1] = ELEVATION_LUT[idx + 1];
            d[i + 2] = ELEVATION_LUT[idx + 2];
            d[i + 3] = 255;
        }
        tile.getContext("2d").putImageData(new ImageData(d, TILE, TILE), 0, 0);
        tileHeights.set(tileKey(coords), heights);
    }

    const ElevationLayer = L.GridLayer.extend({
        createTile(coords, done) {
            const tile = document.createElement("canvas");
            tile.width = tile.height = TILE;
            Promise.all([loadGbShapes(), loadSeaStyle()])
                .then(([shapes, seaStyle]) => {
                    const mask = gbMaskForTile(shapes, coords);
                    if (!mask) return done(null, tile); // outside GB: leave the tile empty, skip the download
                    return loadImage(L.Util.template(ELEVATION_URL, coords), { crossOrigin: true }).then(img => {
                        paintElevation(tile, img, mask, coords, seaStyle !== null);
                        done(null, tile);
                    });
                })
                .catch(err => done(err, tile));
            return tile;
        },
    });

    const elevationLayer = new ElevationLayer({
        maxNativeZoom: ELEVATION_MAX_NATIVE_ZOOM,
        opacity: 0.75,
        attribution: 'Elevation: <a href="https://registry.opendata.aws/terrain-tiles/">Terrain Tiles</a> (Mapzen, AWS Open Data)',
    });
    elevationLayer.on("tileunload", e => tileHeights.delete(tileKey(e.coords)));

    function heightAt(latlng) {
        const z = Math.min(Math.round(map.getZoom()), ELEVATION_MAX_NATIVE_ZOOM);
        const p = map.project(latlng, z);
        const x = Math.floor(p.x / TILE);
        const y = Math.floor(p.y / TILE);
        const heights = tileHeights.get(tileKey({ x, y, z }));
        if (!heights) return null;
        return heights[Math.floor(p.y - y * TILE) * TILE + Math.floor(p.x - x * TILE)];
    }

    function onElevationMouseMove(e) {
        const h = heightAt(e.latlng);
        if (h === null || Number.isNaN(h)) return info.hide();
        if (h >= 0.5) return info.show(`<strong>${fmt.format(Math.round(h))} m</strong> above sea level`);
        const sea = seaAt(e.latlng);
        if (sea === null) return info.show("Sea level or below");
        if (sea) return info.hide();
        if (h > -0.05) return info.show("Sea level");
        info.show(`<strong>${fmtTenths.format(-h)} m</strong> below sea level`);
    }

    function elevationLegend() {
        // Without the sea cover, heights below sea level aren't drawn.
        const stops = seaCover ? ELEVATION_STOPS : ELEVATION_STOPS.filter(([h]) => h >= 0);
        return `<div class="legend-title">Height above sea level</div>` +
            gradientScale(stops.map(([h, c]) => [`${fmt.format(h)} m`, `rgb(${c.join(",")})`]), "180px");
    }

    // A colour bar, highest at the top, with its stops ([label, CSS colour], lowest first)
    // labelled at even spacing. height (CSS) overrides the default for scales with many stops.
    // bar is HTML drawn over the bar, and attrs attributes for the whole scale.
    function gradientScale(stops, height, { bar = "", attrs = "" } = {}) {
        const top = stops.slice().reverse();
        const gradient = top.map(([, colour], i) => `${colour} ${(i / (top.length - 1)) * 100}%`).join(",");
        const labels = top.map(([label]) => `<div>${label}</div>`).join("");
        return `<div class="gradient-scale"${attrs}${height ? ` style="height:${height}"` : ""}><div class="gradient-bar" style="background:linear-gradient(${gradient})">${bar}</div>` +
            `<div class="gradient-labels">${labels}</div></div>`;
    }

    // -------------------------------------- map pixels -> British National Grid
    // Converting every pixel exactly is wasteful; convert a lattice every LATTICE_STEP pixels
    // and interpolate between them. The error is well under a metre at the zooms where 25 m
    // output-area cells are drawn, and a few metres fully zoomed out.
    const LATTICE_STEP = 8;
    const LATTICE_SIZE = TILE / LATTICE_STEP + 1;

    // Easting/northing at every LATTICE_STEP pixels of a map tile.
    function tileLattice(coords) {
        const lattice = new Float64Array(LATTICE_SIZE * LATTICE_SIZE * 2);
        for (let j = 0; j < LATTICE_SIZE; j++) {
            for (let i = 0; i < LATTICE_SIZE; i++) {
                const point = L.point(coords.x * TILE + i * LATTICE_STEP, coords.y * TILE + j * LATTICE_STEP);
                const latlng = L.CRS.EPSG3857.pointToLatLng(point, coords.z);
                const [e, n] = OSGB.fromLatLng(latlng.lat, latlng.lng);
                const k = (j * LATTICE_SIZE + i) * 2;
                lattice[k] = e;
                lattice[k + 1] = n;
            }
        }
        return lattice;
    }

    // ------------------------------------------- population: census output areas
    // Output Areas, the smallest areas the census publishes counts for, rasterised at build
    // time onto British National Grid rasters and split into square blocks. Only the blocks on
    // screen are downloaded.
    //
    // The build's index.json lists the levels, each used from its min_zoom up to the next:
    //   kind "areas" (detail): pixels are area numbers (R,G = 16-bit, 1-based, 0 = none), with
    //     a JSON per block of those areas' codes, densities and populations.
    //   kind "density" (overviews): pixels hold the density of the output area at each cell's
    //     centre, i.e. what the detail level would show there. Zoomed out, output areas are
    //     smaller than a screen pixel, so this saves loading every detail block.
    //   kind "zones" (jobs and commuting, at every level): pixels are zone numbers that mean the same
    //     in every block, coloured from one table (see zoneColours below).
    // It also names the census each area code prefix (E, W, S) comes from.
    const OA_ATTRIBUTION = "Population: ONS Census (England &amp; Wales), NRS Scotland&rsquo;s Census &middot; Output area boundaries: ONS, NRS &middot; Contains OS data &copy; Crown copyright and database right";

    // Decoded blocks kept per level, enough for a screen or two at that level's zooms.
    // Detail blocks are ~2 MB each decoded; overview blocks ~0.5 MB.
    const OA_CACHE_LIMIT = { areas: 32, density: 64, zones: 48 };

    // The manifest, with levels most detailed first and each level's zoom range filled in.
    // Each level gets a block cache: "bx_by" -> Promise<block>, and "bx_by" -> block once
    // loaded (for hover's synchronous lookups).
    const loadBlockManifest = (url, what) => fetchJson(url, what).then(manifest => {
        const sorted = manifest.levels.slice().sort((a, b) => b.min_zoom - a.min_zoom);
        const levels = sorted.map((level, i) => {
            const loaded = new Map();
            return {
                ...level,
                maxZoom: i === 0 ? map.getMaxZoom() : sorted[i - 1].min_zoom - 1,
                available: new Set(level.blocks),
                base: new URL(`${level.folder}/`, url),
                loaded,
                cache: new LruCache(OA_CACHE_LIMIT[level.kind] || 32, key => loaded.delete(key)),
            };
        });
        return { ...manifest, levels };
    });
    let oaManifest = null; // set once loaded, for hover and the legend

    function loadOaBlock(level, key) {
        return cachedLoad(level.cache, key, () => decodeOaBlock(level, key));
    }

    function decodeOaBlock(level, key) {
        const metaPromise = level.kind === "areas"
            ? fetchJson(new URL(`${key}.json`, level.base), `Output area block ${key}`)
            : Promise.resolve(null);
        return Promise.all([metaPromise, loadImage(new URL(`${key}.png`, level.base).href)]).then(([meta, img]) => {
            const d = imagePixels(img);
            const values = new Uint16Array(img.width * img.height);
            for (let i = 0, p = 0; p < values.length; i += 4, p++) values[p] = (d[i] << 8) | d[i + 1];
            // RGBA per pixel value: per area number for detail blocks (0 = no area, transparent),
            // else the shared per-density or per-zone table.
            let colours = level.kind === "zones" ? zoneColours : DENSITY_LUT;
            if (meta) {
                colours = new Uint8Array((meta.codes.length + 1) * 4);
                meta.density.forEach((v, i) => densityRgba(v, colours, (i + 1) * 4));
            }
            const block = { key, size: img.width, values, colours, meta };
            if (level.cache.has(key)) level.loaded.set(key, block);
            return block;
        });
    }

    // Pixel value of a block at an easting/northing inside it (0 = none).
    function blockValue(level, block, bx, by, e, n) {
        const col = Math.floor((e - bx * level.block_size) / level.cell_size);
        const row = Math.floor(((by + 1) * level.block_size - n) / level.cell_size);
        if (col < 0 || row < 0 || col >= block.size || row >= block.size) return 0;
        return block.values[row * block.size + col];
    }

    // Paints one tile from the given blocks ("bx_by" -> block), interpolating the lattice.
    function paintOaTile(tile, lattice, level, blocks) {
        const bs = level.block_size;
        const ctx = tile.getContext("2d");
        const out = ctx.createImageData(TILE, TILE);
        const d = out.data;
        let lastBx = NaN, lastBy = NaN, block = null;
        let any = false;
        for (let py = 0; py < TILE; py++) {
            const bj = Math.min(Math.floor(py / LATTICE_STEP), LATTICE_SIZE - 2);
            const ty = (py + 0.5 - bj * LATTICE_STEP) / LATTICE_STEP;
            for (let px = 0; px < TILE; px++) {
                const bi = Math.min(Math.floor(px / LATTICE_STEP), LATTICE_SIZE - 2);
                const tx = (px + 0.5 - bi * LATTICE_STEP) / LATTICE_STEP;
                const k00 = (bj * LATTICE_SIZE + bi) * 2;
                const k10 = k00 + 2;
                const k01 = k00 + LATTICE_SIZE * 2;
                const k11 = k01 + 2;
                const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
                const e = lattice[k00] * w00 + lattice[k10] * w10 + lattice[k01] * w01 + lattice[k11] * w11;
                const n = lattice[k00 + 1] * w00 + lattice[k10 + 1] * w10 + lattice[k01 + 1] * w01 + lattice[k11 + 1] * w11;

                const bx = Math.floor(e / bs), by = Math.floor(n / bs);
                if (bx !== lastBx || by !== lastBy) { // nearly every pixel stays in the same block
                    lastBx = bx;
                    lastBy = by;
                    block = blocks.get(`${bx}_${by}`) || null;
                }
                if (!block) continue;
                const value = blockValue(level, block, bx, by, e, n);
                if (!value) continue;
                const c = value * 4;
                const colours = block.colours;
                if (c >= colours.length || !colours[c + 3]) continue;
                const o = (py * TILE + px) * 4;
                d[o] = colours[c];
                d[o + 1] = colours[c + 1];
                d[o + 2] = colours[c + 2];
                d[o + 3] = 255;
                any = true;
            }
        }
        if (any) ctx.putImageData(out, 0, 0);
    }

    const OutputAreaLayer = L.GridLayer.extend({
        createTile(coords, done) {
            const tile = document.createElement("canvas");
            tile.width = tile.height = TILE;
            const level = this.options.level;
            const lattice = tileLattice(coords);
            // Which blocks does this tile touch?
            let minE = Infinity, minN = Infinity, maxE = -Infinity, maxN = -Infinity;
            for (let k = 0; k < lattice.length; k += 2) {
                minE = Math.min(minE, lattice[k]); maxE = Math.max(maxE, lattice[k]);
                minN = Math.min(minN, lattice[k + 1]); maxN = Math.max(maxN, lattice[k + 1]);
            }
            const bs = level.block_size;
            const keys = [];
            for (let bx = Math.floor(minE / bs); bx <= Math.floor(maxE / bs); bx++) {
                for (let by = Math.floor(minN / bs); by <= Math.floor(maxN / bs); by++) {
                    const key = `${bx}_${by}`;
                    if (level.available.has(key)) keys.push(key);
                }
            }
            Promise.all(keys.map(key => loadOaBlock(level, key)))
                .then(list => {
                    paintOaTile(tile, lattice, level, new Map(list.map(b => [b.key, b])));
                    done(null, tile);
                })
                .catch(err => done(err, tile));
            return tile;
        },
    });

    // One layer per level, made once the manifest has loaded.
    const blockLayers = (manifest, attribution) => manifest.levels.map(level => new OutputAreaLayer({
        level,
        minZoom: level.min_zoom,
        maxZoom: level.maxZoom,
        opacity: 0.8,
        attribution,
    }));
    const loadOaLayers = once(() => loadBlockManifest(OUTPUT_AREAS_URL, "Population data").then(manifest => {
        oaManifest = manifest;
        return blockLayers(manifest, OA_ATTRIBUTION);
    }));

    // The block under the mouse and its pixel value there (0 = none, or not loaded yet).
    function blockAt(manifest, latlng) {
        const zoom = map.getZoom();
        const level = manifest.levels.find(l => zoom >= l.min_zoom && zoom <= l.maxZoom);
        if (!level) return { block: null, value: 0 };
        const [easting, northing] = OSGB.fromLatLng(latlng.lat, latlng.lng);
        const bx = Math.floor(easting / level.block_size), by = Math.floor(northing / level.block_size);
        const block = level.loaded.get(`${bx}_${by}`);
        return { block, value: block ? blockValue(level, block, bx, by, easting, northing) : 0 };
    }

    function onOutputAreaMouseMove(e) {
        if (!oaManifest) return;
        const { block, value } = blockAt(oaManifest, e.latlng);
        if (!value) return info.hide();
        if (!block.meta) {
            info.show(
                `<strong>${fmt.format(value)} people/km²</strong><br>` +
                `<span class="text-muted">Zoom in for output area details</span>`
            );
            return;
        }
        const i = value - 1;
        const code = block.meta.codes[i];
        const census = oaManifest.census[code[0]];
        info.show(
            `<strong>${fmt.format(Math.round(block.meta.density[i]))} people/km²</strong><br>` +
            `${fmt.format(block.meta.population[i])} people<br>` +
            `<span class="text-muted">Output area ${escapeHtml(code)}${census ? ` &middot; ${escapeHtml(census.name)}` : ""}</span>`
        );
    }

    const densityScale = (stops, height = "200px") => gradientScale(stops.map(([, , v, hex], i) =>
        [i === stops.length - 1 ? `${fmt.format(v)}+` : fmt.format(v), hex]), height);

    function densityLegend() {
        const rows = densityScale(DENSITY_STOPS);
        let subtitle = "Census output areas";
        let note = "";
        if (oaManifest) {
            const years = [...new Set(Object.values(oaManifest.census).map(c => c.year))].sort();
            subtitle += `, ${years.join("/")}`;
            if (map.getZoom() < oaManifest.levels[0].min_zoom) {
                note = `<div class="legend-note">Zoom in for individual output areas</div>`;
            }
        }
        return `<div class="legend-title">People per km²</div>` +
            `<div class="legend-subtitle">${subtitle}</div>${rows}${note}`;
    }

    // ------------------------------------------------------- jobs: where people work
    // Jobs by place of work and industry (ONS BRES), built by build_jobs for LSOAs (England and
    // Wales) and data zones (Scotland). Drawn like the output areas, but the blocks only hold
    // zone numbers: zones.json has every zone's jobs, so another category is only a recolour.
    const JOBS_ATTRIBUTION = "Jobs: ONS Business Register and Employment Survey (Nomis) &middot; Population and commuting: ONS and NRS censuses &middot; Boundaries: ONS, NRS &middot; Contains OS data &copy; Crown copyright and database right";

    // ColorBrewer Purples, extended darker: a different hue from the population's, so the two
    // can't be mistaken. Single industries have about a tenth of all jobs, so their scale is
    // a tenth of it.
    const JOB_COLOURS = ["#efedf5", "#dadaeb", "#bcbddc", "#9e9ac8", "#807dba", "#6a51a3", "#54278f", "#3f007d", "#22004a"];
    const jobStops = values => logStops(values.map((v, i) => [v, JOB_COLOURS[i]]));
    const JOB_STOPS_ALL = jobStops([25, 100, 250, 1000, 2500, 10000, 25000, 100000, 250000]);
    const JOB_STOPS_ONE = jobStops([2.5, 10, 25, 100, 250, 1000, 2500, 10000, 25000]);
    const jobStopsFor = key => key === "all" ? JOB_STOPS_ALL : JOB_STOPS_ONE;

    // Likely commuting (see below), in its own hue: ColorBrewer BuGn, extended darker.
    const COMMUTE_STOPS = logStops([
        [25, "#e5f5f9"], [100, "#ccece6"], [250, "#99d8c9"], [1000, "#66c2a4"], [2500, "#41ae76"],
        [5000, "#238b45"], [10000, "#006d2c"], [25000, "#00441b"], [100000, "#001f0d"],
    ]);

    // RGBA per zone number for the chosen category, or likely commuting; the least get the
    // palest colour, as the bright base map showing through would stand out more than they should.
    const zoneColours = new Uint8Array(65536 * 4);
    let jobCategory = loadSetting(JOBS_STORAGE_KEY) || "all";
    let jobsData = null; // { manifest, zones, layers } once loaded

    const zoneDensity = (count, i) => count / Math.max(jobsData.zones.area[i], 1e-4);
    const jobDensity = (key, i) => zoneDensity(jobsData.zones.jobs[key][i], i);
    const commuteDensity = i => zoneDensity(jobsData.zones.commuters_from[i] + jobsData.zones.commuters_to[i], i);

    // Jobs and likely commuting share their zones, blocks and layers: only the colours differ.
    function colourZones() {
        const commute = currentMode === "commute";
        const stops = commute ? COMMUTE_STOPS : jobStopsFor(jobCategory);
        zoneColours.fill(0);
        jobsData.zones.codes.forEach((_, i) =>
            densityRgba(commute ? commuteDensity(i) : jobDensity(jobCategory, i), zoneColours, (i + 1) * 4, stops));
    }

    const loadJobs = once(() => Promise.all([
        loadBlockManifest(JOBS_URL, "Jobs data"),
        fetchJson(new URL("zones.json", JOBS_URL), "Jobs by zone"),
    ]).then(([manifest, zones]) => {
        jobsData = { manifest, zones, layers: blockLayers(manifest, JOBS_ATTRIBUTION) };
        jobSelect.innerHTML = manifest.categories.map(c =>
            `<option value="${escapeHtml(c.key)}">${escapeHtml(c.label)}</option>`).join("");
        setJobCategory(jobCategory);
        return jobsData;
    }));

    const jobSelect = L.DomUtil.create("select", "form-select form-select-sm job-select");
    jobSelect.setAttribute("aria-label", "Kind of jobs");
    jobSelect.addEventListener("change", e => {
        e.stopPropagation(); // not a choice of colouring
        setJobCategory(jobSelect.value);
        saveSetting(JOBS_STORAGE_KEY, jobCategory);
        history.replaceState(null, "", modeHash());
        info.hide();
        renderLegend();
    });

    // Before the data has loaded this only notes the choice, which loading then applies.
    function setJobCategory(key) {
        jobCategory = key;
        if (!jobsData) return;
        if (!Object.hasOwn(jobsData.zones.jobs, key)) jobCategory = "all";
        jobSelect.value = jobCategory;
        if (!jobsData.layers.some(layer => map.hasLayer(layer))) return; // coloured when shown
        colourZones();
        jobsData.layers.forEach(layer => { if (map.hasLayer(layer)) layer.redraw(); });
    }

    function onJobsMouseMove(e) {
        if (!jobsData) return;
        const { value } = blockAt(jobsData.manifest, e.latlng);
        if (!value) return info.hide();
        const { manifest, zones } = jobsData;
        const i = value - 1;
        const density = jobDensity(jobCategory, i);
        const rows = manifest.categories.map(({ key, label }) =>
            `<tr${key === jobCategory ? ' class="zone-chosen"' : ""}><td>${escapeHtml(label)}</td><td>${fmt.format(zones.jobs[key][i])}</td></tr>`);
        info.show(
            `<strong>${fmt.format(Math.round(density))} jobs/km²</strong><br>${escapeHtml(zones.names[i])}` +
            `<table class="zone-table">${rows.join("")}</table>` +
            `<span class="text-muted">Rounded by ONS</span>`
        );
    }

    function jobsLegend() {
        const category = jobsData && jobsData.manifest.categories.find(c => c.key === jobCategory);
        return `<div class="legend-title">Jobs per km², by workplace</div>` +
            (category ? `<div class="legend-subtitle">${escapeHtml(category.label)}, ${jobsData.manifest.year}</div>` : "") +
            densityScale(jobStopsFor(jobCategory), "160px") +
            (category ? `<div class="legend-note zone-note">${escapeHtml(category.covers)}</div>` : "");
    }

    // ------------------------------------------------ commuting: homes and jobs together
    // The likely commuters from the homes in each zone and to the jobs there, worked out by
    // build_jobs: each end counts for more the more there is to travel to, or from, in reach.
    const percent = (part, whole) => whole ? `${Math.round(100 * part / whole)}%` : "&ndash;";

    function onCommuteMouseMove(e) {
        if (!jobsData) return;
        const { value } = blockAt(jobsData.manifest, e.latlng);
        if (!value) return info.hide();
        const { manifest, zones } = jobsData;
        const i = value - 1;
        const row = (label, count) => `<tr><td>${label}</td><td>${count}</td></tr>`;
        const workers = zones.population[i] * manifest.workers_per_resident;
        info.show(
            `<strong>${fmt.format(Math.round(commuteDensity(i)))} likely commuters/km²</strong><br>${escapeHtml(zones.names[i])}` +
            `<table class="zone-table">` +
            row("Residents", fmt.format(zones.population[i])) +
            row("Weight of homes", percent(zones.commuters_from[i], workers)) +
            row("Jobs", fmt.format(zones.jobs.all[i])) +
            row("Weight of jobs", percent(zones.commuters_to[i], zones.jobs.all[i])) +
            `</table><span class="text-muted">Weights: what&rsquo;s in reach (typical: 50%)</span>`
        );
    }

    function commuteLegend() {
        return `<div class="legend-title">Likely commuters per km²</div>` +
            `<div class="legend-subtitle">From homes and to jobs</div>` +
            densityScale(COMMUTE_STOPS, "160px") +
            `<div class="legend-note zone-note">Counts for more with more jobs or homes in reach, by how far people commute. Trips under 1.5 km are left out</div>`;
    }

    // ---------------------------------------------------------------- railways
    // Railway lines from OpenStreetMap, built by build_railways: an overview of the route
    // sections for small scales, and full-detail blocks (sections, tracks, sidings and yards)
    // from detail_min_zoom, of which only those on screen are downloaded. They're drawn by
    // their own MapLibre map, above the colour layers and the base map's roads and under its
    // names, coloured by one of the categories (electrification, line speed, number of tracks,
    // operator and so on) that index.json lists with their labels and colours. Like the base
    // map, the pane ignores the mouse; hover asks MapLibre what's under the pointer instead.
    map.createPane("railways");
    map.getPane("railways").style.zIndex = 260;
    map.getPane("railways").style.pointerEvents = "none";

    const RAILWAYS_STORAGE_KEY = "railmaker.railways";
    const RAILWAYS_FILTER_STORAGE_KEY = "railmaker.railways.filters";
    const RAILWAYS_ATTRIBUTION = 'Railways &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
    const RAILWAY_BLOCK_CACHE_LIMIT = 96;

    // A colouring from one of index.json's categories, by its shape: stops ([[number, colour]],
    // blended between; past the top is drawn as it), steps ([{ from, label, colour }], each
    // from its number up to the next's) or values ([{ value, label, colour, typical? }]).
    // A line without the property, or with another value, is drawn as c.missing.
    // Where lines overlap, the one ranked higher is drawn on top: a bigger number (more
    // tracks, a higher speed), or a value nearer the top of the list; a missing one under all.
    // rows are the legend's entries that lines can be filtered by: { key, colour, label,
    // filter, only? }, the filter a MapLibre expression matching the lines the row stands for
    // (only: those to keep when it's shown alone, if they're not the same). A
    // smooth scale (stops) is shown as a gradient instead (scale: its [label, colour]s, for
    // gradientScale), filtered by a range of numbers picked on it rather than by rows (range:
    // { min, max, unit, stops }, from its first stop to its last, with each stop's number).
    // defaults are the rows' filter states until the user changes them: index.json's filter
    // on a value or step ("only" or "hide"), and missing_filter for the missing row.
    function railwayColouring(prop, c) {
        const [missingLabel, missingColour] = c.missing;
        const num = ["to-number", ["get", prop], 0];
        // From one number up to the next (the first from anything below, the last to anything
        // above), as the colour expressions draw them.
        const between = (from, to, first) => ["all", ["has", prop],
            ...(first ? [] : [[">=", num, from]]), ...(to === undefined ? [] : [["<", num, to]])];
        let colour, rank, rows, range, scale;
        if (c.stops) {
            const top = c.stops[c.stops.length - 1][0];
            colour = ["interpolate", ["linear"], ["get", prop], ...c.stops.flat()];
            rank = num;
            rows = [];
            range = { min: c.stops[0][0], max: top, unit: c.unit, stops: c.stops.map(([n]) => n) };
            scale = c.stops.map(([n, col]) => [`${fmt.format(n)}${n === top ? "+" : ""} ${c.unit}`, col]);
        } else if (c.steps) {
            colour = ["step", ["get", prop], c.steps[0].colour, ...c.steps.slice(1).flatMap(st => [st.from, st.colour])];
            rank = num;
            rows = c.steps.map((st, i) => ({
                key: String(st.from), colour: st.colour, label: st.label, initial: st.filter,
                filter: between(st.from, (c.steps[i + 1] || {}).from, i === 0),
            })).reverse();
        } else {
            colour = ["match", ["get", prop], ...c.values.flatMap(v => [v.value, v.colour]), missingColour];
            rank = ["match", ["get", prop], ...c.values.flatMap((v, i) => [v.value, c.values.length - i]), 0];
            rows = c.values.map(v => ({
                key: v.value, colour: v.colour, label: v.typical ? `${v.label} (${v.typical})` : v.label, initial: v.filter,
                filter: ["==", ["get", prop], v.value],
            }));
            // About single tracks: a route drawn as one line has the mixed value, whichever
            // its tracks have. So showing one value alone keeps those routes, which may have
            // it, and showing the mixed one alone keeps every track with a value.
            const mixed = c.per_track && c.values.find(v => v.mixed);
            if (mixed) {
                const isMixed = ["==", ["get", prop], mixed.value];
                for (const r of rows) r.only = r.key === mixed.value ? ["has", prop] : ["any", r.filter, isMixed];
            }
        }
        // Drawn in the missing colour: no value, or (for a list) one that isn't in it.
        const missingFilter = c.values
            ? ["!", ["in", ["get", prop], ["literal", c.values.map(v => v.value)]]]
            : ["!", ["has", prop]];
        rows.push({ key: "", colour: missingColour, label: missingLabel, filter: missingFilter, initial: c.missing_filter });
        const defaults = Object.fromEntries(rows.filter(r => r.initial === "only" || r.initial === "hide").map(r => [r.key, r.initial]));
        return {
            prop,
            label: c.label,
            title: c.title,
            colour: ["case", ["has", prop], colour, missingColour],
            sortKey: ["case", ["has", prop], ["+", 1, rank], 0],
            rows,
            range,
            scale,
            defaults,
        };
    }

    // A colouring's range filter from its states ({ range: [from, to] }, either end null for
    // no limit), or null when it has none.
    function railwayRange(colouring, states) {
        const r = colouring.range && states.range;
        return Array.isArray(r) && r.length === 2 && r.some(v => typeof v === "number") ? r : null;
    }

    // Where a number sits up a range's gradient (0 at the bottom, 1 at the top), and the
    // number at a place on it: its stops are evenly spaced, with the numbers between them
    // spread evenly from one to the next.
    function rangeFraction(range, value) {
        const st = range.stops;
        if (value <= st[0]) return 0;
        for (let i = 1; i < st.length; i++) {
            if (value <= st[i]) return (i - 1 + (value - st[i - 1]) / (st[i] - st[i - 1])) / (st.length - 1);
        }
        return 1;
    }
    function rangeValue(range, fraction) {
        const st = range.stops;
        const at = Math.min(Math.max(fraction, 0), 1) * (st.length - 1);
        const i = Math.min(Math.floor(at), st.length - 2);
        return st[i] + (at - i) * (st[i + 1] - st[i]);
    }

    // The filter for a colouring's lines, from each row's state ({ key: "only" | "hide" },
    // others as normal): if any row is "only", just those rows' lines; never a "hide" row's.
    // A range leaves out lines with a number outside it (lines without one are left to the
    // missing row). Everything (null) when no row has a state and there's no range.
    function railwayRowFilter(colouring, states) {
        const matching = state => colouring.rows.filter(r => states[r.key] === state)
            .map(r => (state === "only" && r.only) || r.filter);
        const only = matching("only");
        const hide = matching("hide");
        const parts = [];
        if (only.length) parts.push(["any", ...only]);
        if (hide.length) parts.push(["!", ["any", ...hide]]);
        const range = railwayRange(colouring, states);
        if (range) {
            const num = ["to-number", ["get", colouring.prop], 0];
            const [from, to] = range;
            parts.push(["any", ["!", ["has", colouring.prop]], ["all",
                ...(from === null ? [] : [[">=", num, from]]), ...(to === null ? [] : [["<=", num, to]])]]);
        }
        return parts.length ? ["all", ...parts] : null;
    }

    // Every colouring, from index.json's categories in their order (those marked picker: false
    // only name things in hover).
    function railwayColourings(categories) {
        const colourings = {};
        for (const [prop, c] of Object.entries(categories)) {
            if (c.picker !== false) colourings[prop] = railwayColouring(prop, c);
        }
        return colourings;
    }

    // Line width: grows with zoom, and by half again for each extra track on a line tagged
    // with more than one (in GB most tracks are mapped one per line, so they just sit side by
    // side). Sidings and yards are thinner. extra is added in pixels, for the outline.
    function railwayWidth(scale, extra = 0) {
        const tracks = ["+", 1, ["*", 0.5, ["-", ["min", ["coalesce", ["get", "tracks"], 1], 6], 1]]];
        // Zoomed in, each line is usually one track, a few metres from the next, so the width
        // levels off rather than growing into its neighbours.
        const stops = [[5, 0.8], [9, 1.5], [12, 2], [16, 2.5]];
        return ["interpolate", ["exponential", 1.5], ["zoom"],
            ...stops.flatMap(([z, w]) => [glZoom(z), ["+", ["*", w, scale, tracks], extra]])];
    }

    // What's drawn at each zoom: route sections (one line per route, as wide as its track
    // count) up to tracks_min_zoom, then the tracks themselves; sidings and yards from the
    // detail zoom, under the rest so a crossover never draws across the route it joins. Each
    // gets a dark outline so it stands out from the roads and colour layers.
    // Bridges and tunnels, shown only when colouring by them, go over the sections (which
    // have none): from the overview's own, then the detail tracks'. From tracks_min_zoom the
    // tracks themselves are coloured by theirs.
    // Route sections record everything but bridges and tunnels (carries "section"); stations
    // and platforms (see stationLayers), not track names either (carries "route"); and the
    // overview's own bridges and tunnels, only what they are (carries "struct"). The legend's
    // filters for a category leave alone what doesn't record it.
    // Lines that aren't open have no sections, so they're drawn as mapped at every zoom:
    // dashed and over the open ones if they're planned, dotted and under them if they're closed.
    // [id, source, filter, from zoom, to zoom, width scale, only when colouring by, carries, dash]
    function railwayLayerGroups(manifest) {
        const detail = manifest.detail_min_zoom;
        const tracks = manifest.tracks_min_zoom;
        const isSection = ["==", ["get", "sec"], 1];
        const isFuture = ["in", ["get", "status"], ["literal", ["construction", "proposed"]]];
        const isClosed = ["in", ["get", "status"], ["literal", ["disused", "abandoned", "razed"]]];
        const isOpen = ["!", ["any", isFuture, isClosed]];
        // Platforms are in the detail blocks too, drawn by stationLayers.
        const isLine = ["!", ["has", "pf"]];
        const isService = ["all", isOpen, ["has", "service"]];
        const FUTURE_DASH = [2.5, 1.5];
        const CLOSED_DASH = [1, 1.2];
        const isTrack = ["all", isOpen, ["!", isSection], ["!", ["has", "service"]], isLine];
        return [
            ["overview-closed", "overview", isClosed, undefined, detail, 1.3, undefined, "section", CLOSED_DASH],
            ["detail-closed", "detail", ["all", isClosed, isLine], detail, undefined, 1.3, undefined, undefined, CLOSED_DASH],
            ["detail-service", "detail", isService, detail, undefined, 0.6],
            ["overview-sections", "overview", isSection, undefined, detail, 1, undefined, "section"],
            ["detail-sections", "detail", isSection, detail, tracks, 1, undefined, "section"],
            ["detail-tracks", "detail", isTrack, tracks, undefined, 1],
            ["overview-future", "overview", isFuture, undefined, detail, 1.8, undefined, "section", FUTURE_DASH],
            ["detail-future", "detail", ["all", isFuture, isLine], detail, undefined, 1.5, undefined, undefined, FUTURE_DASH],
            ["overview-structures", "overview", ["has", "st"], undefined, detail, 1.6, "struct", "struct"],
            ["detail-structures", "detail", ["all", isTrack, ["has", "struct"]], detail, tracks, 1.6, "struct"],
        ];
    }

    // Stations and platforms: [under the lines, over them]. Platforms (pale grey, numbered
    // when zoomed right in) go under the tracks they're beside; stations (white dots, with
    // their names) over every line, from stations_min_zoom; where names would overlap, the
    // station with more platforms wins. They're always neutral in colour, whatever the lines
    // are coloured by, but hidden with their lines: each platform carries what the legend
    // filters by from the track beside it, and each station comes once for each set of those
    // its lines have (the copies drawn on top of each other), so it shows while any of its
    // lines does. They record only what's about the route, not a single track (per_track).
    // Metro and closed stations are drawn as stations, and tram stops, signal boxes, depots
    // and turntables smaller, from places_min_zoom, each in its place's colour.
    function stationLayers(manifest) {
        const isPlatform = type => ["all", ["has", "pf"], ["==", ["geometry-type"], type]];
        const layer = (id, type, source, spec) => ({
            id, type, source, metadata: { carries: "route" }, ...spec,
            layout: { visibility: "visible", ...spec.layout },
            ...(spec.minzoom !== undefined ? { minzoom: glZoom(spec.minzoom) } : {}),
        });
        const platforms = manifest.platforms_min_zoom;
        const numbers = {
            "text-field": ["get", "ref"], "text-font": ["Arial Bold"], "text-size": 11,
        };
        const numberPaint = { "text-color": "#333", "text-halo-color": "#fff", "text-halo-width": 1 };
        const places = manifest.categories.place.values;
        const isStation = ["in", ["get", "place"], ["literal", ["station", "metro", "closed"]]];
        const placeColour = ["match", ["get", "place"], ...places.flatMap(v => [v.value, v.colour]), "#ffffff"];
        const dot = radius => ({
            "circle-radius": ["interpolate", ["linear"], ["zoom"], ...radius.flatMap(([z, r]) => [glZoom(z), r])],
            "circle-color": placeColour,
            "circle-stroke-color": "#1a1a1a",
            "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], glZoom(6), 1, glZoom(14), 2],
        });
        const names = {
            "text-field": ["get", "name"], "text-font": ["Arial Bold"],
            "text-size": ["interpolate", ["linear"], ["zoom"], glZoom(9), 11, glZoom(16), 13],
            // Always to the right: a station's copies (see above) then put their names in the
            // same place, so only one is drawn. (Free to move, each would find its own spot.)
            "text-anchor": "left", "text-offset": [0.7, 0], "text-justify": "left", "text-max-width": 9,
            "symbol-sort-key": ["-", 0, ["coalesce", ["get", "plats"], 0]],
        };
        const namePaint = { "text-color": "#1a1a1a", "text-halo-color": "#ffffff", "text-halo-width": 1.5 };
        const under = [
            layer("platforms-fill", "fill", "detail", {
                filter: isPlatform("Polygon"), minzoom: platforms,
                paint: { "fill-color": "#d4d4d4", "fill-outline-color": "#555555" },
            }),
            layer("platforms-edge", "line", "detail", {
                filter: isPlatform("LineString"), minzoom: platforms,
                layout: { "line-cap": "round" }, paint: { "line-color": "#a8a8a8", "line-width": 3 },
            }),
        ];
        const over = [
            layer("platforms-number", "symbol", "detail", {
                filter: ["all", isPlatform("Polygon"), ["has", "ref"]], minzoom: platforms + 1,
                layout: numbers, paint: numberPaint,
            }),
            layer("platforms-edge-number", "symbol", "detail", {
                filter: ["all", isPlatform("LineString"), ["has", "ref"]], minzoom: platforms + 1,
                layout: { ...numbers, "symbol-placement": "line-center" }, paint: numberPaint,
            }),
            layer("places-dot", "circle", "stations", {
                filter: ["!", isStation], minzoom: manifest.places_min_zoom,
                paint: dot([[12, 2.5], [14, 4], [18, 6]]),
            }),
            layer("places-name", "symbol", "stations", {
                filter: ["all", ["!", isStation], ["has", "name"]], minzoom: manifest.place_names_min_zoom,
                layout: names, paint: namePaint,
            }),
            layer("stations-dot", "circle", "stations", {
                filter: isStation, minzoom: manifest.stations_min_zoom,
                paint: dot([[10, 3], [12, 4], [16, 6], [18, 8]]),
            }),
            layer("stations-name", "symbol", "stations", {
                filter: ["all", isStation, ["has", "name"]], minzoom: manifest.station_names_min_zoom, layout: names, paint: namePaint,
            }),
        ];
        return [under, over];
    }

    // Outlines first, under every line, so an outline never covers the line next to it.
    function railwayLayers(manifest, colouring) {
        const groups = railwayLayerGroups(manifest);
        const layer = ([id, source, filter, minzoom, maxzoom, , only, carries, dash], suffix, paint) => {
            const l = {
                id: `${id}-${suffix}`, type: "line", source, paint, metadata: { only, carries },
                layout: { "line-cap": only || dash ? "butt" : "round", "line-join": "round", visibility: only ? "none" : "visible" },
            };
            if (filter) l.filter = filter;
            if (minzoom !== undefined) l.minzoom = glZoom(minzoom);
            if (maxzoom !== undefined) l.maxzoom = glZoom(maxzoom);
            return l;
        };
        const [under, over] = stationLayers(manifest);
        return [
            ...under,
            ...groups.map(g => layer(g, "casing", {
                // White under a dashed line, showing through its gaps.
                "line-color": g[8] ? "#ffffff" : "#1a1a1a", "line-opacity": 0.75, "line-width": railwayWidth(g[5], 1),
            })),
            ...groups.map(g => {
                const l = layer(g, "line", { "line-color": colouring.colour, "line-width": railwayWidth(g[5]) });
                if (g[8]) l.paint["line-dasharray"] = g[8];
                l.layout["line-sort-key"] = colouring.sortKey;
                return l;
            }),
            ...over,
        ];
    }

    const railways = (() => {
        const indexUrl = new URL(mapEl.dataset.railwaysUrl, location.href);
        const legendPanel = panel("bottomleft", "map-legend");
        // Hover info for the line under the mouse, stacked on the railway legend (bottom-left
        // controls stack upwards in the order they're added).
        const lineInfo = panel("bottomleft", "map-info");
        map.on("mouseout", lineInfo.hide);
        let colouring = "off";
        let layer = null;     // the MapLibre layer, made when first shown
        let styleReady = null; // resolves once its layers and sources exist
        let index = null;
        let colourings = {};  // from railwayColourings, once the index is loaded
        let labels = {};      // category property -> value -> its entry, for hover
        let layers = [];      // every layer, and the ids of the coloured lines (not outlines)
        let lineIds = [];
        const STATION_HOVER_LAYERS = ["stations-dot", "places-dot", "platforms-fill", "platforms-edge"]; // found before lines
        let generation = 0;   // which view the latest block request was for
        let shownKeys = "";   // the blocks in the detail source now
        const blockCache = new LruCache(RAILWAY_BLOCK_CACHE_LIMIT);

        // A data file's URL, marked with its build, so a rebuild is never hidden by the
        // browser's cache (which a hard refresh doesn't clear for what MapLibre loads).
        const dataUrl = file => {
            const url = new URL(file, indexUrl);
            url.searchParams.set("v", index.built);
            return url.href;
        };

        const glMap = () => layer && layer.getMaplibreMap();
        const loadBlock = key => cachedLoad(blockCache, key,
            () => fetchJson(dataUrl(`blocks/${key}.geojson`), `Railway block ${key}`));

        // Loads the blocks on screen (when zoomed in far enough) into the detail source.
        function updateDetail() {
            const gl = glMap();
            if (!gl || !index || colouring === "off" || !gl.getSource("detail")) return;
            const thisGeneration = ++generation;
            if (map.getZoom() < index.detail_min_zoom) return;
            const size = index.block_deg;
            const b = map.getBounds();
            const keys = [];
            for (let bx = Math.floor(b.getWest() / size); bx <= Math.floor(b.getEast() / size); bx++) {
                for (let by = Math.floor(b.getSouth() / size); by <= Math.floor(b.getNorth() / size); by++) {
                    if (index.available.has(`${bx}_${by}`)) keys.push(`${bx}_${by}`);
                }
            }
            const joined = keys.join(",");
            if (joined === shownKeys) return; // the same blocks as already shown
            Promise.all(keys.map(loadBlock)).then(blocks => {
                if (thisGeneration !== generation) return; // the view has moved on
                // A line crossing block edges is in each block; every feature has its own id.
                const byId = new Map();
                blocks.forEach(block => block.features.forEach(f => byId.set(f.id, f)));
                gl.getSource("detail").setData({ type: "FeatureCollection", features: [...byId.values()] });
                shownKeys = joined;
            }).catch(err => console.error(err));
        }

        function create() {
            layers = railwayLayers(index, colourings[colouring]);
            lineIds = layers.map(l => l.id).filter(id => id.endsWith("-line"));
            layer = L.maplibreGL({ pane: "railways", style: {
                version: 8,
                glyphs: `${ESRI_VECTOR_URL}/resources/fonts/{fontstack}/{range}.pbf`, // station names
                sources: {
                    overview: { type: "geojson", data: dataUrl("overview.geojson") },
                    detail: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
                    stations: { type: "geojson", data: dataUrl("stations.geojson") },
                },
                layers,
            } }).addTo(map);
            const gl = glMap();
            styleReady = new Promise(resolve => {
                if (gl.getLayer(lineIds[0])) resolve();
                else gl.once("style.load", resolve);
            });
            styleReady.then(updateDetail);
            gl.on("idle", () => reportTowns()); // the stations loaded, or filtered differently
        }

        // The town names a station's name already shows: its name, and the words it starts
        // with, spaced or hyphenated ("Canterbury East": Canterbury; "Wigan North Western":
        // Wigan, Wigan North; "Birchington-on-Sea": Birchington, Birchington-on),
        // and the same for each part after "&", "and", "for" or a comma ("Blundellsands &
        // Crosby": Crosby). "St" is also written "Saint", as the street map does.
        function townsNamedBy(name) {
            const towns = [];
            for (const part of name.split(/\s+(?:&|and|for)\s+|[,()/]/)) {
                // Each word with the space or hyphen after it, so they join back as written.
                const words = part.trim().match(/[^\s-]+[\s-]*/g) || [];
                for (let n = 1; n <= words.length; n++) {
                    const town = words.slice(0, n).join("").replace(/[\s-]+$/, "");
                    towns.push(town);
                    if (/^St\.?\s/.test(town)) towns.push(town.replace(/^St\.?/, "Saint"));
                }
            }
            return towns;
        }

        // Tells the street map which town names the station names will show, so it leaves
        // them out: from station_names_min_zoom, the towns named by every station shown (by
        // the legend's filters too) in the view or just beyond it. Worked out ahead, as a zoom
        // starts (for where it ends) and while panning, so the towns go just before the
        // station names come. Only when they've changed.
        let reportedNames = "";
        function reportTowns(zoom = map.getZoom(), bounds = map.getBounds()) {
            const gl = glMap();
            let names = [];
            if (gl && index && colouring !== "off" && zoom >= index.station_names_min_zoom && gl.getLayer("stations-dot")) {
                const filter = gl.getFilter("stations-dot");
                const near = bounds.pad(0.25);
                const found = new Set();
                for (const f of gl.querySourceFeatures("stations", filter ? { filter } : {})) {
                    const [lng, lat] = f.geometry.coordinates;
                    if (f.properties.name && near.contains([lat, lng])) townsNamedBy(f.properties.name).forEach(t => found.add(t));
                }
                names = [...found].sort();
            }
            const key = names.join("\n");
            if (key === reportedNames) return;
            reportedNames = key;
            hideTownNames(names);
        }
        // The view a zoom will end at.
        function boundsAt(center, zoom) {
            const half = map.getSize().divideBy(2);
            const c = map.project(center, zoom);
            return L.latLngBounds(map.unproject(c.subtract(half), zoom), map.unproject(c.add(half), zoom));
        }
        map.on("zoomanim", e => reportTowns(e.zoom, boundsAt(e.center, e.zoom)));
        let lastReport = 0;
        map.on("move", () => {
            const now = performance.now();
            if (now - lastReport > 150) { lastReport = now; reportTowns(); }
        });
        map.on("moveend", () => reportTowns());

        function apply() {
            const gl = glMap();
            if (!gl) return;
            const on = colouring !== "off";
            styleReady.then(() => {
                for (const l of layers) {
                    const shown = on && (!l.metadata.only || l.metadata.only === colouring);
                    gl.setLayoutProperty(l.id, "visibility", shown ? "visible" : "none");
                }
                if (!on) return;
                for (const id of lineIds) {
                    gl.setPaintProperty(id, "line-color", colourings[colouring].colour);
                    gl.setLayoutProperty(id, "line-sort-key", colourings[colouring].sortKey);
                }
                applyFilter();
                updateDetail();
            });
        }

        // Each colouring's legend rows that are shown alone or hidden: { colouring: { key:
        // "only" | "hide" } }, remembered. A row without one is shown as normal. A colouring
        // the user hasn't changed has index.json's defaults. A hard refresh starts afresh:
        // the server marks the page when the browser bypassed its cache.
        let filters = {};
        if ("resetFilters" in mapEl.dataset) saveSetting(RAILWAYS_FILTER_STORAGE_KEY, "{}");
        try { filters = JSON.parse(loadSetting(RAILWAYS_FILTER_STORAGE_KEY)) || {}; } catch (e) { /* none saved */ }
        const statesOf = name => {
            const f = filters[name];
            return f && typeof f === "object" && !Array.isArray(f) ? f : colourings[name].defaults;
        };
        // The places hidden by their own rows at the foot of every legend: { place: "hide" }.
        const PLACES_KEY = "places";
        const hiddenPlaces = () => {
            const f = filters[PLACES_KEY];
            return index.categories.place.values.map(v => v.value).filter(v => f && f[v] === "hide");
        };
        // Saves the filters and shows them on the map and legend.
        function filtersChanged() {
            saveSetting(RAILWAYS_FILTER_STORAGE_KEY, JSON.stringify(filters));
            styleReady.then(applyFilter);
            lineInfo.hide();
            renderRailwayLegend();
        }
        function togglePlace(place) {
            const states = Object.fromEntries(hiddenPlaces().map(v => [v, "hide"]));
            if (states[place]) delete states[place];
            else states[place] = "hide";
            filters[PLACES_KEY] = states;
            filtersChanged();
        }
        function setStates(states) {
            filters[colouring] = states;
            filtersChanged();
            markFilteredInPicker();
        }

        // Beside each colouring in the picker that is filtered, the same icons
        // as on its rows: an eye if some are shown alone, a crossed-out eye if some are hidden,
        // and a filter if its range is limited.
        const isChanged = name => colourings[name].rows.some(r => statesOf(name)[r.key])
            || Boolean(railwayRange(colourings[name], statesOf(name)));
        const PICKER_ICONS = [
            ["only", "fa-eye", "Some rows shown alone"],
            ["hide", "fa-eye-slash", "Some rows hidden"],
            ["range", "fa-filter", "Range limited"],
        ];
        function markFilteredInPicker() {
            for (const name of Object.keys(colourings)) {
                const label = document.querySelector(`label[for="map-railways-${name}"]`);
                if (!label) continue;
                label.querySelectorAll(".picker-filtered").forEach(i => i.remove());
                const used = new Set(colourings[name].rows.map(r => statesOf(name)[r.key]));
                if (railwayRange(colourings[name], statesOf(name))) used.add("range");
                for (const [state, icon, title] of PICKER_ICONS) {
                    if (!used.has(state)) continue;
                    const i = L.DomUtil.create("i", `fa-solid ${icon} picker-filtered`, label);
                    i.title = title;
                    i.setAttribute("aria-label", title);
                }
            }
        }

        // Each layer's own filter, and on top of it every colouring's legend filter, not just
        // the one shown, so lines left out in one stay out when colouring by another (casings
        // too, so a hidden line leaves no outline behind). A layer whose lines don't record a
        // category isn't filtered by it.
        const records = (l, prop) => {
            const c = index.categories[prop];
            switch (l.metadata.carries) {
                case "struct": return prop === "struct";
                case "section": return !c.per_track || Boolean(c.sections);
                case "route": return !c.per_track;
                default: return true;
            }
        };
        function applyFilter() {
            const gl = glMap();
            if (!gl || colouring === "off") return;
            const extras = Object.entries(colourings)
                .map(([name, c]) => [name, railwayRowFilter(c, statesOf(name))])
                .filter(([, f]) => f);
            const hidden = hiddenPlaces();
            // Platforms have their station's place, so they're hidden with it.
            const placeFilter = l => (hidden.length && (l.source === "stations" || l.id.startsWith("platforms-"))
                ? ["!", ["in", ["get", "place"], ["literal", hidden]]] : null);
            for (const l of layers) {
                const parts = [l.filter, ...extras.filter(([name]) => records(l, name)).map(([, f]) => f), placeFilter(l)]
                    .filter(f => f !== null && f !== undefined);
                gl.setFilter(l.id, parts.length > 1 ? ["all", ...parts] : parts[0] || null);
            }
        }

        // The other colourings with rows or a range filtered, whose filters apply here too.
        const otherFiltered = () => Object.keys(colourings).filter(name => name !== colouring && isChanged(name));

        function renderRailwayLegend() {
            if (colouring === "off") return legendPanel.hide();
            const c = colourings[colouring];
            const states = statesOf(colouring);
            const anyOnly = c.rows.some(r => states[r.key] === "only");
            let html = `<div class="legend-title">${c.title}</div>`;
            if (c.range) {
                const bar = `<div class="gradient-dim" data-range-dim="to"></div><div class="gradient-dim" data-range-dim="from"></div>`;
                html += gradientScale(c.scale, undefined, { bar, attrs: ` data-range-scale title="Drag to pick a range of ${escapeHtml(c.range.unit)}"` });
                html += `<div class="legend-range" data-range-label></div>`;
            }
            html += c.rows.map(r => {
                const state = states[r.key] || "";
                // Left out: hidden itself, or not picked while others are shown alone.
                const off = state === "hide" || (anyOnly && state !== "only");
                const icon = { only: "fa-eye", hide: "fa-eye-slash" }[state];
                const says = { only: "shown alone", hide: "hidden" }[state] || "shown";
                return `<div class="legend-row${off ? " legend-row-off" : ""}${state ? ` legend-row-${state}` : ""}" role="button" tabindex="0"` +
                    ` aria-label="${escapeHtml(r.label)}: ${says}" data-filter-key="${escapeHtml(r.key)}">` +
                    `<span class="swatch" style="background:${r.colour}"></span>${r.label}` +
                    (icon ? `<i class="fa-solid ${icon} legend-row-icon" aria-hidden="true"></i>` : "") + `</div>`;
            }).join("");
            const reset = `<span data-filter-reset${isChanged(colouring) ? "" : " hidden"}>&middot; <a href="#">show all</a></span>`;
            html += c.rows.length === 1 && c.range
                ? `<div class="legend-note">Drag along the colours for a range, or click to move its nearer end &middot; click a row to filter it ${reset}</div>`
                : `<div class="legend-note">Click a row: show only &rarr; hide &rarr; as normal ${reset}</div>`;
            const others = otherFiltered();
            if (others.length) {
                html += `<div class="legend-note">Also filtered by ${others.map(name => colourings[name].label).join(", ")}` +
                    ` &middot; <a href="#" data-filter-reset-others>clear</a></div>`;
            }
            const zoom = map.getZoom();
            if (zoom < index.detail_min_zoom) html += `<div class="legend-note">One line per route &middot; zoom in for sidings and yards</div>`;
            else if (zoom < index.tracks_min_zoom) html += `<div class="legend-note">One line per route &middot; zoom in for each track</div>`;
            html += `<div class="legend-note">Dashed lines: planned &middot; dotted: closed</div>`;
            const hidden = hiddenPlaces();
            html += `<div class="legend-places">` + index.categories.place.values.map(v => {
                const off = hidden.includes(v.value);
                return `<div class="legend-row${off ? " legend-row-off" : ""}" role="button" tabindex="0" aria-pressed="${!off}"` +
                    ` data-place-key="${escapeHtml(v.value)}"><span class="station-swatch" style="background:${v.colour}"></span>${v.label}</div>`;
            }).join("") + `</div>`;
            const more = zoom < index.stations_min_zoom ? "Zoom in for stations"
                : zoom < index.places_min_zoom ? "Zoom in for tram stops, signal boxes and depots"
                    : zoom < index.platforms_min_zoom ? "Zoom in for platforms" : "";
            if (more) html += `<div class="legend-note">${more}</div>`;
            legendPanel.show(html);
            if (c.range) showRange(railwayRange(c, states));
        }

        // The range picked on a gradient, as words: "90–125+ mph", "Up to 50 mph".
        function rangeText(c, [from, to]) {
            const unit = escapeHtml(c.range.unit);
            if (from === null) return `Up to ${fmt.format(to)} ${unit}`;
            if (to === null) return `${fmt.format(from)}${from === c.range.max ? "" : `–${fmt.format(c.range.max)}`}+ ${unit}`;
            return from === to ? `${fmt.format(from)} ${unit}` : `${fmt.format(from)}–${fmt.format(to)} ${unit}`;
        }

        // Shades the gradient outside a range ([from, to], either null for no limit; null for
        // none), with a line at each limited end, and says it under the gradient.
        function showRange(range) {
            const c = colourings[colouring];
            const [from, to] = range || [null, null];
            const dims = { from: [from, v => rangeFraction(c.range, v)], to: [to, v => 1 - rangeFraction(c.range, v)] };
            for (const [end, [value, share]] of Object.entries(dims)) {
                const dim = legendPanel.div.querySelector(`[data-range-dim="${end}"]`);
                if (!dim) return;
                dim.hidden = value === null;
                if (value !== null) dim.style.height = `${share(value) * 100}%`;
            }
            legendPanel.div.querySelector("[data-range-label]").innerHTML = range ? rangeText(c, range) : `All ${escapeHtml(c.range.unit)}`;
        }

        // Picking a range on the gradient: dragging along it picks from where the drag starts
        // to where it ends; a click moves the nearer end of the range (all of it, if none) to
        // there. Pressing on one of the range's ends (its black lines) drags just that end,
        // keeping the other. Numbers snap to the nearest 5; the gradient's ends are no limit.
        const RANGE_GRAB = 6;  // px either side of an end's line that picks it up
        const RANGE_SNAP = 5;
        let rangeDrag = null;
        function rangeAt(e) {
            const c = colourings[colouring];
            const bar = rangeDrag.scale.querySelector(".gradient-bar").getBoundingClientRect();
            const value = rangeValue(c.range, 1 - (e.clientY - bar.top) / bar.height);
            return Math.min(Math.max(Math.round(value / RANGE_SNAP) * RANGE_SNAP, c.range.min), c.range.max);
        }
        function rangeOf(c, a, b) {
            const [lo, hi] = a <= b ? [a, b] : [b, a];
            const range = [lo <= c.range.min ? null : lo, hi >= c.range.max ? null : hi];
            return range[0] === null && range[1] === null ? null : range;
        }
        // From the range as the drag started: while dragging, the map already shows the new one.
        function rangePicked(e) {
            const c = colourings[colouring];
            const at = rangeAt(e);
            const [from, to] = rangeDrag.initial || [null, null];
            const lo = from === null ? c.range.min : from;
            const hi = to === null ? c.range.max : to;
            if (rangeDrag.end) {
                if (!rangeDrag.moved) return rangeDrag.initial;
                return rangeDrag.end === "from" ? rangeOf(c, at, hi) : rangeOf(c, lo, at);
            }
            if (rangeDrag.moved) return rangeOf(c, rangeDrag.start, at);
            const lower = at < lo || (at <= hi && at - lo < hi - at);
            return lower ? rangeOf(c, at, hi) : rangeOf(c, lo, at);
        }
        legendPanel.div.addEventListener("pointerdown", e => {
            const scale = e.target.closest("[data-range-scale]");
            if (!scale || colouring === "off" || !colourings[colouring].range || e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            scale.setPointerCapture(e.pointerId);
            const c = colourings[colouring];
            rangeDrag = {
                scale, y: e.clientY, moved: false, saved: filters[colouring],
                initial: railwayRange(c, statesOf(colouring)),
            };
            rangeDrag.start = rangeAt(e);
            // On an end's line (a limited end only: the others have none): drag that end.
            const bar = scale.querySelector(".gradient-bar").getBoundingClientRect();
            const lineY = value => bar.top + (1 - rangeFraction(c.range, value)) * bar.height;
            const [from, to] = rangeDrag.initial || [null, null];
            const near = [["to", to], ["from", from]]
                .filter(([, v]) => v !== null)
                .map(([end, v]) => [end, Math.abs(e.clientY - lineY(v))])
                .filter(([, d]) => d <= RANGE_GRAB)
                .sort((a, b) => a[1] - b[1]);
            if (near.length) rangeDrag.end = near[0][0];
        });
        const withRange = range => {
            const states = { ...statesOf(colouring) };
            if (range) states.range = range;
            else delete states.range;
            return states;
        };
        // While dragging, the map follows the range (once a frame, and only when it changes);
        // it's saved, and the legend redrawn, on letting go.
        let previewFrame = null;
        function previewRange(range) {
            const key = JSON.stringify(range);
            if (key === rangeDrag.shown) return;
            rangeDrag.shown = key;
            filters[colouring] = withRange(range);
            if (previewFrame === null) {
                previewFrame = requestAnimationFrame(() => {
                    previewFrame = null;
                    styleReady.then(applyFilter);
                });
            }
        }
        legendPanel.div.addEventListener("pointermove", e => {
            if (!rangeDrag) return;
            if (Math.abs(e.clientY - rangeDrag.y) > 3) rangeDrag.moved = true;
            if (!rangeDrag.moved) return;
            const range = rangePicked(e);
            showRange(range);
            previewRange(range);
        });
        legendPanel.div.addEventListener("pointerup", e => {
            if (!rangeDrag) return;
            const range = rangePicked(e);
            rangeDrag = null;
            setStates(withRange(range));
        });
        // Called off: back to the range as it was.
        legendPanel.div.addEventListener("pointercancel", () => {
            if (!rangeDrag) return;
            if (rangeDrag.saved === undefined) delete filters[colouring];
            else filters[colouring] = rangeDrag.saved;
            rangeDrag = null;
            styleReady.then(applyFilter);
            showRange(railwayRange(colourings[colouring], statesOf(colouring)));
        });

        // Each click moves a row on: shown as normal -> shown alone -> hidden -> as normal.
        const NEXT_STATE = { "": "only", only: "hide", hide: "" };
        function legendClick(target) {
            if (colouring === "off") return false;
            const placeRow = target.closest("[data-place-key]");
            if (placeRow) {
                togglePlace(placeRow.dataset.placeKey);
                return true;
            }
            if (target.closest("[data-filter-reset]")) {
                setStates({});
                return true;
            }
            if (target.closest("[data-filter-reset-others]")) {
                // Set to none, not forgotten, or their defaults would come back.
                for (const name of Object.keys(colourings)) if (name !== colouring) filters[name] = {};
                setStates(statesOf(colouring));
                return true;
            }
            const row = target.closest("[data-filter-key]");
            if (!row) return false;
            const key = row.dataset.filterKey;
            const states = { ...statesOf(colouring) };
            const next = NEXT_STATE[states[key] || ""];
            if (next) states[key] = next;
            else delete states[key];
            setStates(states);
            return true;
        }
        L.DomEvent.disableClickPropagation(legendPanel.div);
        L.DomEvent.disableScrollPropagation(legendPanel.div);
        legendPanel.div.addEventListener("click", e => {
            if (legendClick(e.target)) e.preventDefault();
        });
        legendPanel.div.addEventListener("keydown", e => {
            const row = e.target.closest("[data-filter-key], [data-place-key]");
            if ((e.key === "Enter" || e.key === " ") && row) {
                e.preventDefault();
                const { filterKey, placeKey } = row.dataset;
                legendClick(e.target);
                // The legend is redrawn: keep the keyboard on the same row.
                const again = [...legendPanel.div.querySelectorAll("[data-filter-key], [data-place-key]")]
                    .find(r => r.dataset.filterKey === filterKey && r.dataset.placeKey === placeKey);
                if (again) again.focus();
            }
        });

        function set(name) {
            if (name !== "off" && !Object.hasOwn(colourings, name)) name = Object.keys(colourings)[0];
            const wasOn = colouring !== "off";
            const on = name !== "off";
            colouring = name;
            saveSetting(RAILWAYS_STORAGE_KEY, name);
            document.getElementById(`map-railways-${name}`).checked = true;

            if (on !== wasOn) {
                if (on) map.attributionControl.addAttribution(RAILWAYS_ATTRIBUTION);
                else map.attributionControl.removeAttribution(RAILWAYS_ATTRIBUTION);
            }
            if (!on) lineInfo.hide();
            if (on && !layer) create();
            apply();
            renderRailwayLegend();
        }

        // "25000;750" -> "25 kV / 750 V"
        function formatVolts(volts) {
            return String(volts).split(";").map(v => {
                const n = Number(v);
                if (!Number.isFinite(n)) return escapeHtml(v);
                return n >= 1000 ? `${fmt.format(n / 1000)} kV` : `${fmt.format(n)} V`;
            }).join(" / ");
        }

        // A category value's label, or null.
        const label = (prop, value) => (labels[prop].get(value) || {}).label || null;

        // The names in one hover row (infra or about) of the categories that say they go in
        // it, in index.json's order: each's label, or the copied tag it prefers (hover_tag),
        // after its hover_prefix.
        function hoverRow(p, row) {
            return Object.entries(index.categories).filter(([, c]) => c.hover === row).map(([prop, c]) => {
                const text = c.hover_tag && p[c.hover_tag] ? escapeHtml(p[c.hover_tag]) : label(prop, p[prop]);
                return text && c.hover_prefix ? `${c.hover_prefix} ${text}` : text;
            }).filter(Boolean);
        }

        // A line that isn't open: its status, then only what's recorded, as most isn't.
        function describeNotOpen(p) {
            const known = [
                p.mph ? `${fmt.format(p.mph)} mph` : null,
                p.elec && p.elec !== "none" ? label("elec", p.elec) : null,
                p.struct ? label("struct", p.struct) : null,
            ].filter(Boolean);
            const dates = [p.opened ? `Opened ${p.opened}` : null, p.closed ? `Closed ${escapeHtml(p.closed)}` : null].filter(Boolean);
            const about = [...hoverRow(p, "about"), p.elr ? `ELR ${escapeHtml(p.elr)}` : null, p.id ? `OSM way ${escapeHtml(p.id)}` : null];
            return `<strong>${p.name ? escapeHtml(p.name) : "Unnamed line"}</strong><br>${label("status", p.status)}<br>` +
                (known.length ? `${known.join(" &middot; ")}<br>` : "") +
                (dates.length ? `${dates.join(" &middot; ")}<br>` : "") +
                `<span class="text-muted">${about.filter(Boolean).join(" &middot; ")}</span>`;
        }

        function describe(p) {
            if (p.status && p.status !== "open") return describeNotOpen(p);
            // A route section's tracks can have different speeds: fast and slow lines.
            const speed = !p.mph ? "speed not recorded"
                : (p.mph_min ? `${fmt.format(p.mph_min)}–${fmt.format(p.mph)} mph` : `${fmt.format(p.mph)} mph`)
                    + (p.tilt ? ` (${fmt.format(p.tilt)} tilting)` : "");
            // The voltage tagged on this line, or else the usual one. (A mixed section's
            // voltage would be just one of its tracks'.)
            const e = labels.elec.get(p.elec) || { label: "Electrification not recorded" };
            const volts = p.volts && !e.mixed ? formatVolts(p.volts) : e.typical;
            const elec = volts ? `${e.label} (${volts})` : e.label;
            // In GB each track is usually its own line, carrying the route's count: say which
            // track it is and how many the route has, rather than "1 track".
            const track = p.track ? `${escapeHtml(p.track)}, ` : "";
            const tracks = p.route_tracks
                ? (p.route_tracks === 1 ? `${track}single-track route` : `${track}${fmt.format(p.route_tracks)}-track route`)
                : `${track}${fmt.format(p.tracks)} track${p.tracks === 1 ? "" : "s"}`;
            const infra = hoverRow(p, "infra").join(" &middot; ");
            const ids = [
                p.sec ? "Route section" : null,
                p.opened ? `Opened ${p.opened}` : null,
                p.elr ? `ELR ${escapeHtml(p.elr)}` : null,
                p.lor ? `Route code ${escapeHtml(p.lor)}` : null,
                p.id ? `OSM way ${escapeHtml(p.id)}` : null,
            ];
            return `<strong>${p.name ? escapeHtml(p.name) : "Unnamed line"}</strong><br>` +
                `${tracks} &middot; ${speed}<br>` +
                `${elec}<br>` +
                (infra ? `${infra}<br>` : "") +
                `<span class="text-muted">${[...hoverRow(p, "about"), ...ids].filter(Boolean).join(" &middot; ")}</span>`;
        }

        // "OSM node 123" or "OSM way 123", for a station's id ("n123", "w123").
        const osmName = id => `OSM ${id[0] === "n" ? "node" : "way"} ${escapeHtml(id.slice(1))}`;
        const STATION_KINDS = {
            rail: "Station", narrow_gauge: "Narrow gauge station",
            subway: "Underground / metro station", light_rail: "Light rail station",
            tram: "Tram station", miniature: "Miniature railway station",
            monorail: "Monorail station", funicular: "Funicular station",
        };
        const PLACE_NAMES = {
            tram_stop: "Tram stop", closed: "Closed station",
            signal_box: "Signal box", depot: "Depot or workshop", turntable: "Turntable",
        };
        const STEP_FREE = { yes: "Wheelchair accessible", limited: "Limited wheelchair access", no: "Not wheelchair accessible" };

        function describeStation(p) {
            const kind = PLACE_NAMES[p.place]
                || (p.her ? "Heritage railway station" : STATION_KINDS[p.stn_kind] || "Station");
            const plats = p.plats ? ` &middot; ${fmt.format(p.plats)} platform${p.plats === 1 ? "" : "s"}` : "";
            const by = [p.operator, p.network && p.network !== p.operator ? p.network : null].filter(Boolean).map(escapeHtml);
            const about = [p.wc ? STEP_FREE[p.wc] : null, osmName(p.id)].filter(Boolean);
            return `<strong>${p.name ? escapeHtml(p.name) : PLACE_NAMES[p.place] ? "Unnamed" : "Unnamed station"}</strong>${p.crs ? ` (${escapeHtml(p.crs)})` : ""}<br>` +
                `${kind}${plats}<br>` +
                (by.length ? `${by.join(" &middot; ")}<br>` : "") +
                `<span class="text-muted">${about.join(" &middot; ")}</span>`;
        }

        function describePlatform(p) {
            const refs = (p.ref || "").split(/[;,]/).map(r => r.trim()).filter(Boolean).map(escapeHtml);
            const title = !refs.length ? "Platform"
                : refs.length === 1 ? `Platform ${refs[0]}`
                    : `Platforms ${refs.slice(0, -1).join(", ")} and ${refs[refs.length - 1]}`;
            const about = [p.name ? escapeHtml(p.name) : null, p.cov ? "Covered" : null, `OSM way ${escapeHtml(p.id)}`].filter(Boolean);
            return `<strong>${title}</strong>${p.stn ? `<br>${escapeHtml(p.stn)}` : ""}<br>` +
                `<span class="text-muted">${about.join(" &middot; ")}</span>`;
        }

        // Shows the station, platform or line under the mouse, if any. Returns whether there
        // was one.
        function hover(e) {
            const station = findStation(e);
            const found = station ? null : findLine(e);
            if (station) lineInfo.show(station.pf ? describePlatform(station) : describeStation(station));
            else if (found) lineInfo.show(describe(found));
            else lineInfo.hide();
            return Boolean(station || found);
        }

        // Properties of the station (or else platform) under the mouse, or null.
        function findStation(e) {
            const gl = glMap();
            if (!gl || colouring === "off" || !gl.getLayer(STATION_HOVER_LAYERS[0])) return null;
            const p = gl.project([e.latlng.lng, e.latlng.lat]);
            const r = 4;
            const features = gl.queryRenderedFeatures([[p.x - r, p.y - r], [p.x + r, p.y + r]], { layers: STATION_HOVER_LAYERS });
            const found = features.find(f => !f.properties.pf) || features[0];
            return found ? found.properties : null;
        }

        // Properties of the line under the mouse, or null.
        function findLine(e) {
            const gl = glMap();
            if (!gl || colouring === "off") return null;
            const p = gl.project([e.latlng.lng, e.latlng.lat]);
            const r = 5; // px either side, so thin lines are easy to hit
            if (!lineIds.length || !gl.getLayer(lineIds[0])) return null; // style still loading
            const features = gl.queryRenderedFeatures([[p.x - r, p.y - r], [p.x + r, p.y + r]], { layers: lineIds });
            // The overview's bridges and tunnels carry only what they are: describe the route
            // section under them, adding that.
            const line = features.find(f => !f.properties.st);
            const structure = features.find(f => f.properties.st);
            if (!line) return null;
            return structure ? { ...line.properties, struct: structure.properties.struct } : line.properties;
        }

        // The picker comes with the index, which says what lines can be coloured by.
        function addControl() {
            fetchJson(indexUrl, "Railway data", { cache: "no-cache" }).then(manifest => {
                index = { ...manifest, available: new Set(manifest.blocks) };
                colourings = railwayColourings(manifest.categories);
                labels = Object.fromEntries(Object.entries(manifest.categories)
                    .map(([prop, c]) => [prop, new Map((c.values || []).map(v => [v.value, v]))]));
                const options = { off: "Off" };
                for (const [name, c] of Object.entries(colourings)) options[name] = c.label;
                radioPicker("Railways", "railways", options, set);
                set(loadSetting(RAILWAYS_STORAGE_KEY));
                markFilteredInPicker();
            }).catch(err => {
                console.error(err);
                lineInfo.show("Couldn't load the railway data.");
            });
        }

        map.on("moveend", updateDetail);
        map.on("zoomend", renderRailwayLegend);
        return { addControl, hover };
    })();

    // ------------------------------------------------------------------- modes
    // A colouring of the jobs data's zones.
    function zonesMode(name, label, onMouseMove, legend) {
        return {
            label,
            show() {
                loadJobs()
                    .then(({ layers }) => {
                        if (currentMode !== name) return; // switched away while loading
                        colourZones();
                        layers.forEach(layer => layer.addTo(map));
                        history.replaceState(null, "", modeHash()); // a link's category may not exist
                        renderLegend();
                    })
                    .catch(err => {
                        console.error(err);
                        if (currentMode === name) info.show("Couldn't load the jobs data.");
                    });
            },
            hide() {
                loadJobs().then(({ layers }) => layers.forEach(layer => map.removeLayer(layer)), () => {});
            },
            onMouseMove,
            legend,
        };
    }

    // Each colouring: its label in the picker, how to show and hide it, its hover readout and
    // its legend.
    const MODES = {
        none: {
            label: "None",
            show() {},
            hide() {},
        },
        density: {
            label: "Population density",
            show() {
                loadOaLayers()
                    .then(layers => {
                        if (currentMode !== "density") return; // switched away while loading
                        layers.forEach(layer => layer.addTo(map));
                        renderLegend(); // now with the census years and the detail zoom
                    })
                    .catch(err => {
                        console.error(err);
                        if (currentMode === "density") info.show("Couldn't load the population data.");
                    });
            },
            hide() {
                loadOaLayers().then(layers => layers.forEach(layer => map.removeLayer(layer)), () => {});
            },
            onMouseMove: onOutputAreaMouseMove,
            legend: densityLegend,
        },
        jobs: zonesMode("jobs", "Jobs (where people work)", onJobsMouseMove, jobsLegend),
        commute: zonesMode("commute", "Commuting (homes and jobs)", onCommuteMouseMove, commuteLegend),
        elevation: {
            label: "Height above sea level",
            show() {
                elevationLayer.addTo(map);
                showSeaCover();
                loadSeaStyle().then(() => { if (currentMode === "elevation") renderLegend(); });
            },
            hide() {
                map.removeLayer(elevationLayer);
                hideSeaCover();
            },
            onMouseMove: onElevationMouseMove,
            legend: elevationLegend,
        },
    };

    let currentMode = "none";

    function renderLegend() {
        const mode = MODES[currentMode];
        if (mode.legend) legend.show(mode.legend());
        else legend.hide();
    }

    const modePicker = radioPicker("Colour map by", "colouring",
        Object.fromEntries(Object.entries(MODES).map(([name, mode]) => [name, mode.label])), name => setMode(name));
    // The kinds of jobs are chosen under their own colouring, while it's on.
    modePicker.getContainer().querySelector("#map-colouring-jobs").parentElement.after(jobSelect);
    railways.addControl();

    // The #part of the URL: the colouring, and for jobs their category, e.g. #jobs-shopping.
    function modeHash() {
        if (currentMode === "none") return location.pathname + location.search;
        return `#${currentMode}${currentMode === "jobs" && jobCategory !== "all" ? `-${jobCategory}` : ""}`;
    }

    // Shows a colouring by its name, or the #part of a URL.
    function setMode(choice) {
        let [name, category] = choice.split("-");
        if (!Object.hasOwn(MODES, name)) name = "none";
        const previous = MODES[currentMode];
        previous.hide();

        currentMode = name;
        const mode = MODES[name];
        saveSetting(STORAGE_KEY, name);
        if (name === "jobs" && category) {
            setJobCategory(category);
            saveSetting(JOBS_STORAGE_KEY, jobCategory);
        }
        history.replaceState(null, "", modeHash());
        jobSelect.style.display = name === "jobs" ? "" : "none";
        document.getElementById(`map-colouring-${name}`).checked = true;

        info.hide();
        showRoads(name === "none");
        mode.show();
        renderLegend();
    }

    // A railway under the mouse wins; otherwise the colouring's own readout, if it has one.
    map.on("mousemove", e => {
        if (railways.hover(e)) return info.hide();
        const mode = MODES[currentMode];
        if (mode.onMouseMove) mode.onMouseMove(e);
        else info.hide();
    });

    map.on("zoomend", renderLegend);

    // Follow edits to the #mode part of the URL (e.g. a pasted link while the page is open).
    window.addEventListener("hashchange", () => {
        if (location.hash !== (currentMode === "none" ? "" : modeHash())) setMode(location.hash.slice(1) || "none");
    });

    // A link like /#density, /#jobs-shopping or /#elevation wins over the remembered choice.
    setMode(location.hash.slice(1) || loadSetting(STORAGE_KEY) || "none");
})();
