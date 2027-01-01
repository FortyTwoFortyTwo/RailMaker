// The colourings of the country's areas (population, jobs, ...). Each is light where
// there are few and strong where there are many, in green close to a station, through
// yellow, to red far from any (see distance.js).

import { map, mapEl } from "../common/basemap.js";
import {
    DEFAULT_GRADIENT, GRADIENTS, LAND_KM, cssColour, distanceColours, isNoStation, legendColours, stationKm,
    updateStations,
} from "./distance.js";
import { gradientScale, info } from "../common/panels.js";
import { placeAt, placeAtGrid } from "./places.js";
import { RAILWAYS_ATTRIBUTION } from "../railways/railways.js";
import { escapeHtml, fetchJson, fmt, fmtTenths, glZoom, loadSetting, once, saveSetting } from "../common/util.js";
import { inWater, setWater } from "./water.js";

const OUTPUT_AREAS_URL = new URL(mapEl.dataset.outputAreasUrl, location.href);

// The country's areas as polygons, in vector tiles built by build_output_areas and drawn by
// a MapLibre map of their own, over the base map's areas and under its roads:
//   zones: LSOAs (England and Wales) and data zones (Scotland), ~1,500 people each, numbered
//     from 1 by their place in zones.json. They're coloured by a value given to each here in
//     the browser (its feature state), so colouring them by something else needs no new tiles.
//   areas: census output areas, ~300 people each, for population when zoomed in. Each has its
//     own code, density and population.
const AREAS_ATTRIBUTION = "Population: ONS Census (England &amp; Wales), NRS Scotland&rsquo;s Census &middot; Area boundaries: ONS, NRS &middot; Contains OS data &copy; Crown copyright and database right";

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
    gradientName = Object.hasOwn(GRADIENTS, name) ? name : DEFAULT_GRADIENT;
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
let areasLayer = null; // the MapLibre layer, made when first shown

