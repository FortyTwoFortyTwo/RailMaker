// Railway lines from OpenStreetMap, built by build_railways: an overview of the route
// sections for small scales, and full-detail blocks (sections, tracks, sidings and yards)
// from detail_min_zoom, of which only those on screen are downloaded. They're drawn by
// their own MapLibre map, above the colour layers and the base map's roads and under its
// names, coloured by one of the categories (electrification, line speed, number of tracks,
// operator and so on) that index.json lists with their labels and colours. Like the base
// map, the pane ignores the mouse; hover asks MapLibre what's under the pointer instead.

import { ESRI_VECTOR_URL, hideTownNames, map, mapEl } from "../common/basemap.js";
import { gradientScale, panel, radioPicker } from "../common/panels.js";
import { nearestOnLine } from "../editing/geometry.js";
import { changedLines, changedOverview, changedStations, nearestOn, tracksAlong } from "../editing/project-lines.js";
import { railwayDescriber } from "./railway-hover.js";
import {
    colourOfValue, highlightLayers, passesFilter, railwayColourings, railwayLayers, railwayRange, railwayRowFilter, rangeFraction,
    rangeValue,
} from "./railway-style.js";
import {
    LruCache, cachedLoad, escapeHtml, fetchJson, fmt, loadSetting, once, saveSetting,
} from "../common/util.js";

map.createPane("railways");
map.getPane("railways").style.zIndex = 260;
map.getPane("railways").style.pointerEvents = "none";

const RAILWAYS_STORAGE_KEY = "railmaker.railways";
const RAILWAYS_FILTER_STORAGE_KEY = "railmaker.railways.filters";
export const RAILWAYS_ATTRIBUTION = 'Railways &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const RAILWAY_BLOCK_CACHE_LIMIT = 96;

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
let describer = null; // from railwayDescriber, likewise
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

// The blocks that exist touching a box, west, south, east, north.
function blocksIn(west, south, east, north) {
    const size = index.block_deg;
    const keys = [];
    for (let bx = Math.floor(west / size); bx <= Math.floor(east / size); bx++) {
        for (let by = Math.floor(south / size); by <= Math.floor(north / size); by++) {
            if (index.available.has(`${bx}_${by}`)) keys.push(`${bx}_${by}`);
        }
    }
    return keys;
}

// The features of some blocks by id. A line crossing block edges is in each block.
const loadFeatures = keys => Promise.all(keys.map(loadBlock)).then(blocks =>
    new Map(blocks.flatMap(block => block.features.map(f => [f.id, f]))));

// Puts the project's lines in place of the map's own, by id.
function withProjectLines(byId) {
    for (const [id, line] of projectLines.detail) {
        if (line) byId.set(id, line);
        else byId.delete(id);
    }
    return byId;
}

// Loads the blocks on screen (when zoomed in far enough) into the detail source, with the
// project's lines in place of their own.
function updateDetail() {
    const gl = glMap();
    if (!gl || !index || colouring === "off" || !gl.getSource("detail")) return;
    const thisGeneration = ++generation;
    if (map.getZoom() < index.detail_min_zoom) return;
    const b = map.getBounds();
    const keys = blank ? [] : blocksIn(b.getWest(), b.getSouth(), b.getEast(), b.getNorth());
    const joined = `${projectVersion}:${keys.join(",")}`;
    if (joined === shownKeys) return; // the same blocks as already shown
    loadFeatures(keys).then(byId => {
        if (thisGeneration !== generation) return; // the view has moved on
        shownLines = withProjectLines(byId);
        gl.getSource("detail").setData(collection([...shownLines.values()]));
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
            detail: { type: "geojson", data: collection([]) },
            highlight: { type: "geojson", data: collection(highlighted) },
            stations: { type: "geojson", data: dataUrl("stations.geojson") },
        },
        layers: [...HIGHLIGHT_LAYERS, ...layers],
    } }).addTo(map);
    const gl = glMap();
    styleReady = new Promise(resolve => {
        if (gl.getLayer(lineIds[0])) resolve();
        else gl.once("style.load", resolve);
    });
    styleReady.then(() => {
        updateDetail();
        updateOverview();
        updateStations();
    });
    gl.on("idle", () => reportTowns()); // the stations loaded, or filtered differently
}

