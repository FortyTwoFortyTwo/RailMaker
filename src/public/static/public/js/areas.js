// The colourings of the country's areas: population, jobs and commuting. Each is light where
// there are few and strong where there are many, in green close to a station, through
// yellow, to red far from any (see distance.js).

import { map, mapEl } from "./basemap.js";
import {
    GRADIENTS, LAND_KM, cssColour, distanceColours, isNoStation, legendColours, stationKm, updateStations,
} from "./distance.js";
import { gradientScale } from "./panels.js";
import { placeAt, placeAtGrid } from "./places.js";
import { escapeHtml, fetchJson, fmt, fmtTenths, glZoom, loadSetting, once } from "./util.js";
import { inWater, setWater } from "./water.js";

const OUTPUT_AREAS_URL = new URL(mapEl.dataset.outputAreasUrl, location.href);
const JOBS_URL = new URL(mapEl.dataset.jobsUrl, location.href);
export const JOBS_STORAGE_KEY = "railmaker.jobCategory";

// The country's areas as polygons, in vector tiles built by build_output_areas and drawn by
// a MapLibre map of their own, over the base map's areas and under its roads:
//   zones: LSOAs (England and Wales) and data zones (Scotland), ~1,500 people each, numbered
//     from 1 by their place in zones.json. They're coloured by a value given to each here in
//     the browser (its feature state), so colouring them by something else needs no new tiles.
//   areas: census output areas, ~300 people each, for population when zoomed in. Each has its
//     own code, density and population.
export const AREAS_ATTRIBUTION = "Population: ONS Census (England &amp; Wales), NRS Scotland&rsquo;s Census &middot; Area boundaries: ONS, NRS &middot; Contains OS data &copy; Crown copyright and database right";
export const JOBS_ATTRIBUTION = "Jobs: ONS Business Register and Employment Survey (Nomis)";

map.createPane("areas");
map.getPane("areas").style.zIndex = 205;
// Faded as a whole, not per area, or the outlines that smooth the edges would show.
map.getPane("areas").style.opacity = 0.8;
map.getPane("areas").style.pointerEvents = "none";

// The tiles there are; others are sea, and answered as empty rather than asked for.
maplibregl.addProtocol("areas", ({ url }, { signal }) => {
    const [layer, tile] = url.slice("areas://".length).split(/\/(.*)/);
    if (!areas.tiles[layer].has(tile)) return Promise.resolve({ data: new ArrayBuffer(0) });
    return fetch(new URL(`${layer}/${tile}.pbf?v=${areas.built}`, OUTPUT_AREAS_URL), { signal }).then(r => {
        if (!r.ok) throw new Error(`Map areas ${layer}/${tile} failed to load (${r.status})`);
        return r.arrayBuffer().then(data => ({ data }));
    });
});

// A scale's stops are the values it's labelled at, evenly spaced from the lightest colour to
// the strongest.
const strengthAt = (stops, i) => i / (stops.length - 1);

// How the distance from a station is coloured, chosen in their legend.
export const GRADIENT_STORAGE_KEY = "railmaker.distanceGradient";
export let gradientName;
export function setGradient(name) {
    gradientName = Object.hasOwn(GRADIENTS, name) ? name : "dense";
}
setGradient(loadSetting(GRADIENT_STORAGE_KEY));
// Its changes are handled in map.js, as the legend is redrawn with each.
const gradientSelect = () =>
    `<select class="form-select form-select-sm gradient-select" aria-label="How distance from a station is coloured">` +
    Object.entries(GRADIENTS).map(([name, { label }]) =>
        `<option value="${name}"${name === gradientName ? " selected" : ""}>${escapeHtml(label)}</option>`).join("") + `</select>`;

