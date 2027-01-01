// The Leaflet map and the street map under and over everything else on it.

import { fetchJson, glZoom } from "./util.js";

export const mapEl = document.getElementById("map");

// Mainland Great Britain, from the Lizard to Dunnet Head and Ardnamurchan to Lowestoft.
// The map opens fitted to this, so it's centred on GB rather than GB and Ireland.
const GB_BOUNDS = L.latLngBounds([49.9, -6.4], [58.7, 1.8]);
export const map = L.map(mapEl, {
    minZoom: 5,
    maxZoom: 18,
    // Room to pan to the Western Isles, Shetland and the Channel, not across Ireland.
    maxBounds: [[48.5, -11.0], [62.0, 5.0]],
});
map.fitBounds(GB_BOUNDS, { padding: [20, 20] });

// Esri World Street Map as vector tiles (no API key required), drawn by MapLibre. Vector
// tiles let us drop label types one by one, which the image tiles can't.
export const ESRI_VECTOR_URL = "https://basemaps.arcgis.com/arcgis/rest/services/World_Basemap_v2/VectorTileServer";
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
export const layerGroup = layer => layer.id.split("/")[0];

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
export function showRoads(shown) {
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
export function hideTownNames(names) {
    hiddenTowns = names;
    applyHiddenTowns();
}

// Resolves with the street map's style once it's drawn; rejects if it can't be.
export const streetMapDrawn = streetMapStyle()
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
