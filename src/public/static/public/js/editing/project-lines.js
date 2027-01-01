// What a project's changes make of the lines and stations drawn: the changed tracks themselves, the route
// sections made from them (one line per route, drawn zoomed out), and the overview. Nothing
// here needs the map.

import { tracksBeside, withTrackCount, without } from "./parallel-tracks.js";
import { changedProperties, coordinatesNow, propertiesNow } from "./project.js";

const isOpen = p => (p.status || "open") === "open";
// Whether a line is part of a route section, as build_railways decides.
const isRunning = p => isOpen(p) && !("service" in p);

const lineFeature = (id, properties, coordinates) =>
    ({ type: "Feature", id, properties, geometry: { type: "LineString", coordinates } });

// ------------------------------------------------------ which tracks are where
const PIECE_M = 50;     // route sections are looked at in pieces up to this long
const BESIDE_M = 60;    // a track this near a piece is one of those it stands for
const PAST_END_M = 8;   // unless it's only its end that is, and not this near
const METRES_PER_DEG = 111320;

// How far a point is from a line, in metres, and whether the nearest part is one of its ends.
function nearest([x, y], coordinates) {
    const kx = METRES_PER_DEG * Math.cos(y * Math.PI / 180);
    let best = { distance: Infinity, atEnd: false };
    for (let i = 1; i < coordinates.length; i++) {
        const [[ax, ay], [bx, by]] = [coordinates[i - 1], coordinates[i]]
            .map(([lng, lat]) => [(lng - x) * kx, (lat - y) * METRES_PER_DEG]);
        const [dx, dy] = [bx - ax, by - ay];
        const along = -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1);
        const t = Math.min(Math.max(along, 0), 1);
        const distance = Math.hypot(ax + t * dx, ay + t * dy);
        if (distance < best.distance) {
            best = { distance, atEnd: (i === 1 && along < 0) || (i === coordinates.length - 1 && along > 1) };
        }
    }
    return best;
}

// A route section in short pieces, [{ from, to, tracks }, ...]: each piece's ends, and which
// of the section's tracks (members) run along it. A section also lists tracks that only
// touch its ends, which are in no piece.
function piecesOf(section, members) {
    const pieces = [];
    const { coordinates } = section.geometry;
    for (let i = 1; i < coordinates.length; i++) {
        const [[ax, ay], [bx, by]] = [coordinates[i - 1], coordinates[i]];
        const length = Math.hypot((bx - ax) * Math.cos(ay * Math.PI / 180), by - ay) * METRES_PER_DEG;
        const n = Math.max(1, Math.ceil(length / PIECE_M));
        const at = k => k === n ? [bx, by] : [ax + (bx - ax) * k / n, ay + (by - ay) * k / n];
        for (let k = 0; k < n; k++) {
            const middle = at(k + 0.5);
            const tracks = members.filter(m => {
                const { distance, atEnd } = nearest(middle, m.geometry.coordinates);
                return distance <= (atEnd ? PAST_END_M : BESIDE_M);
            });
            pieces.push({ from: at(k), to: at(k + 1), tracks });
        }
    }
    // Where none is near enough, the same as the piece before, or the first that has some.
    let before = (pieces.find(p => p.tracks.length) || { tracks: members }).tracks;
    for (const piece of pieces) {
        if (!piece.tracks.length) piece.tracks = before;
        before = piece.tracks;
    }
    return pieces;
}

// The ids of the tracks that run along a route section.
export const tracksAlong = (section, members) =>
    [...new Set(piecesOf(section, members).flatMap(({ tracks }) => tracks.map(m => m.id)))];

// The most common of some values.
function mode(values) {
    const counts = new Map();
    for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
    return [...counts].reduce((best, entry) => entry[1] > best[1] ? entry : best)[0];
}