// The MapLibre colour for a value on a scale, in an area whose distance from a station is in
// its feature state (clear until it is). Values are blended between neighbouring stops on a
// log scale (they span several orders of magnitude), of one more than each so a stop can be
// 0. Both are held at the end colours beyond the first and last.
const scaleColour = (stops, value) => ["case", ["==", ["feature-state", "km"], null], "rgba(0,0,0,0)",
    ["interpolate", ["linear"], ["ln", ["+", 1, value]], ...stops.flatMap((v, i) => [Math.log1p(v),
        ["interpolate", ["linear"], ["to-number", ["feature-state", "km"], 0],
            ...distanceColours(GRADIENTS[gradientName], strengthAt(stops, i))
                .flatMap(([km, colour]) => [km, cssColour(colour)])]])]];
// The scale as a gradient two ways: the values up it, and the distances across, evenly
// spaced. Each value's colours fade in over the ones below, up to its own place.
function densityScale(stops) {
    const gradient = GRADIENTS[gradientName];
    const { ticks } = gradient;
    const layers = stops.map((_, i) => {
        const colours = legendColours(gradient, strengthAt(stops, i))
            .map(([at, colour]) => `${cssColour(colour)} ${at * 100}%`);
        const fade = i === 0 ? "" : `;mask-image:linear-gradient(to top, transparent ${strengthAt(stops, i - 1) * 100}%, #000 ${strengthAt(stops, i) * 100}%)`;
        return `<div style="background:linear-gradient(to right, ${colours.join(",")})${fade}"></div>`;
    }).join("");
    const labels = stops.map((v, i) => [i === stops.length - 1 ? `${fmt.format(v)}+` : fmt.format(v), "transparent"]);
    const distances = ticks.map((km, i) => `<div>${km}${i === ticks.length - 1 ? "+" : ""}</div>`).join("");
    return gradientSelect() + `<div class="distance-scale" style="--distances:${ticks.length}">` +
        gradientScale(labels, { bar: `<div class="distance-layers">${layers}</div>` }) +
        `<div class="distance-labels">${distances}</div></div>` +
        `<div class="legend-note zone-note">Across: km to the nearest station or tram stop shown, not over wide water${gradient.note ? `. ${gradient.note}` : ""}</div>`;
}

let areas = null;      // the manifest and zones.json, once loaded
export let areasLayer = null; // the MapLibre layer, made when first shown

export const loadAreas = once(() => Promise.all([
    fetchJson(OUTPUT_AREAS_URL, "Map areas"),
    fetchJson(new URL("zones.json", OUTPUT_AREAS_URL), "Map zones"),
    // Data from before there was one works without it, measuring over water.
    fetchJson(new URL("water.json", OUTPUT_AREAS_URL), "Map water").catch(err => console.warn(err)),
]).then(([manifest, zones, water]) => {
    if (water) setWater(water);
    const tiles = Object.fromEntries(Object.entries(manifest.tiles).map(([layer, list]) => [layer, new Set(list)]));
    areas = { ...manifest, tiles, zones };
    zonePlaces = zones.points.map(([easting, northing]) => placeAtGrid(easting, northing));
}));

// Each area's place, to measure how far it is from a station: where a zone's residents are
// around, and the middle of an output area, found as its tiles are first drawn.
let zonePlaces = [];
const areaPlaces = new Map(); // code -> place

const setZoneKm = (gl, i) =>
    gl.setFeatureState({ source: "zones", sourceLayer: "zones", id: i + 1 }, { km: stationKm(zonePlaces[i]) });
const setAreaKm = (gl, code) =>
    gl.setFeatureState({ source: "areas", sourceLayer: "areas", id: code }, { km: stationKm(areaPlaces.get(code)) });

// Takes the stations shown now, and gives every area its distance from them.
export const updateDistances = () => Promise.all([areasMap(), updateStations()]).then(([gl]) => {
    zonePlaces.forEach((_, i) => setZoneKm(gl, i));
    for (const code of areaPlaces.keys()) setAreaKm(gl, code);
});