const loadAreas = once(() => Promise.all([
    fetchJson(OUTPUT_AREAS_URL, "Map areas"),
    fetchJson(new URL("zones.json", OUTPUT_AREAS_URL), "Map zones"),
    // Data from before there was one works without it, measuring over water.
    fetchJson(new URL("water.json", OUTPUT_AREAS_URL), "Map water").catch(err => console.warn(err)),
]).then(([manifest, zones, water]) => {
    if (water) setWater(water);
    const tiles = Object.fromEntries(Object.entries(manifest.tiles).map(([layer, list]) => [layer, new Set(list)]));
    areas = { ...manifest, tiles, zones };
    data.zones = zones;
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
const areasMap = once(() => loadAreas().then(() => new Promise(resolve => {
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

// Colours every zone by density(its place in zones.json), on a scale. With areaProperty,
// output areas take over when zoomed in, on the same scale, by that property in their tiles
// (over the zones, which show until each area's distance is known).
function colourZones(gl, density, stops, areaProperty = null) {
    areas.zones.codes.forEach((_, i) =>
        gl.setFeatureState({ source: "zones", sourceLayer: "zones", id: i + 1 }, { value: density(i) }));
    gl.setPaintProperty("zones", "fill-color", scaleColour(stops, ["coalesce", ["feature-state", "value"], 0]));
    if (areaProperty) gl.setPaintProperty("areas", "fill-color", scaleColour(stops, ["get", areaProperty]));
    gl.setLayoutProperty("zones", "visibility", "visible");
    gl.setLayoutProperty("areas", "visibility", areaProperty ? "visible" : "none");
}
function hideAreas(gl) {
    for (const id of ["zones", "areas"]) gl.setLayoutProperty(id, "visibility", "none");
}

// The zone or output area drawn at latlng: { layer, i (a zone's place in zones.json),
// properties }, or null.
function areaAt(latlng) {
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

// ------------------------------------------------------------ the colourings
// Each is described in colour_maps.json (its fields: see colour-maps.js), so another over the
// same data needs no code.

// The data that comes in files of its own, a value per zone in the order of zones.json, that
// colourings can name besides the zones'.
const SOURCES = {
    jobs: { // from build_jobs: jobs by place of work and industry, and the likely commuters
        url: mapEl.dataset.jobsUrl, what: "Jobs data",
        attribution: "Jobs: ONS Business Register and Employment Survey (Nomis)",
    },
};
const data = {}; // name -> what its file holds, once loaded; zones is zones.json
for (const [name, source] of Object.entries(SOURCES)) {
    source.load = once(() => fetchJson(source.url, source.what).then(loaded => { data[name] = loaded; }));
}

// What a path like "jobs.commuters_from" leads to, in the data or another object.
const lookUp = (path, from = data) => path.split(".").reduce((found, key) => found[key], from);

// Its value for an area (see areaAt): one for each zone, or the same for all. An output area
// has its own in its tile, in place of the zones'.
function valueFor(path, { layer, i, properties }) {
    if (layer === "areas" && path.startsWith("zones.")) return properties[path.slice("zones.".length)];
    const found = lookUp(path);
    return Array.isArray(found) ? found[i] : found;
}

const sum = values => values.reduce((a, b) => a + b, 0);
const percent = (part, whole) => whole ? `${Math.round(100 * part / whole)}%` : "&ndash;";

// An area's code, with its kind and census.
function codeInfo({ layer, i, properties }) {
    const code = layer === "zones" ? data.zones.codes[i] : properties.code;
    const kind = layer !== "zones" ? "Output area" : code[0] === "S" ? "Data zone" : "LSOA";
    const census = areas.census[code[0]];
    return `${kind} ${escapeHtml(code)}${census ? ` &middot; ${escapeHtml(census.name)}` : ""}`;
}

// A colouring of the areas, from its entry in colour_maps.json. page has the colouring
// shown (shown()), and changed(), for when its legend needs bringing up to date.
export function areasColouring(c, page) {
    const { hover = {}, options } = c;
    const sources = (c.data || []).map(name => SOURCES[name]);
    const attributions = [...sources.map(s => s.attribution), AREAS_ATTRIBUTION, RAILWAYS_ATTRIBUTION];
    const credit = change => attributions.forEach(text => map.attributionControl[change](text));
    let credited = false;
    let loaded = false;

    // The choice within the colouring (the kind of jobs), if it has one: the select for it goes
    // under the colouring in the picker.
    const storageKey = `railmaker.option.${c.key}`;
    let option = options && (loadSetting(storageKey) || options.default);
    let select = null;
    if (options) {
        select = L.DomUtil.create("select", "form-select form-select-sm option-select");
        select.setAttribute("aria-label", options.label);
    }
    const choices = () => lookUp(options.from);
    // Before the data has loaded this only notes the choice, which loading then checks.
    function setOption(key) {
        option = key;
        if (loaded && !choices().some(o => o.key === key)) option = options.default;
        if (loaded) select.value = option;
        saveSetting(storageKey, option);
    }

    const load = once(() => Promise.all([loadAreas(), ...sources.map(s => s.load())]).then(() => {
        loaded = true;
        if (!options) return;
        select.innerHTML = choices().map(o => `<option value="${escapeHtml(o.key)}">${escapeHtml(o.label)}</option>`).join("");
        setOption(option);
    }));

    // Text with its {paths} filled in from the data, and {option.…} from the option chosen (or
    // key). Nothing until there's data to fill them from.
    function fill(text, key = option) {
        if (!text || !text.includes("{")) return text || "";
        if (!loaded) return "";
        const from = options ? { ...data, option: choices().find(o => o.key === key) } : data;
        return text.replace(/\{([^}]+)\}/g, (_, path) => lookUp(path, from));
    }

    const countFor = (area, key) => sum(c.count.map(path => valueFor(fill(path, key), area)));
    const perKm2 = (count, i) => count / Math.max(data.zones.area[i], 1e-4);
    const densityFor = area => area.layer === "areas" ? area.properties[c.output_areas] : perKm2(countFor(area), area.i);
    // The same for every zone, by its place, with the paths looked up just once.
    function zoneDensities() {
        const counts = c.count.map(path => lookUp(fill(path)));
        return i => perKm2(sum(counts.map(count => count[i])), i);
    }
    const stops = () => (options && options.stops && options.stops[option]) || c.stops;

    function areaInfo(area) {
        const rows = (hover.rows || []).map(({ label, value, percent_of: of }) => {
            const count = valueFor(value, area);
            return [label, of ? percent(count, of.reduce((whole, path) => whole * valueFor(path, area), 1)) : fmt.format(count)];
        });
        if (options) rows.push(...choices().map(o => [o.label, fmt.format(countFor(area, o.key)), o.key === option]));
        const place = area.layer === "zones" ? zonePlaces[area.i] : areaPlaces.get(area.properties.code);
        const small = hover.code ? codeInfo(area) : escapeHtml(fill(hover.note));
        return `<strong>${fmt.format(Math.round(densityFor(area)))} ${escapeHtml(c.unit)}/km²</strong><br>` +
            (hover.total ? `${fmt.format(countFor(area))} ${escapeHtml(c.unit)}<br>` : "") +
            stationInfo(place) +
            (hover.name ? escapeHtml(valueFor(hover.name, area)) : "") +
            (rows.length ? `<table class="zone-table">${rows.map(([label, value, chosen]) =>
                `<tr${chosen ? ' class="zone-chosen"' : ""}><td>${escapeHtml(label)}</td><td>${value}</td></tr>`).join("")}</table>` : "") +
            (small ? `<span class="text-muted">${small}</span>` : "");
    }

    function legend() {
        let subtitle = fill(c.subtitle);
        let zoomNote = "";
        if (c.output_areas && areas) {
            const zoomedIn = glZoom(map.getZoom()) >= areas.areas_min_zoom;
            const years = [...new Set(Object.values(areas.census).map(census => census.year))].sort();
            subtitle = `${zoomedIn ? "Census output areas" : "LSOAs and data zones"}, ${years.join("/")}`;
            if (!zoomedIn) zoomNote = `<div class="legend-note">Zoom in for individual output areas</div>`;
        }
        const note = fill(c.note);
        return `<div class="legend-title">${escapeHtml(c.title)}</div>` +
            (subtitle ? `<div class="legend-subtitle">${escapeHtml(subtitle)}</div>` : "") +
            densityScale(stops()) + zoomNote +
            (note ? `<div class="legend-note zone-note">${escapeHtml(note)}</div>` : "");
    }

    const colouring = {
        key: c.key,
        label: c.label,
        usesAreas: true,
        select,
        setOption: options && setOption,
        // The option for a link. Always given: whoever opens it may have another remembered.
        linkOption: () => option,
        show() {
            Promise.all([areasMap(), load(), updateDistances()])
                .then(([gl]) => {
                    if (page.shown() !== colouring) return; // switched away while loading
                    colourZones(gl, zoneDensities(), stops(), c.output_areas);
                    if (!credited) credit("addAttribution");
                    credited = true;
                    page.changed(); // now with what the data says
                })
                .catch(err => {
                    console.error(err);
                    if (page.shown() === colouring) info.show(`Couldn't load the ${escapeHtml(c.label.toLowerCase())} data.`);
                });
        },
        hide() {
            if (credited) credit("removeAttribution");
            credited = false;
            if (areasLayer) areasMap().then(gl => { if (!page.shown().usesAreas) hideAreas(gl); });
        },
        onMouseMove(e) {
            const area = credited && areaAt(e.latlng);
            if (area) info.show(areaInfo(area));
            else info.hide();
        },
        legend,
    };
    return colouring;
}