// A route section's value for a property from its tracks' properties, or null: as each
// category's sections says (see section_values and cut_values in map_data/categories.py).
function sectionValue(categories, prop, members, tracks) {
    const found = members.map(m => m[prop]).filter(v => v !== undefined);
    if (!found.length) return null;
    const c = categories[prop] || { sections: "most" }; // the copied tags (name, volts)
    const mixed = () => c.values.find(v => v.mixed).value;
    const differ = new Set(found).size > 1;
    switch (c.sections) {
        case "cut": return differ ? mixed() : found[0];
        case "first": return c.values.find(v => found.includes(v.value)).value;
        case "merge": return tracks !== 1 && (differ || found.length < members.length) ? mixed() : mode(found);
        case "most": return mode(found);
        default: return null; // sections don't have it
    }
}
// Properties of a single track that a section never has.
const TRACK_ONLY = ["struct", "track", "operator"];

// A track as it is now, if it's still part of its route section, or null.
function stillThere(track, lines) {
    const now = lines.has(track.id) ? lines.get(track.id) : track;
    return now && isRunning(now.properties) ? now : null;
}
// The number of tracks a route's been given on some of its tracks, or null if it hasn't.
function givenTracks(tracks, edits) {
    const counts = tracks.filter(m => "route_tracks" in (edits.get(m.id) || {})).map(m => m.properties.route_tracks).filter(Boolean);
    return counts.length ? mode(counts) : null;
}

// A route section after its tracks have changed, cut where the changes start and end: a list of
// features (none where no track is left), or null if none of it has changed. Adds to recounted
// the stretches given another number of tracks: { pieces, count }, for withTrackCount. members are its
// tracks as they were, lines the changed ones by id (null if removed, or moved away from it),
// and edits what each had changed.
function changedSection(categories, section, members, lines, edits, recounted) {
    const runs = [];
    for (const { from, to, tracks } of piecesOf(section, members)) {
        const key = tracks.map(m => m.id).filter(id => lines.has(id)).sort().join();
        let run = runs[runs.length - 1];
        if (!run || run.key !== key) runs.push(run = { key, coordinates: [from], pieces: [] });
        run.coordinates.push(to);
        run.pieces.push({ from, to, tracks });
    }
    if (runs.every(run => !run.key)) return null;
    for (const run of runs) {
        const pieces = run.pieces.map(({ from, to, tracks }) =>
            ({ from, to, tracks: tracks.map(m => stillThere(m, lines)).filter(Boolean) }));
        const count = givenTracks([...new Set(pieces.flatMap(({ tracks }) => tracks))], edits);
        if (count) recounted.push({ pieces, count });
    }
    return runs.map((run, i) => lineFeature(`${section.id}-${i}`, runProps(categories, section, run, lines, edits), run.coordinates))
        .filter(f => f.properties);
}

// The properties of one of those, or null if it has no track left.
function runProps(categories, section, run, lines, edits) {
    const stillOpen = m => stillThere(m, lines);
    const { key } = run;
    const pieces = run.pieces.map(({ tracks }) => tracks);
    const members = [...new Set(pieces.flat())];
    const left = members.map(stillOpen).filter(Boolean);
    if (!left.length) return null;
    const props = { ...section.properties, ways: left.map(m => m.id) };
    if (!key) return props;
    props.edited = 1;
    const set = (prop, value) => {
        if (value === null) delete props[prop];
        else props[prop] = value;
    };
    if (left.length < members.length) {
        const before = pieces.reduce((sum, tracks) => sum + tracks.length, 0);
        const after = pieces.reduce((sum, tracks) => sum + tracks.filter(stillOpen).length, 0);
        props.tracks = props.route_tracks = Math.max(1, Math.round(section.properties.tracks * after / before));
    }
    const now = left.map(m => m.properties);
    const changed = new Set(left.flatMap(m => Object.keys(edits.get(m.id) || {})));
    if (changed.has("route_tracks")) {
        const count = givenTracks(left, edits);
        if (count) props.tracks = props.route_tracks = count;
    }
    for (const prop of changed) {
        if (prop === "route_tracks" || prop === "status" || TRACK_ONLY.includes(prop)) continue;
        if (prop === "mph") {
            const speeds = now.map(p => p.mph).filter(Boolean);
            set("mph", speeds.length ? Math.max(...speeds) : null);
            set("mph_min", speeds.length && Math.min(...speeds) < Math.max(...speeds) ? Math.min(...speeds) : null);
        } else {
            set(prop, sectionValue(categories, prop, now, props.tracks));
        }
    }
    return props;
}