// The middle of an output area, given its outlines ([[lng, lat], ...]): of its biggest part,
// so one with a fort or island offshore isn't placed in the sea between them. If that's in
// wide water even so (around a bay, say), the nearest point of that part's outline to it.
function middleOf(outlines) {
    let parts = []; // { box: [west, south, east, north], outlines }, those touching joined up
    for (const outline of outlines) {
        const box = [Infinity, Infinity, -Infinity, -Infinity];
        const cover = ([west, south, east, north]) => {
            box[0] = Math.min(box[0], west);
            box[1] = Math.min(box[1], south);
            box[2] = Math.max(box[2], east);
            box[3] = Math.max(box[3], north);
        };
        for (const [lng, lat] of outline) cover([lng, lat, lng, lat]);
        const part = { box, outlines: [outline] };
        const touches = ({ box: b }) => b[0] <= box[2] && box[0] <= b[2] && b[1] <= box[3] && box[1] <= b[3];
        const joined = parts.filter(touches);
        parts = parts.filter(p => !joined.includes(p));
        for (const p of joined) {
            cover(p.box);
            part.outlines.push(...p.outlines);
        }
        parts.push(part);
    }
    const size = ({ box }) => (box[2] - box[0]) * (box[3] - box[1]);
    const { box: [west, south, east, north], outlines: main } = parts.reduce((a, b) => size(b) > size(a) ? b : a);
    const middle = placeAt((west + east) / 2, (south + north) / 2);
    if (!inWater(middle)) return middle;
    const away = p => Math.hypot(p.x - middle.x, p.y - middle.y);
    return main.flat().map(([lng, lat]) => placeAt(lng, lat)).reduce((a, b) => away(b) < away(a) ? b : a);
}

// Finds the places of output areas drawn for the first time. One across tiles comes in a
// piece from each.
function placeNewAreas(gl) {
    if (gl.getLayoutProperty("areas", "visibility") !== "visible" || gl.getZoom() < areas.areas_min_zoom) return;
    const outlines = new Map(); // code -> its outlines
    for (const f of gl.querySourceFeatures("areas", { sourceLayer: "areas" })) {
        const { code } = f.properties;
        if (areaPlaces.has(code)) continue;
        if (!outlines.has(code)) outlines.set(code, []);
        const { type, coordinates } = f.geometry;
        for (const polygon of type === "Polygon" ? [coordinates] : coordinates) outlines.get(code).push(polygon[0]);
    }
    for (const [code, list] of outlines) {
        areaPlaces.set(code, middleOf(list));
        setAreaKm(gl, code);
    }
}

// Resolves with the MapLibre map drawing the areas, once its layers exist.
export const areasMap = once(() => loadAreas().then(() => new Promise(resolve => {
    const source = (layer, minzoom, maxzoom) => ({ type: "vector", tiles: [`areas://${layer}/{z}/{x}/{y}`], minzoom, maxzoom });
    const fill = id => ({ id, type: "fill", source: id, "source-layer": id, layout: { visibility: "none" } });
    areasLayer = L.maplibreGL({ pane: "areas", attributionControl: false, style: {
        version: 8,
        sources: {
            zones: source("zones", 0, areas.zones_max_zoom),
            areas: { ...source("areas", areas.areas_min_zoom, areas.areas_max_zoom), promoteId: "code" },
        },
        layers: [fill("zones"), { ...fill("areas"), minzoom: areas.areas_min_zoom }],
    } }).addTo(map);
    const gl = areasLayer.getMaplibreMap();
    gl.on("idle", () => placeNewAreas(gl));
    if (gl.getLayer("zones")) resolve(gl);
    else gl.once("style.load", () => resolve(gl));
})));

