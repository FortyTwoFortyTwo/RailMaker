// The colourings of the country's areas: population, jobs and commuting.

import { map, mapEl } from "./basemap.js";
import { gradientScale } from "./panels.js";
import { escapeHtml, fetchJson, fmt, glZoom, loadSetting, once } from "./util.js";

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

// A colour scale, [[value, colour], ...], as a MapLibre colour for a value. Blended between
// neighbouring stops on a log scale (the values span several orders of magnitude), and held
// at the end colours beyond the first and last.
const scaleColour = (stops, value) => ["interpolate", ["linear"], ["ln", ["max", value, 1e-9]],
    ...stops.flatMap(([v, colour]) => [Math.log(v), colour])];
const densityScale = (stops, height = "200px") => gradientScale(stops.map(([v, colour], i) =>
    [i === stops.length - 1 ? `${fmt.format(v)}+` : fmt.format(v), colour]), height);

let areas = null;      // the manifest and zones.json, once loaded
export let areasLayer = null; // the MapLibre layer, made when first shown

export const loadAreas = once(() => Promise.all([
    fetchJson(OUTPUT_AREAS_URL, "Map areas"),
    fetchJson(new URL("zones.json", OUTPUT_AREAS_URL), "Map zones"),
]).then(([manifest, zones]) => {
    const tiles = Object.fromEntries(Object.entries(manifest.tiles).map(([layer, list]) => [layer, new Set(list)]));
    areas = { ...manifest, tiles, zones };
}));

// Resolves with the MapLibre map drawing the areas, once its layers exist.
export const areasMap = once(() => loadAreas().then(() => new Promise(resolve => {
    const source = (layer, minzoom, maxzoom) => ({ type: "vector", tiles: [`areas://${layer}/{z}/{x}/{y}`], minzoom, maxzoom });
    const fill = id => ({ id, type: "fill", source: id, "source-layer": id, layout: { visibility: "none" } });
    areasLayer = L.maplibreGL({ pane: "areas", attributionControl: false, style: {
        version: 8,
        sources: {
            zones: source("zones", 0, areas.zones_max_zoom),
            areas: source("areas", areas.areas_min_zoom, areas.areas_max_zoom),
        },
        layers: [fill("zones"), { ...fill("areas"), minzoom: areas.areas_min_zoom }],
    } }).addTo(map);
    const gl = areasLayer.getMaplibreMap();
    if (gl.getLayer("zones")) resolve(gl);
    else gl.once("style.load", () => resolve(gl));
})));

// Colours every zone by density(its place in zones.json), on a scale. With byArea, output
// areas take over when zoomed in, on the same scale, by their own density.
export function colourZones(gl, density, stops, byArea = false) {
    areas.zones.codes.forEach((_, i) =>
        gl.setFeatureState({ source: "zones", sourceLayer: "zones", id: i + 1 }, { value: density(i) }));
    gl.setPaintProperty("zones", "fill-color", scaleColour(stops, ["coalesce", ["feature-state", "value"], 0]));
    gl.setPaintProperty("areas", "fill-color", scaleColour(stops, ["get", "density"]));
    gl.setLayerZoomRange("zones", 0, byArea ? areas.areas_min_zoom : 24);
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

const zoneDensity = (count, i) => count / Math.max(areas.zones.area[i], 1e-4);

// ------------------------------------------------------ population density
// ColorBrewer YlOrRd, extended with a darker red for the densest areas: people per km².
export const DENSITY_STOPS = [
    [10, "#ffffcc"], [50, "#ffeda0"], [100, "#fed976"], [250, "#feb24c"], [500, "#fd8d3c"],
    [1000, "#fc4e2a"], [2500, "#e31a1c"], [5000, "#bd0026"], [10000, "#800026"], [25000, "#4a0016"],
];
export const populationDensity = i => zoneDensity(areas.zones.population[i], i);

export function populationInfo({ layer, i, properties }) {
    const isZone = layer === "zones";
    const code = isZone ? areas.zones.codes[i] : properties.code;
    const density = isZone ? populationDensity(i) : properties.density;
    const kind = !isZone ? "Output area" : code[0] === "S" ? "Data zone" : "LSOA";
    const census = areas.census[code[0]];
    return `<strong>${fmt.format(Math.round(density))} people/km²</strong><br>` +
        `${fmt.format(isZone ? areas.zones.population[i] : properties.population)} people<br>` +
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

// ColorBrewer Purples, extended darker: a different hue from the population's, so the two
// can't be mistaken. Single industries have about a tenth of all jobs, so their scale is
// a tenth of it.
const JOB_COLOURS = ["#efedf5", "#dadaeb", "#bcbddc", "#9e9ac8", "#807dba", "#6a51a3", "#54278f", "#3f007d", "#22004a"];
const jobStops = values => values.map((v, i) => [v, JOB_COLOURS[i]]);
const JOB_STOPS_ALL = jobStops([25, 100, 250, 1000, 2500, 10000, 25000, 100000, 250000]);
const JOB_STOPS_ONE = jobStops([2.5, 10, 25, 100, 250, 1000, 2500, 10000, 25000]);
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
    return `<strong>${fmt.format(Math.round(jobDensity(i)))} jobs/km²</strong><br>${escapeHtml(jobs.names[i])}` +
        `<table class="zone-table">${rows.join("")}</table>` +
        `<span class="text-muted">Rounded by ONS</span>`;
}

export function jobsLegend() {
    const category = jobs && jobs.categories.find(c => c.key === jobCategory);
    return `<div class="legend-title">Jobs per km², by workplace</div>` +
        (category ? `<div class="legend-subtitle">${escapeHtml(category.label)}, ${jobs.year}</div>` : "") +
        densityScale(jobStopsFor(jobCategory), "160px") +
        (category ? `<div class="legend-note zone-note">${escapeHtml(category.covers)}</div>` : "");
}

// ------------------------------------------------ commuting: homes and jobs together
// The likely commuters from the homes in each zone and to the jobs there, worked out by
// build_jobs: each end counts for more the more there is to travel to, or from, in reach.

// In its own hue: ColorBrewer BuGn, extended darker.
export const COMMUTE_STOPS = [
    [25, "#e5f5f9"], [100, "#ccece6"], [250, "#99d8c9"], [1000, "#66c2a4"], [2500, "#41ae76"],
    [5000, "#238b45"], [10000, "#006d2c"], [25000, "#00441b"], [100000, "#001f0d"],
];
export const commuteDensity = i => zoneDensity(jobs.commuters_from[i] + jobs.commuters_to[i], i);
const percent = (part, whole) => whole ? `${Math.round(100 * part / whole)}%` : "&ndash;";

export function commuteInfo({ i }) {
    const row = (label, count) => `<tr><td>${label}</td><td>${count}</td></tr>`;
    const residents = areas.zones.population[i];
    return `<strong>${fmt.format(Math.round(commuteDensity(i)))} likely commuters/km²</strong><br>${escapeHtml(jobs.names[i])}` +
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
        densityScale(COMMUTE_STOPS, "160px") +
        `<div class="legend-note zone-note">Counts for more with more jobs or homes in reach, by how far people commute. Trips under 1.5 km are left out</div>`;
}