// A section of its own for a line that hasn't one: it's new, it wasn't open, or it's moved away
// from its route's (then it's just the one track of it: alone).
function newSection({ id, properties, geometry }, alone) {
    const props = { ...properties, sec: 1, ways: [id] };
    props.route_tracks = properties.route_tracks || properties.tracks || 1;
    props.tracks = alone ? properties.tracks || 1 : props.route_tracks;
    for (const prop of ["id", ...TRACK_ONLY]) delete props[prop];
    return lineFeature(`section-${id}`, props, geometry.coordinates);
}

// A track drawn beside another to make up the number: like it, but not the one it's named for.
// It has the same id as a property, so picking it picks the one it's beside.
function extraTrack({ id, properties }, coordinates, n) {
    const props = { ...properties, tracks: 1, edited: 1 };
    for (const prop of ["track", "line"]) delete props[prop];
    return lineFeature(`${id}+${n}`, props, coordinates);
}

// Draws each stretch given another number of tracks with that many, in detail (Map of id ->
// feature): see withTrackCount.
function drawRecounted(recounted, detail) {
    const dropped = new Map(); // id -> { track, stretches }
    let n = 0;
    for (const { pieces, count } of recounted) {
        // One standing for several is now drawn as one, with the rest beside it.
        for (const track of new Set(pieces.flatMap(({ tracks }) => tracks))) {
            if (track.properties.tracks > 1) detail.set(track.id, { ...track, properties: { ...track.properties, tracks: 1 } });
        }
        for (const { track, coordinates } of withTrackCount(pieces, count, dropped)) {
            const extra = extraTrack(track, coordinates, ++n);
            detail.set(extra.id, extra);
        }
    }
    for (const [id, { track, stretches }] of dropped) {
        const { properties, geometry } = detail.get(id) || track;
        const left = without(geometry.coordinates, stretches);
        detail.set(id, left.length ? lineFeature(id, properties, left[0]) : null);
        left.slice(1).forEach((coordinates, i) => detail.set(`${id}/${i + 1}`, lineFeature(`${id}/${i + 1}`, properties, coordinates)));
    }
}

// What to draw in place of the map's own lines, given the project's changes to lines, index.json's
// categories and, for each line changed but not added, where it is on the map: { feature (or null if it's no
// longer there), sections: [{ section, members }] }, as features. Returns
//   detail    Map of id -> feature, or null for none, for the detail blocks
//   overview  { ids: the lines to take out of the overview, features: those to add }
export function changedLines(changes, categories, contexts) {
    const lines = new Map();
    const edits = new Map();
    const moved = new Set();
    // Those drawn as the only line of a route, which the number of tracks given is for.
    const wholeRoutes = new Set();
    for (const { id, action, properties, coordinates, original } of changes.values()) {
        if (action === "remove") {
            lines.set(id, null);
            continue;
        }
        if (action === "add") {
            lines.set(id, lineFeature(id, { ...properties, tracks: 1, id, edited: 1 }, coordinates));
            wholeRoutes.add(id);
            continue;
        }
        if (coordinates) moved.add(id);
        const { feature } = contexts.get(id);
        const base = feature ? feature.properties : original.properties;
        edits.set(id, properties);
        const standsAlone = coordinates || !contexts.get(id).sections.length || !isRunning(base);
        if (standsAlone && "route_tracks" in properties && (base.tracks || 1) >= (base.route_tracks || 1)) wholeRoutes.add(id);
        lines.set(id, lineFeature(id, { ...changedProperties(base, properties), id, edited: 1 },
            coordinates || (feature ? feature.geometry.coordinates : original.coordinates)));
    }
    // As the route sections see them, which stay where they were.
    const inPlace = new Map([...lines].map(([id, line]) => [id, moved.has(id) ? null : line]));
    const detail = new Map(lines);
    const ids = new Set(lines.keys());
    const features = [];
    const seen = new Set();
    const recounted = [];
    for (const { sections } of contexts.values()) {
        for (const { section, members } of sections) {
            if (seen.has(section.id)) continue; // another of its tracks' too
            seen.add(section.id);
            const now = changedSection(categories, section, members, inPlace, edits, recounted);
            if (!now) continue;
            detail.set(section.id, null);
            ids.add(section.id);
            for (const f of now) detail.set(f.id, f);
            features.push(...now);
        }
    }
    drawRecounted(recounted, detail);
    for (const id of wholeRoutes) {
        const line = lines.get(id);
        const one = { ...line, properties: { ...line.properties, tracks: 1 } };
        detail.set(id, one);
        tracksBeside(line.geometry.coordinates, line.properties.route_tracks || 1).forEach((coordinates, i) => {
            const extra = extraTrack(one, coordinates, `r${i + 1}`);
            detail.set(extra.id, extra);
        });
    }
    for (const [id, line] of lines) {
        if (!line || "service" in line.properties) continue;
        const { properties: p, geometry } = line;
        if (!isOpen(p)) {
            features.push(wholeRoutes.has(id) ? { ...line, properties: { ...p, tracks: p.route_tracks || 1 } } : line);
            continue;
        }
        if (moved.has(id) || !contexts.has(id) || !contexts.get(id).sections.length) {
            const section = newSection(line, moved.has(id) && !wholeRoutes.has(id));
            detail.set(section.id, section);
            features.push(section);
        }
        if (p.struct) features.push(lineFeature(id, { st: 1, struct: p.struct }, geometry.coordinates));
    }
    return { detail, overview: { ids, features } };
}