// Colours every zone by density(its place in zones.json), on a scale. With byArea, output
// areas take over when zoomed in, on the same scale, by their own density (over the zones,
// which show until each area's distance is known).
export function colourZones(gl, density, stops, byArea = false) {
    areas.zones.codes.forEach((_, i) =>
        gl.setFeatureState({ source: "zones", sourceLayer: "zones", id: i + 1 }, { value: density(i) }));
    gl.setPaintProperty("zones", "fill-color", scaleColour(stops, ["coalesce", ["feature-state", "value"], 0]));
    gl.setPaintProperty("areas", "fill-color", scaleColour(stops, ["get", "density"]));
    gl.setLayoutProperty("zones", "visibility", "visible");
    gl.setLayoutProperty("areas", "visibility", byArea ? "visible" : "none");
}
export function hideAreas(gl) {
    for (const id of ["zones", "areas"]) gl.setLayoutProperty(id, "visibility", "none");
}

// The zone or output area drawn at latlng: { layer, i (a zone's place in zones.json),
// properties }, or null.
export function areaAt(latlng) {
    const gl = areasLayer && areasLayer.getMaplibreMap();
    if (!gl || !gl.getLayer("zones")) return null;
    const [found] = gl.queryRenderedFeatures(gl.project([latlng.lng, latlng.lat]));
    return found ? { layer: found.layer.id, i: found.id - 1, properties: found.properties } : null;
}

// The hover readouts' line for how far a place is from a station.
function stationInfo(place) {
    const km = place ? stationKm(place) : null;
    if (km === null || isNoStation(km)) return "";
    // Exactly LAND_KM is when those nearer are all over water.
    return `${km === LAND_KM ? `Over ${LAND_KM}` : fmtTenths.format(km)} km to a station or tram stop<br>`;
}

const zoneDensity = (count, i) => count / Math.max(areas.zones.area[i], 1e-4);

// ------------------------------------------------------ population density
// People per km².
export const DENSITY_STOPS = [0, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000];
export const populationDensity = i => zoneDensity(areas.zones.population[i], i);

export function populationInfo({ layer, i, properties }) {
    const isZone = layer === "zones";
    const code = isZone ? areas.zones.codes[i] : properties.code;
    const density = isZone ? populationDensity(i) : properties.density;
    const kind = !isZone ? "Output area" : code[0] === "S" ? "Data zone" : "LSOA";
    const census = areas.census[code[0]];
    return `<strong>${fmt.format(Math.round(density))} people/km²</strong><br>` +
        `${fmt.format(isZone ? areas.zones.population[i] : properties.population)} people<br>${stationInfo(isZone ? zonePlaces[i] : areaPlaces.get(code))}` +
        `<span class="text-muted">${kind} ${escapeHtml(code)}${census ? ` &middot; ${escapeHtml(census.name)}` : ""}</span>`;
}

export function populationLegend() {
    let subtitle = "";
    let note = "";
    if (areas) {
        const zoomedIn = glZoom(map.getZoom()) >= areas.areas_min_zoom;
        const years = [...new Set(Object.values(areas.census).map(c => c.year))].sort();
        subtitle = `${zoomedIn ? "Census output areas" : "LSOAs and data zones"}, ${years.join("/")}`;
        if (!zoomedIn) note = `<div class="legend-note">Zoom in for individual output areas</div>`;
    }
    return `<div class="legend-title">People per km²</div>` +
        `<div class="legend-subtitle">${subtitle}</div>${densityScale(DENSITY_STOPS)}${note}`;
}

// ------------------------------------------------------- jobs: where people work
// Jobs by place of work and industry (ONS BRES) in each zone, from build_jobs.

// Jobs per km². Single industries have about a tenth of all jobs, so their scale is a tenth
// of it.
const JOB_STOPS_ALL = [0, 25, 100, 250, 1000, 2500, 10000, 25000, 100000, 250000];
const JOB_STOPS_ONE = [0, 2.5, 10, 25, 100, 250, 1000, 2500, 10000, 25000];
export const jobStopsFor = key => key === "all" ? JOB_STOPS_ALL : JOB_STOPS_ONE;