// ------------------------------------------------------- the user's project
const collection = features => ({ type: "FeatureCollection", features });
const HIGHLIGHT_LAYERS = highlightLayers();
let highlighted = [];
let blank = false;      // whether the project leaves out the map's own railways
let projectVersion = 0; // counts the changes shown, so the detail source is filled again
const NO_CHANGES = { detail: new Map(), overview: null };
let projectLines = NO_CHANGES; // from changedLines
let overviewChanged = false; // whether the overview source has changes in it
let shownLines = new Map(); // what the detail source has, by id
let stationChanges = new Map(); // the project's changes to stations
let changedPlaces = null; // from changedStations, if there are any
let stationsReplaced = false; // whether the stations source has changes in it
// Each line changed so far: where it is on the map (see changedLines).
const lineContexts = new Map();
const BLOCK_MARGIN_DEG = 0.002; // a route section is this near its tracks

const loadOverview = once(() => Promise.all([
    fetchJson(dataUrl("overview.geojson"), "Railway overview"),
    fetchJson(dataUrl(index.overview_ids), "Railway overview's lines"),
]));

// The box some coordinates are in, and a little more: west, south, east, north.
function boxAround(coordinates) {
    const lngs = coordinates.map(c => c[0]);
    const lats = coordinates.map(c => c[1]);
    const low = list => list.reduce((a, b) => Math.min(a, b)) - BLOCK_MARGIN_DEG;
    const high = list => list.reduce((a, b) => Math.max(a, b)) + BLOCK_MARGIN_DEG;
    return [low(lngs), low(lats), high(lngs), high(lats)];
}
const blocksAround = coordinates => blocksIn(...boxAround(coordinates));

// A route section's tracks, as the map has them.
async function membersOf(section) {
    const around = await loadFeatures(blocksAround(section.geometry.coordinates));
    return section.properties.ways.map(way => around.get(way)).filter(Boolean);
}

async function findContext({ id, original }) {
    const near = await loadFeatures(blocksAround(original.coordinates));
    const sections = [...near.values()].filter(f => f.properties.ways && f.properties.ways.includes(id));
    return {
        feature: near.get(id) || null,
        sections: await Promise.all(sections.map(async section => ({ section, members: await membersOf(section) }))),
    };
}

// Draws a project's changes (Map of id -> change, see project.js) over the map's own lines, or
// without those if it's blank. Each call needs a Map of its own if either is different.
// Resolves with the ids of the changed lines and stations this map data doesn't have.
let latestChanges = null;
export async function showChanges(changes, isBlank) {
    latestChanges = changes;
    const ofType = type => new Map([...changes].filter(([, c]) => c.type === type));
    const lineChanges = ofType("line");
    // One at a time: together they could be all over the country.
    for (const change of lineChanges.values()) {
        if (change.action === "add") continue;
        if (!lineContexts.has(change.id)) lineContexts.set(change.id, await findContext(change));
        if (latestChanges !== changes) return null; // changed again meanwhile
    }
    const contexts = new Map([...lineChanges.values()].filter(c => c.action !== "add").map(({ id }) => [id, lineContexts.get(id)]));
    // The same changes as before are kept as they are, whatever else has changed.
    const stations = ofType("station");
    const same = isBlank === blank && stations.size === stationChanges.size && [...stations].every(([id, c]) => stationChanges.get(id) === c);
    if (!same) {
        const places = isBlank ? changedStations([], stations)
            : stations.size ? changedStations((await loadStations()).features, stations) : null;
        if (latestChanges !== changes) return null;
        stationChanges = stations;
        changedPlaces = places;
    }
    blank = isBlank;
    projectLines = lineChanges.size ? changedLines(lineChanges, index.categories, contexts) : NO_CHANGES;
    projectVersion++;
    lineInfo.hide();
    if (layer) {
        await styleReady;
        updateDetail();
        if (!same) updateStations();
        await updateOverview();
    }
    if (!same) stationsChanged();
    return [...[...contexts].filter(([, { feature }]) => !feature).map(([id]) => id), ...(changedPlaces ? changedPlaces.missing : [])];
}