// The overview's GeoJSON with some lines taken out and others added. lineIds has each of its
// features' lines' ids, in order (overview_ids.json).
export function changedOverview(overview, lineIds, { ids, features }) {
    const kept = [];
    overview.features.forEach((f, i) => {
        if (!lineIds[i].some(id => ids.has(id))) return kept.push(f);
        const coordinates = f.geometry.coordinates.filter((_, k) => !ids.has(lineIds[i][k]));
        if (coordinates.length) kept.push({ ...f, geometry: { ...f.geometry, coordinates } });
    });
    return { type: "FeatureCollection", features: [...kept, ...features] };
}

// The stations' GeoJSON features with a project's changes to them. Each is there once for each
// set of its lines' properties (see write_railways), so a change is to all of them.
export function changedStations(features, changes) {
    const found = new Set();
    const pointFeature = (properties, coordinates) => ({ type: "Feature", properties, geometry: { type: "Point", coordinates } });
    const out = [];
    for (const f of features) {
        const change = changes.get(f.properties.id);
        if (!change) {
            out.push(f);
            continue;
        }
        found.add(change.id);
        if (change.action === "remove") continue;
        out.push(pointFeature({ ...changedProperties(f.properties, change.properties), edited: 1 },
            change.coordinates || f.geometry.coordinates));
    }
    const missing = [];
    for (const change of changes.values()) {
        if (found.has(change.id)) continue;
        if (change.action !== "add") missing.push(change.id);
        if (change.action !== "remove") {
            out.push(pointFeature({ ...propertiesNow(change), id: change.id, edited: 1 }, coordinatesNow(change)));
        }
    }
    return { features: out, missing };
}

// The nearest place on a line to a point ([lng, lat]), or one of its ends if that's within reach
// too: { point, distance (in metres), isEnd }.
export function nearestOn([x, y], coordinates, reach) {
    const kx = METRES_PER_DEG * Math.cos(y * Math.PI / 180);
    const metres = ([lng, lat]) => Math.hypot((lng - x) * kx, (lat - y) * METRES_PER_DEG);
    let best = { point: null, distance: Infinity, isEnd: true };
    for (const end of [coordinates[0], coordinates[coordinates.length - 1]]) {
        const distance = metres(end);
        if (distance <= reach && distance < best.distance) best = { point: end, distance, isEnd: true };
    }
    if (best.point) return best;
    for (let i = 1; i < coordinates.length; i++) {
        const [[ax, ay], [bx, by]] = [coordinates[i - 1], coordinates[i]];
        const [dx, dy] = [(bx - ax) * kx, (by - ay) * METRES_PER_DEG];
        const along = ((x - ax) * kx * dx + (y - ay) * METRES_PER_DEG * dy) / (dx * dx + dy * dy || 1);
        const t = Math.min(Math.max(along, 0), 1);
        const point = [ax + t * (bx - ax), ay + t * (by - ay)];
        const distance = metres(point);
        if (distance < best.distance) best = { point, distance, isEnd: false };
    }
    return best;
}