export let jobCategory = loadSetting(JOBS_STORAGE_KEY) || "all";
let jobs = null; // build_jobs's index.json, once loaded

export const jobDensity = i => zoneDensity(jobs.jobs[jobCategory][i], i);

export const loadJobs = once(() => Promise.all([fetchJson(JOBS_URL, "Jobs data"), loadAreas()]).then(([data]) => {
    jobs = data;
    jobSelect.innerHTML = jobs.categories.map(c =>
        `<option value="${escapeHtml(c.key)}">${escapeHtml(c.label)}</option>`).join("");
    setJobCategory(jobCategory);
}));

export const jobSelect = L.DomUtil.create("select", "form-select form-select-sm job-select");
jobSelect.setAttribute("aria-label", "Kind of jobs");

// Before the data has loaded this only notes the choice, which loading then checks.
export function setJobCategory(key) {
    jobCategory = key;
    if (!jobs) return;
    if (!Object.hasOwn(jobs.jobs, key)) jobCategory = "all";
    jobSelect.value = jobCategory;
}

export function jobsInfo({ i }) {
    const rows = jobs.categories.map(({ key, label }) =>
        `<tr${key === jobCategory ? ' class="zone-chosen"' : ""}><td>${escapeHtml(label)}</td><td>${fmt.format(jobs.jobs[key][i])}</td></tr>`);
    return `<strong>${fmt.format(Math.round(jobDensity(i)))} jobs/km²</strong><br>${stationInfo(zonePlaces[i])}${escapeHtml(jobs.names[i])}` +
        `<table class="zone-table">${rows.join("")}</table>` +
        `<span class="text-muted">Rounded by ONS</span>`;
}

export function jobsLegend() {
    const category = jobs && jobs.categories.find(c => c.key === jobCategory);
    return `<div class="legend-title">Jobs per km², by workplace</div>` +
        (category ? `<div class="legend-subtitle">${escapeHtml(category.label)}, ${jobs.year}</div>` : "") +
        densityScale(jobStopsFor(jobCategory)) +
        (category ? `<div class="legend-note zone-note">${escapeHtml(category.covers)}</div>` : "");
}

// ------------------------------------------------ commuting: homes and jobs together
// The likely commuters from the homes in each zone and to the jobs there, worked out by
// build_jobs: each end counts for more the more there is to travel to, or from, in reach.

export const COMMUTE_STOPS = [0, 25, 100, 250, 1000, 2500, 5000, 10000, 25000, 100000];
export const commuteDensity = i => zoneDensity(jobs.commuters_from[i] + jobs.commuters_to[i], i);
const percent = (part, whole) => whole ? `${Math.round(100 * part / whole)}%` : "&ndash;";

export function commuteInfo({ i }) {
    const row = (label, count) => `<tr><td>${label}</td><td>${count}</td></tr>`;
    const residents = areas.zones.population[i];
    return `<strong>${fmt.format(Math.round(commuteDensity(i)))} likely commuters/km²</strong><br>${stationInfo(zonePlaces[i])}${escapeHtml(jobs.names[i])}` +
        `<table class="zone-table">` +
        row("Residents", fmt.format(residents)) +
        row("Weight of homes", percent(jobs.commuters_from[i], residents * jobs.workers_per_resident)) +
        row("Jobs", fmt.format(jobs.jobs.all[i])) +
        row("Weight of jobs", percent(jobs.commuters_to[i], jobs.jobs.all[i])) +
        `</table><span class="text-muted">Weights: what&rsquo;s in reach (typical: 50%)</span>`;
}

export function commuteLegend() {
    return `<div class="legend-title">Likely commuters per km²</div>` +
        `<div class="legend-subtitle">From homes and to jobs</div>` +
        densityScale(COMMUTE_STOPS) +
        `<div class="legend-note zone-note">Counts for more with more jobs or homes in reach, by how far people commute. Trips under 1.5 km are left out</div>`;
}
