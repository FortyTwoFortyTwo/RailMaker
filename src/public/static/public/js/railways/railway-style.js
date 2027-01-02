// How the railways are drawn: colourings, their filters, and the MapLibre layers.

import { fmt, glZoom } from "../common/util.js";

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
    // Last, or after the value it's put after.
    const after = rows.findIndex(r => r.key === c.missing_after);
    rows.splice(after < 0 ? rows.length : after + 1, 0, { key: "", colour: missingColour, label: missingLabel, filter: missingFilter, initial: c.missing_filter });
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

// How a line with a value (or none) for one of index.json's categories is drawn when colouring by it,
// for outside the map: { colour, label }. The same as railwayColouring's expressions.
export function colourOfValue(c, value) {
    const [label, colour] = c.missing;
    const missing = { colour, label };
    if (value === null || value === undefined) return missing;
    if (c.values) return c.values.find(v => v.value === value) || missing;
    if (c.steps) return c.steps.filter(({ from }) => from <= value).pop() || c.steps[0];
    const next = c.stops.findIndex(([n]) => n >= value);
    const said = `${fmt.format(value)} ${c.unit}`;
    if (next <= 0) return { colour: c.stops[next < 0 ? c.stops.length - 1 : 0][1], label: said };
    const [[from, low], [to, high]] = [c.stops[next - 1], c.stops[next]];
    const share = (value - from) / (to - from);
    const parts = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    const [a, z] = [parts(low), parts(high)];
    return { colour: `rgb(${a.map((v, i) => Math.round(v + (z[i] - v) * share)).join(", ")})`, label: said };
}

// A colouring's range filter from its states ({ range: [from, to] }, either end null for
// no limit), or null when it has none.
export function railwayRange(colouring, states) {
    const r = colouring.range && states.range;
    return Array.isArray(r) && r.length === 2 && r.some(v => typeof v === "number") ? r : null;
}

// Where a number sits up a range's gradient (0 at the bottom, 1 at the top), and the
// number at a place on it: its stops are evenly spaced, with the numbers between them
// spread evenly from one to the next.
export function rangeFraction(range, value) {
    const st = range.stops;
    if (value <= st[0]) return 0;
    for (let i = 1; i < st.length; i++) {
        if (value <= st[i]) return (i - 1 + (value - st[i - 1]) / (st[i] - st[i - 1])) / (st.length - 1);
    }
    return 1;
}
export function rangeValue(range, fraction) {
    const st = range.stops;
    const at = Math.min(Math.max(fraction, 0), 1) * (st.length - 1);
    const i = Math.min(Math.floor(at), st.length - 2);
    return st[i] + (at - i) * (st[i + 1] - st[i]);
}

// The filter for a colouring's lines, from each row's state ({ key: "only" | "hide" },
// others as normal): if any row is "only", just those rows' lines; never a "hide" row's.
// A range leaves out lines with a number outside it (lines without one are left to the
// missing row). Everything (null) when no row has a state and there's no range.
export function railwayRowFilter(colouring, states) {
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

// Whether a feature with these properties passes a filter, for the expressions used in this
// file's filters: MapLibre only applies them to what it has loaded for the view.
export function passesFilter(filter, properties) {
    const value = e => {
        if (!Array.isArray(e)) return e;
        const [op, ...args] = e;
        switch (op) {
            case "all": return args.every(value);
            case "any": return args.some(value);
            case "!": return !value(args[0]);
            case "has": return Object.hasOwn(properties, args[0]);
            case "get": return properties[args[0]] ?? null;
            case "literal": return args[0];
            case "in": return value(args[1]).includes(value(args[0]));
            case "to-number": {
                const n = value(args[0]);
                return n === null || Number.isNaN(Number(n)) ? value(args[1]) : Number(n);
            }
            case "==": return value(args[0]) === value(args[1]);
            case "<": return value(args[0]) < value(args[1]);
            case "<=": return value(args[0]) <= value(args[1]);
            case ">=": return value(args[0]) >= value(args[1]);
            default: throw new Error(`Unexpected filter ${JSON.stringify(e)}`);
        }
    };
    return value(filter);
}

// Every colouring, from index.json's categories in their order (those marked picker: false
// only name things in hover).
export function railwayColourings(categories) {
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

// Under the lines: the marks round those the user's project has changed and those picked to
// edit (see highlight in railways.js). Removed lines aren't drawn, so theirs stand alone.
export function highlightLayers() {
    const layer = (mark, colour, extra, dash) => ({
        id: `highlight-${mark}`, type: "line", source: "highlight", filter: ["==", ["get", "mark"], mark],
        layout: { "line-cap": dash ? "butt" : "round", "line-join": "round" },
        paint: {
            "line-color": colour, "line-width": ["interpolate", ["linear"], ["zoom"], glZoom(5), 3 + extra, glZoom(16), 8 + extra],
            ...(dash ? { "line-dasharray": dash } : {}),
        },
    });
    // And rings round stations.
    const ring = (mark, colour, radius) => ({
        id: `highlight-${mark}-station`, type: "circle", source: "highlight",
        filter: ["all", ["==", ["get", "mark"], mark], ["==", ["geometry-type"], "Point"]],
        paint: { "circle-color": colour, "circle-radius": ["interpolate", ["linear"], ["zoom"], glZoom(8), radius - 4, glZoom(16), radius] },
    });
    return [
        layer("changed", "#ffe14d", 0), layer("removed", "#e34a4a", -3, [1, 1]), layer("selected", "#00b7ff", 4),
        ring("selected", "#00b7ff", 16), ring("changed", "#ffe14d", 13), ring("removed", "#e34a4a", 8),
    ];
}

// Outlines first, under every line, so an outline never covers the line next to it.
export function railwayLayers(manifest, colouring) {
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
