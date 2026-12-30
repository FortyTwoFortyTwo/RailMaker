(function () {
    "use strict";

    const mapEl = document.getElementById("map");
    const GB_OUTLINE_URL = mapEl.dataset.gbOutlineUrl;
    const OUTPUT_AREAS_URL = new URL(mapEl.dataset.outputAreasUrl, location.href);
    const STORAGE_KEY = "railmaker.mapColouring";
    const TILE = 256;

    // ---------------------------------------------------------------- base map
    // Mainland Great Britain, from the Lizard to Dunnet Head and Ardnamurchan to Lowestoft.
    // The map opens fitted to this, so it's centred on GB rather than GB and Ireland.
    const GB_BOUNDS = L.latLngBounds([49.9, -6.4], [58.7, 1.8]);
    const map = L.map(mapEl, {
        minZoom: 5,
        maxZoom: 16,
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
                if (layer.type !== "symbol") return !DROP_LINES.has(layerGroup(layer));
                if (!KEEP_LABELS.has(layerGroup(layer))) return false;
                layer.filter = layer.filter ? ["all", filterExpression(layer.filter), WITHIN_GB] : WITHIN_GB;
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
                clipToGbZone(add(namesStyle(style), "basemapNames"));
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
                maxZoom: 16,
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

    function fetchJson(url, what) {
        return fetch(url).then(r => {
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
    const DENSITY_STOPS = [
        [10, "#ffffcc"], [50, "#ffeda0"], [100, "#fed976"], [250, "#feb24c"], [500, "#fd8d3c"],
        [1000, "#fc4e2a"], [2500, "#e31a1c"], [5000, "#bd0026"], [10000, "#800026"], [25000, "#4a0016"],
    ].map(([v, hex]) => [Math.log(v), [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)), v, hex]);

    // Writes a density's colour to out[o..o+3], opaque.
    function densityRgba(value, out, o) {
        const x = Math.log(Math.max(value, 1e-9));
        const last = DENSITY_STOPS.length - 1;
        let s = 0;
        while (s < last - 1 && x > DENSITY_STOPS[s + 1][0]) s++;
        const [x0, c0] = DENSITY_STOPS[s];
        const [x1, c1] = DENSITY_STOPS[s + 1];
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
    function gradientScale(stops, height) {
        const top = stops.slice().reverse();
        const gradient = top.map(([, colour], i) => `${colour} ${(i / (top.length - 1)) * 100}%`).join(",");
        const labels = top.map(([label]) => `<div>${label}</div>`).join("");
        return `<div class="gradient-scale"${height ? ` style="height:${height}"` : ""}><div class="gradient-bar" style="background:linear-gradient(${gradient})"></div>` +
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
    // It also names the census each area code prefix (E, W, S) comes from.
    const OA_ATTRIBUTION = "Population: ONS Census (England &amp; Wales), NRS Scotland&rsquo;s Census &middot; Output area boundaries: ONS, NRS &middot; Contains OS data &copy; Crown copyright and database right";

    // Decoded blocks kept per level, enough for a screen or two at that level's zooms.
    // Detail blocks are ~2 MB each decoded; overview blocks ~0.5 MB.
    const OA_CACHE_LIMIT = { areas: 32, density: 64 };

    // The manifest, with levels most detailed first and each level's zoom range filled in.
    // Each level gets a block cache: "bx_by" -> Promise<block>, and "bx_by" -> block once
    // loaded (for hover's synchronous lookups).
    const loadOaManifest = once(() => fetchJson(OUTPUT_AREAS_URL, "Population data").then(manifest => {
        const sorted = manifest.levels.slice().sort((a, b) => b.min_zoom - a.min_zoom);
        const levels = sorted.map((level, i) => {
            const loaded = new Map();
            return {
                ...level,
                maxZoom: i === 0 ? map.getMaxZoom() : sorted[i - 1].min_zoom - 1,
                available: new Set(level.blocks),
                base: new URL(`${level.folder}/`, OUTPUT_AREAS_URL),
                loaded,
                cache: new LruCache(OA_CACHE_LIMIT[level.kind] || 32, key => loaded.delete(key)),
            };
        });
        return { ...manifest, levels };
    }));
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
            // else the shared per-density table.
            let colours = DENSITY_LUT;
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
    const loadOaLayers = once(() => loadOaManifest().then(manifest => {
        oaManifest = manifest;
        return manifest.levels.map(level => new OutputAreaLayer({
            level,
            minZoom: level.min_zoom,
            maxZoom: level.maxZoom,
            opacity: 0.8,
            attribution: OA_ATTRIBUTION,
        }));
    }));

    function onOutputAreaMouseMove(e) {
        if (!oaManifest) return;
        const zoom = map.getZoom();
        const level = oaManifest.levels.find(l => zoom >= l.min_zoom && zoom <= l.maxZoom);
        if (!level) return info.hide();
        const [easting, northing] = OSGB.fromLatLng(e.latlng.lat, e.latlng.lng);
        const bx = Math.floor(easting / level.block_size), by = Math.floor(northing / level.block_size);
        const block = level.loaded.get(`${bx}_${by}`);
        const value = block ? blockValue(level, block, bx, by, easting, northing) : 0;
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

    function densityLegend() {
        const last = DENSITY_STOPS.length - 1;
        const rows = gradientScale(DENSITY_STOPS.map(([, , v, hex], i) =>
            [i === last ? `${fmt.format(v)}+` : fmt.format(v), hex]), "200px");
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
    // MapLibre zooms run one below Leaflet's here (512 px tiles against 256 px).
    const glZoom = leafletZoom => leafletZoom - 1;

    // A colouring from one of index.json's categories, by its shape: stops ([[number, colour]],
    // blended between; past the top is drawn as it), steps ([{ from, label, colour }], each
    // from its number up to the next's) or values ([{ value, label, colour, typical? }]).
    // A line without the property, or with another value, is drawn as c.missing.
    // Where lines overlap, the one ranked higher is drawn on top: a bigger number (more
    // tracks, a higher speed), or a value nearer the top of the list; a missing one under all.
    // rows are the legend's entries that lines can be filtered by: { key, colour, label,
    // filter }, the filter a MapLibre expression matching the lines the row stands for. A
    // smooth scale (stops) is shown as bands between its stops, so each can be picked.
    // defaults are the rows' filter states until the user changes them: index.json's filter
    // on a value or step ("only" or "hide"), and missing_filter for the missing row.
    function railwayColouring(prop, c) {
        const [missingLabel, missingColour] = c.missing;
        const num = ["to-number", ["get", prop], 0];
        // From one number up to the next (the first from anything below, the last to anything
        // above), as the colour expressions draw them.
        const between = (from, to, first) => ["all", ["has", prop],
            ...(first ? [] : [[">=", num, from]]), ...(to === undefined ? [] : [["<", num, to]])];
        let colour, rank, rows;
        if (c.stops) {
            colour = ["interpolate", ["linear"], ["get", prop], ...c.stops.flat()];
            rank = num;
            rows = c.stops.map(([n, col], i) => {
                const next = (c.stops[i + 1] || [])[0];
                return {
                    key: String(n), colour: col, filter: between(n, next, i === 0),
                    label: next === undefined ? `${fmt.format(n)}+ ${c.unit}` : `${fmt.format(n)}–${fmt.format(next)} ${c.unit}`,
                };
            }).reverse();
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
        }
        // Drawn in the missing colour: no value, or (for a list) one that isn't in it.
        const missingFilter = c.values
            ? ["!", ["in", ["get", prop], ["literal", c.values.map(v => v.value)]]]
            : ["!", ["has", prop]];
        rows.push({ key: "", colour: missingColour, label: missingLabel, filter: missingFilter, initial: c.missing_filter });
        const defaults = Object.fromEntries(rows.filter(r => r.initial === "only" || r.initial === "hide").map(r => [r.key, r.initial]));
        return {
            label: c.label,
            title: c.title,
            colour: ["case", ["has", prop], colour, missingColour],
            sortKey: ["case", ["has", prop], ["+", 1, rank], 0],
            rows,
            defaults,
        };
    }

    // The filter for a colouring's lines, from each row's state ({ key: "only" | "hide" },
    // others as normal): if any row is "only", just those rows' lines; never a "hide" row's.
    // Everything (null) when no row has a state.
    function railwayRowFilter(colouring, states) {
        const matching = state => colouring.rows.filter(r => states[r.key] === state).map(r => r.filter);
        const only = matching("only");
        const hide = matching("hide");
        const parts = [];
        if (only.length) parts.push(["any", ...only]);
        if (hide.length) parts.push(["!", ["any", ...hide]]);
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
    // Route sections record everything but bridges and tunnels; the overview's own bridges
    // and tunnels record only that (carries "struct"), so the legend's filters for other
    // categories leave them alone, and its bridge and tunnel filter leaves sections alone.
    // [id, source, filter, from zoom, to zoom, width scale, only when colouring by, carries]
    function railwayLayerGroups(manifest) {
        const detail = manifest.detail_min_zoom;
        const tracks = manifest.tracks_min_zoom;
        const isSection = ["==", ["get", "sec"], 1];
        const isService = ["has", "service"];
        const isTrack = ["all", ["!", isSection], ["!", isService]];
        return [
            ["detail-service", "detail", isService, detail, undefined, 0.6],
            ["overview-sections", "overview", isSection, undefined, detail, 1, undefined, "no-struct"],
            ["detail-sections", "detail", isSection, detail, tracks, 1, undefined, "no-struct"],
            ["detail-tracks", "detail", isTrack, tracks, undefined, 1],
            ["overview-structures", "overview", ["has", "st"], undefined, detail, 1.6, "struct", "struct"],
            ["detail-structures", "detail", ["all", isTrack, ["has", "struct"]], detail, tracks, 1.6, "struct"],
        ];
    }

    // Outlines first, under every line, so an outline never covers the line next to it.
    function railwayLayers(manifest, colouring) {
        const groups = railwayLayerGroups(manifest);
        const layer = ([id, source, filter, minzoom, maxzoom, , only, carries], suffix, paint) => {
            const l = {
                id: `${id}-${suffix}`, type: "line", source, paint, metadata: { only, carries },
                layout: { "line-cap": only ? "butt" : "round", "line-join": "round", visibility: only ? "none" : "visible" },
            };
            if (filter) l.filter = filter;
            if (minzoom !== undefined) l.minzoom = glZoom(minzoom);
            if (maxzoom !== undefined) l.maxzoom = glZoom(maxzoom);
            return l;
        };
        return [
            ...groups.map(g => layer(g, "casing", {
                "line-color": "#1a1a1a", "line-opacity": 0.75, "line-width": railwayWidth(g[5], 1),
            })),
            ...groups.map(g => {
                const l = layer(g, "line", { "line-color": colouring.colour, "line-width": railwayWidth(g[5]) });
                l.layout["line-sort-key"] = colouring.sortKey;
                return l;
            }),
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
        let generation = 0;   // which view the latest block request was for
        let shownKeys = "";   // the blocks in the detail source now
        const blockCache = new LruCache(RAILWAY_BLOCK_CACHE_LIMIT);

        const glMap = () => layer && layer.getMaplibreMap();
        const loadBlock = key => cachedLoad(blockCache, key,
            () => fetchJson(new URL(`blocks/${key}.geojson`, indexUrl), `Railway block ${key}`));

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
                sources: {
                    overview: { type: "geojson", data: new URL("overview.geojson", indexUrl).href },
                    detail: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
                },
                layers,
            } }).addTo(map);
            const gl = glMap();
            styleReady = new Promise(resolve => {
                if (gl.getLayer(lineIds[0])) resolve();
                else gl.once("style.load", resolve);
            });
            styleReady.then(updateDetail);
        }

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
        function setStates(states) {
            filters[colouring] = states;
            saveSetting(RAILWAYS_FILTER_STORAGE_KEY, JSON.stringify(filters));
            styleReady.then(applyFilter);
            lineInfo.hide();
            renderRailwayLegend();
            markFilteredInPicker();
        }

        // Beside each colouring in the picker whose legend has rows filtered, the same icons
        // as on its rows: an eye if some are shown alone, a crossed-out eye if some are hidden.
        const isFiltered = name => colourings[name].rows.some(r => statesOf(name)[r.key]);
        const PICKER_ICONS = [
            ["only", "fa-eye", "Some rows shown alone"],
            ["hide", "fa-eye-slash", "Some rows hidden"],
        ];
        function markFilteredInPicker() {
            for (const name of Object.keys(colourings)) {
                const label = document.querySelector(`label[for="map-railways-${name}"]`);
                if (!label) continue;
                label.querySelectorAll(".picker-filtered").forEach(i => i.remove());
                const used = new Set(Object.values(statesOf(name)));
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
        const records = (l, prop) => l.metadata.carries === "struct" ? prop === "struct"
            : l.metadata.carries === "no-struct" ? prop !== "struct" : true;
        function applyFilter() {
            const gl = glMap();
            if (!gl || colouring === "off") return;
            const extras = Object.entries(colourings)
                .map(([name, c]) => [name, railwayRowFilter(c, statesOf(name))])
                .filter(([, f]) => f);
            for (const l of layers) {
                const parts = [l.filter, ...extras.filter(([name]) => records(l, name)).map(([, f]) => f)].filter(Boolean);
                gl.setFilter(l.id, parts.length > 1 ? ["all", ...parts] : parts[0] || null);
            }
        }

        // The other colourings with rows filtered, whose filters apply here too.
        const otherFiltered = () => Object.keys(colourings).filter(name => name !== colouring && isFiltered(name));

        function renderRailwayLegend() {
            if (colouring === "off") return legendPanel.hide();
            const c = colourings[colouring];
            const states = statesOf(colouring);
            const anyOnly = c.rows.some(r => states[r.key] === "only");
            let html = `<div class="legend-title">${c.title}</div>`;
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
            const changed = c.rows.some(r => states[r.key]);
            html += `<div class="legend-note">Click a row: show only &rarr; hide &rarr; as normal` +
                (changed ? ` &middot; <a href="#" data-filter-reset>show all</a>` : "") + `</div>`;
            const others = otherFiltered();
            if (others.length) {
                html += `<div class="legend-note">Also filtered by ${others.map(name => colourings[name].label).join(", ")}` +
                    ` &middot; <a href="#" data-filter-reset-others>clear</a></div>`;
            }
            const zoom = map.getZoom();
            if (zoom < index.detail_min_zoom) html += `<div class="legend-note">One line per route &middot; zoom in for sidings and yards</div>`;
            else if (zoom < index.tracks_min_zoom) html += `<div class="legend-note">One line per route &middot; zoom in for each track</div>`;
            legendPanel.show(html);
        }

        // Each click moves a row on: shown as normal -> shown alone -> hidden -> as normal.
        const NEXT_STATE = { "": "only", only: "hide", hide: "" };
        function legendClick(target) {
            if (colouring === "off") return false;
            if (target.closest("[data-filter-reset]")) {
                setStates({});
                return true;
            }
            if (target.closest("[data-filter-reset-others]")) {
                // Set to none, not forgotten, or their defaults would come back.
                filters = Object.fromEntries(Object.keys(colourings).map(name => [name, name === colouring ? statesOf(name) : {}]));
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
            if ((e.key === "Enter" || e.key === " ") && e.target.closest("[data-filter-key]")) {
                e.preventDefault();
                const key = e.target.closest("[data-filter-key]").dataset.filterKey;
                legendClick(e.target);
                // The legend is redrawn: keep the keyboard on the same row.
                const again = [...legendPanel.div.querySelectorAll("[data-filter-key]")].find(r => r.dataset.filterKey === key);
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

        function describe(p) {
            // A route section's tracks can have different speeds: fast and slow lines.
            const speed = !p.mph ? "speed not recorded"
                : p.mph_min ? `${fmt.format(p.mph_min)}–${fmt.format(p.mph)} mph` : `${fmt.format(p.mph)} mph`;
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
                p.elr ? `ELR ${escapeHtml(p.elr)}` : null,
                p.id ? `OSM way ${escapeHtml(p.id)}` : null,
            ];
            return `<strong>${p.name ? escapeHtml(p.name) : "Unnamed line"}</strong><br>` +
                `${tracks} &middot; ${speed}<br>` +
                `${elec}<br>` +
                (infra ? `${infra}<br>` : "") +
                `<span class="text-muted">${[...hoverRow(p, "about"), ...ids].filter(Boolean).join(" &middot; ")}</span>`;
        }

        // Shows the line under the mouse, if any. Returns whether there was one.
        function hover(e) {
            const found = findLine(e);
            if (found) lineInfo.show(describe(found));
            else lineInfo.hide();
            return Boolean(found);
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
            fetchJson(indexUrl, "Railway data").then(manifest => {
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

    radioPicker("Colour map by", "colouring",
        Object.fromEntries(Object.entries(MODES).map(([name, mode]) => [name, mode.label])), name => setMode(name));
    railways.addControl();

    function setMode(name) {
        if (!Object.hasOwn(MODES, name)) name = "none";
        const previous = MODES[currentMode];
        previous.hide();

        currentMode = name;
        const mode = MODES[name];
        saveSetting(STORAGE_KEY, name);
        history.replaceState(null, "", name === "none" ? location.pathname + location.search : `#${name}`);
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
        const name = location.hash.slice(1) || "none";
        if (name !== currentMode) setMode(name);
    });

    // A link like /#density or /#elevation wins over the remembered choice.
    setMode(location.hash.slice(1) || loadSetting(STORAGE_KEY) || "none");
})();