function updateStations() {
    if (!changedPlaces && !stationsReplaced) return;
    stationsReplaced = Boolean(changedPlaces);
    glMap().getSource("stations").setData(changedPlaces ? collection(changedPlaces.features) : dataUrl("stations.geojson"));
}

async function updateOverview() {
    const version = projectVersion;
    const source = glMap().getSource("overview");
    const { overview } = projectLines;
    // Map data built before overview_ids.json was added: changes show once zoomed in.
    const isMerged = Boolean(overview && index.overview_ids);
    if (!blank && !isMerged && !overviewChanged) return;
    const data = blank ? collection(overview ? overview.features : [])
        : isMerged ? changedOverview(...await loadOverview(), overview) : dataUrl("overview.geojson");
    if (version !== projectVersion) return;
    overviewChanged = blank || isMerged;
    source.setData(data);
}

// Lines and stations to mark on the map, as features with mark: "changed", "removed" or "selected".
export function highlight(features) {
    highlighted = features;
    if (layer) styleReady.then(() => glMap().getSource("highlight").setData(collection(highlighted)));
}

// The ids of the tracks under the mouse: one, or all along a route section when zoomed out to
// those. None if there's no line, or it's too far out to tell.
export async function tracksAt(e) {
    const line = map.getZoom() >= index.detail_min_zoom ? findLine(e) : null;
    return line ? tracksOf([line]) : [];
}
// The ids of the tracks some lines drawn stand for, given their properties: themselves, or all
// those along a route section.
async function tracksOf(lines) {
    const ids = new Set(lines.filter(line => !line.sec).map(({ id }) => id));
    const drawn = new Set(lines.filter(line => line.sec).map(({ ways }) => ways)); // as JSON, from MapLibre
    if (!drawn.size) return [...ids];
    const b = map.getBounds();
    const shown = await loadFeatures(blocksIn(b.getWest(), b.getSouth(), b.getEast(), b.getNorth()));
    const sections = new Map();
    for (const f of [...shown.values(), ...projectLines.detail.values()]) {
        if (f && f.properties.ways) sections.set(JSON.stringify(f.properties.ways), f);
    }
    for (const ways of drawn) {
        const section = sections.get(ways);
        const along = section ? tracksAlong(section, await membersOf(section)) : [];
        for (const id of along.length ? along : JSON.parse(ways)) ids.add(id);
    }
    return [...ids];
}
// The ids of all the tracks and stations shown that are at least partly in a box on the map,
// given two opposite corners: { line: [...], station: [...] }.
export async function allIn(corners) {
    const gl = glMap();
    if (!gl || colouring === "off" || !lineIds.length || !gl.getLayer(lineIds[0])) return { line: [], station: [] };
    const [a, b] = corners.map(({ lng, lat }) => gl.project([lng, lat]));
    const area = [[Math.min(a.x, b.x), Math.min(a.y, b.y)], [Math.max(a.x, b.x), Math.max(a.y, b.y)]];
    const found = layers => gl.queryRenderedFeatures(area, { layers }).map(f => f.properties);
    return {
        station: [...new Set(found(STATION_HOVER_LAYERS).filter(p => !p.pf).map(({ id }) => id))],
        line: map.getZoom() < index.detail_min_zoom ? [] : await tracksOf(found(lineIds).filter(p => !p.st)),
    };
}
// The tracks of the route sections some tracks run along, them included.
export async function routeOf(lines) {
    const ids = new Set(lines.map(({ id }) => id));
    for (const { id, coordinates } of lines) {
        for (const f of (await loadFeatures(blocksAround(coordinates))).values()) {
            if (!f.properties.ways || !f.properties.ways.includes(id)) continue;
            const along = tracksAlong(f, await membersOf(f));
            if (along.includes(id)) along.forEach(way => ids.add(way));
        }
    }
    return [...ids];
}
// The lines within some metres of a place, and not much further from it than the nearest, which
// comes first: [{ id, coordinates }, ...]. Whether or not they're on screen.
const AS_NEAR_M = 15;
export async function linesNear(place, reach) {
    const lines = withProjectLines(await loadFeatures(blank ? [] : blocksAround([place])));
    const near = [...lines].filter(([, { geometry, properties }]) => geometry.type === "LineString" && !properties.sec && !properties.pf)
        .map(([id, { geometry: { coordinates } }]) => ({ id, coordinates, distance: nearestOn(place, coordinates, 0).distance }))
        .sort((a, b) => a.distance - b.distance);
    return near.filter(({ distance }) => distance <= Math.min(reach, near[0].distance + AS_NEAR_M));
}
// What's on a line, or several end to end (given their ids), that has to stay where it is:
// { fixed: where its stations and junctions are, as metres along it, stations: which of those are just
// stations, joins: whether each end meets another line }.
const JUNCTION_M = 1;
const STATION_M = 30; // how far a station open to trains can be from its line, on the map
export async function fixedOn(ids, coordinates) {
    const [lines] = await Promise.all([loadFeatures(blank ? [] : blocksAround(coordinates)).then(withProjectLines), loadStations()]);
    const [west, south, east, north] = boxAround(coordinates);
    const isNear = ([lng, lat]) => lng > west && lng < east && lat > south && lat < north;
    const fixed = [];
    const fix = (place, reach) => {
        const { distance, along } = isNear(place) ? nearestOnLine(place, coordinates) : { distance: Infinity };
        if (distance <= reach) fixed.push(along);
    };
    const ends = [coordinates[0], coordinates[coordinates.length - 1]];
    const joins = [false, false];
    for (const [other, { geometry, properties }] of lines) {
        if (ids.includes(other) || geometry.type !== "LineString" || properties.sec || properties.pf || properties.st) continue;
        const theirs = geometry.coordinates;
        if (!theirs.some(isNear)) continue;
        fix(theirs[0], JUNCTION_M);
        fix(theirs[theirs.length - 1], JUNCTION_M);
        ends.forEach((end, i) => { joins[i] ||= nearestOnLine(end, theirs).distance <= JUNCTION_M; });
        // One of its points is one of theirs, where tracks cross on the level or a switch is.
        const points = new Set(theirs.filter(isNear).map(String));
        coordinates.forEach(point => { if (points.has(String(point))) fix(point, JUNCTION_M); });
    }
    const junctions = [...fixed];
    for (const { geometry, properties } of changedPlaces ? changedPlaces.features : blank ? [] : mapStations) {
        if (!STOPPING_PLACES.includes(properties.place)) continue;
        fix(geometry.coordinates, properties.place === "closed" ? JUNCTION_M : STATION_M);
    }
    const sorted = fixed.sort((a, b) => a - b);
    const apart = sorted.filter((at, i) => !i || at - sorted[i - 1] > JUNCTION_M);
    const stations = apart.filter(at => !junctions.some(other => Math.abs(other - at) <= JUNCTION_M));
    return { fixed: apart, stations, joins };
}
// The map's own feature for a track, given a place on it, or null.
export const originalLineAt = async (id, place) => (await loadFeatures(blocksAround([place]))).get(id) || null;
// The map's own features for some tracks on screen, or of a route section that is, by id.
export async function originalLines(ids) {
    const b = map.getBounds();
    const features = await loadFeatures(blocksIn(b.getWest(), b.getSouth(), b.getEast(), b.getNorth()));
    const beyond = new Set(ids.filter(id => !features.has(id)));
    if (beyond.size) {
        for (const f of [...features.values()]) {
            if (!f.properties.ways || !f.properties.ways.some(way => beyond.has(way))) continue;
            (await loadFeatures(blocksAround(f.geometry.coordinates))).forEach((line, id) => features.set(id, line));
        }
    }
    return new Map(ids.filter(id => features.has(id)).map(id => [id, features.get(id)]));
}
// The id of the station or other place under the mouse, or null.
export function stationAt(e) {
    const station = findStation(e);
    return station && !station.pf ? station.id : null;
}
// The map's own features for some stations, by id.
export const originalStations = ids => loadStations().then(({ features }) => {
    const wanted = new Set(ids);
    return new Map(features.filter(f => wanted.has(f.properties.id)).map(f => [f.properties.id, f]));
});

// What's drawn within a few pixels of a place on screen, in some layers.
const SNAP_PX = 12;
const drawnNear = ({ x, y }, layerIds) => glMap().queryRenderedFeatures(
    [[x - SNAP_PX, y - SNAP_PX], [x + SNAP_PX, y + SNAP_PX]], { layers: layerIds });
// The nearest place on a line shown to a place on the map, if it's within a few pixels:
// { point: [lng, lat], line: its properties }, or null. Ends of lines come first. Leaves out the
// lines with the ids in except.
export function snap(latlng, except = []) {
    const gl = glMap();
    if (!gl || colouring === "off" || map.getZoom() < index.detail_min_zoom || !gl.getLayer(lineIds[0])) return null;
    const near = drawnNear(gl.project([latlng.lng, latlng.lat]), lineIds);
    // A route section stands for its tracks.
    const ids = new Set(near.flatMap(({ properties: l }) => l.sec ? JSON.parse(l.ways) : [l.id]));
    const at = map.latLngToContainerPoint(latlng);
    const reach = map.distance(latlng, map.containerPointToLatLng(at.add([SNAP_PX, 0])));
    let best = null;
    for (const id of ids) {
        const line = except.includes(id) ? null : shownLines.get(id);
        if (!line) continue;
        const found = nearestOn([latlng.lng, latlng.lat], line.geometry.coordinates, reach);
        if (found.distance > reach) continue;
        if (!best || (found.isEnd && !best.isEnd) || (found.isEnd === best.isEnd && found.distance < best.distance)) {
            best = { ...found, line: line.properties };
        }
    }
    return best;
}
// The nearest station shown to a place on the map, if it's within a few pixels: [lng, lat], or
// null, also until stationPoints are known, as lines only go with a station they're exactly at
// and what's drawn is rounded. Tram stops and closed stations count, but not signal boxes, depots or turntables.
const STOPPING_PLACES = ["station", "metro", "tram_stop", "closed"];
export function snapToStation(latlng) {
    const gl = glMap();
    if (!gl || colouring === "off" || !gl.getLayer("stations-dot")) return null;
    const p = gl.project([latlng.lng, latlng.lat]);
    let best = null;
    for (const { properties } of drawnNear(p, ["stations-dot", "places-dot"])) {
        const point = STOPPING_PLACES.includes(properties.place) && stationPoints().get(properties.id);
        if (!point) continue;
        const at = gl.project(point);
        const distance = Math.hypot(at.x - p.x, at.y - p.y);
        if (distance <= SNAP_PX && (!best || distance < best.distance)) best = { point, distance };
    }
    return best && best.point;
}
// Where each station is, by id, with the project's changes: empty until they've loaded.
let pointsOf = { features: null, points: new Map() };
function stationPoints() {
    const features = changedPlaces ? changedPlaces.features : mapStations;
    if (features !== pointsOf.features) {
        pointsOf = { features, points: new Map((features || []).map(f => [f.properties.id, f.geometry.coordinates])) };
    }
    return pointsOf.points;
}
export const whenLoaded = () => loadIndex().then(() => index);
// Gets ready for editing: turns the railways on, if they're off, and loads where the stations
// are, for stationPoints.
export function turnOn() {
    loadStations().catch(err => console.error(err));
    if (colouring !== "off") return;
    set(Object.keys(colourings)[0]);
    changed();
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
        for (const l of HIGHLIGHT_LAYERS) gl.setLayoutProperty(l.id, "visibility", on ? "visible" : "none");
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
let resetting = "resetFilters" in mapEl.dataset;
if (resetting) saveSetting(RAILWAYS_FILTER_STORAGE_KEY, "{}");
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
    changed();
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
function layerFilter(l) {
    const extras = Object.entries(colourings)
        .map(([name, c]) => [name, railwayRowFilter(c, statesOf(name))])
        .filter(([, f]) => f);
    const hidden = hiddenPlaces();
    // Platforms have their station's place, so they're hidden with it.
    const placeFilter = hidden.length && (l.source === "stations" || l.id.startsWith("platforms-"))
        ? ["!", ["in", ["get", "place"], ["literal", hidden]]] : null;
    const parts = [l.filter, ...extras.filter(([name]) => records(l, name)).map(([, f]) => f), placeFilter]
        .filter(f => f !== null && f !== undefined);
    return parts.length > 1 ? ["all", ...parts] : parts[0] || null;
}
function applyFilter() {
    const gl = glMap();
    if (!gl || colouring === "off") return;
    for (const l of layers) gl.setFilter(l.id, layerFilter(l));
    stationsChanged();
}

// Every station the filters leave shown, in view or not, as GeoJSON features: those drawn
// as stations (metro and closed ones too, if shown), and tram stops. With the railways off
// or zoomed out too far to draw them, the ones that would be.
let mapStations = null; // the map's own, once they've loaded
const loadStations = once(() => loadIndex().then(() => fetchJson(dataUrl("stations.geojson"), "Stations")).then(stations => {
    mapStations = stations.features;
    return stations;
}));
export function shownStations() {
    return loadStations().then(({ features }) => {
        const all = railwayLayers(index, Object.values(colourings)[0]);
        const filterOf = id => layerFilter(all.find(l => l.id === id));
        const stations = filterOf("stations-dot");
        const places = filterOf("places-dot"); // signal boxes, depots and turntables too
        return (changedPlaces ? changedPlaces.features : features).filter(({ properties }) =>
            passesFilter(properties.place === "tram_stop" ? places : stations, properties));
    });
}
let stationsChanged = () => {};
// Calls back whenever the filters may have changed which stations are shown.
export function onStationsChanged(callback) {
    stationsChanged = callback;
}

let changed = () => {};
// Calls back whenever the user changes the colouring or filters, for the page's link.
export function onChanged(callback) {
    changed = callback;
}

// ---------------------------------------------------------- the page's link
// The link's parts (see link.js) for the railways are railways=colouring (or off), then for
// each colouring whose filters aren't its defaults, and the places:
//   only.name=key,key   the rows shown alone
//   hide.name=key,key   the rows hidden
//   range.name=from,to  the range, either left empty for no limit
//   show.name=all       none of those, where the defaults have some
// With railways given, filters that aren't are the defaults, not those remembered.
const MISSING_KEY = "-"; // stands for the key of the row for lines without a value, ""
let linked = null; // the last link's parts for the railways, for once the index has loaded

// A colouring's parts for its rows' states.
function filterParts(c, states) {
    const parts = [];
    for (const state of ["only", "hide"]) {
        const keys = c.rows.map(r => r.key).filter(key => states[key] === state);
        if (keys.length) parts.push([`${state}.${c.prop}`, keys.map(key => key || MISSING_KEY).join(",")]);
    }
    const range = railwayRange(c, states);
    if (range) parts.push([`range.${c.prop}`, range.map(v => v === null ? "" : v).join(",")]);
    return parts;
}
export function linkParts() {
    if (!describer) return linked ? [...linked] : []; // not loaded yet: as they came
    const parts = [["railways", colouring]];
    for (const [name, c] of Object.entries(colourings)) {
        const now = filterParts(c, statesOf(name));
        const usual = filterParts(c, c.defaults);
        if (JSON.stringify(now) === JSON.stringify(usual)) continue;
        parts.push(...(now.length ? now : [[`show.${name}`, "all"]]));
    }
    const places = hiddenPlaces();
    if (places.length) parts.push([`hide.${PLACES_KEY}`, places.join(",")]);
    return parts;
}

const FILTER_PART = /^(only|hide|range|show)\.(\w+)$/;
// The filters a link's parts give, as in filters above.
function filtersFrom(parts) {
    const found = {};
    for (const [part, value] of parts) {
        const [, kind, name] = part.match(FILTER_PART) || [];
        if (!kind) continue;
        const states = found[name] = found[name] || {};
        const items = value.split(",");
        if (kind === "range") {
            const ends = items.map(v => v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
            if (ends.length === 2) states.range = ends;
        } else if (kind !== "show") {
            for (const key of items) states[key === MISSING_KEY ? "" : key] = kind;
        }
    }
    return found;
}
// Shows what a link says of the railways, if it does: once the index has loaded, if it hasn't.
// A hard refresh keeps the link's colouring, but takes its filters out.
export function followLink(parts) {
    const reset = resetting;
    resetting = false; // only for the link the page was opened with
    if (!parts.has("railways")) return;
    linked = new Map([...parts].filter(([part]) => part === "railways" || FILTER_PART.test(part)));
    if (reset && linked.size > 1) {
        linked = new Map([["railways", parts.get("railways")]]);
        changed();
    }
    filters = filtersFrom(linked);
    saveSetting(RAILWAYS_FILTER_STORAGE_KEY, JSON.stringify(filters));
    if (!describer) return; // addControl shows it
    set(linked.get("railways"));
    markFilteredInPicker();
    stationsChanged(); // even with the railways off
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
        html += gradientScale(c.scale, { bar, attrs: ` data-range-scale title="Drag to pick a range of ${escapeHtml(c.range.unit)}"` });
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

const recoloured = [];
// Calls back whenever the lines are coloured by something else, whoever chose it.
export function onRecoloured(callback) {
    recoloured.push(callback);
}
// What one of the values for bridges, tunnels and so on is called, in the middle of a sentence.
export const structureName = struct => colourOfValue(index.categories.struct, struct).label.toLowerCase();
// What the lines are coloured by now: { label, of: the { colour, label } for a line's properties }, or
// null if they're off.
export const colouringNow = () => colouring === "off" ? null : {
    label: index.categories[colouring].label,
    of: properties => colourOfValue(index.categories[colouring], properties[colouring]),
};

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
    recoloured.forEach(callback => callback());
}

// Shows the station, platform or line under the mouse, if any. Returns whether there
// was one.
function hover(e) {
    const station = findStation(e);
    const found = station ? null : findLine(e);
    if (station) lineInfo.show(station.pf ? describer.describePlatform(station) : describer.describeStation(station));
    else if (found) lineInfo.show(describer.describe(found));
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

const loadIndex = once(() => fetchJson(indexUrl, "Railway data", { cache: "no-cache" }).then(manifest => {
    index = { ...manifest, available: new Set(manifest.blocks) };
    colourings = railwayColourings(manifest.categories);
    describer = railwayDescriber(manifest.categories);
}));

// The picker comes with the index, which says what lines can be coloured by.
function addControl() {
    loadIndex().then(() => {
        const options = { off: "Off" };
        for (const [name, c] of Object.entries(colourings)) options[name] = c.label;
        radioPicker("Railways", "railways", options, name => {
            set(name);
            changed();
        });
        set(linked ? linked.get("railways") : loadSetting(RAILWAYS_STORAGE_KEY));
        markFilteredInPicker();
    }).catch(err => {
        console.error(err);
        lineInfo.show("Couldn't load the railway data.");
    });
}

map.on("moveend", updateDetail);
map.on("zoomend", renderRailwayLegend);
export { addControl, hover };
