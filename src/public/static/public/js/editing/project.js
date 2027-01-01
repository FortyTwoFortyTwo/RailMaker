// A user's project: the changes they've made to the railways, which the map draws over the
// OpenStreetMap lines without touching them. It's downloaded and uploaded as a file, and kept
// in the browser too as a backup. Nothing here needs the map.
//
// The file is JSON:
//   format, version   "railmaker-project" and FILE_VERSION, or 1 if it isn't blank
//   name, saved       the project's name, and when it was downloaded
//   map_source        the map data it was made on, from index.json
//   blank             true if it's started from scratch, without the map's own railways: then
//                     everything in it is added
//   changes           [{ type, id, action, properties, coordinates, original }, ...], where
//     type        "line" or "station" (or another place, such as a signal box)
//     id          a line's OSM way id, a station's as in stations.geojson ("n123", "w123"), or
//                 "new-..." for one that's been added
//     action      "add", "edit" or "remove"
//     properties  for an edit, those changed: { property: value, or null for not recorded };
//                 for one added, all it has
//     coordinates where it is now, if it's been added or moved: a line's [[lng, lat], ...], or a
//                 station's [lng, lat]
//     stops       for a line with curves in it, what they're made from, which its coordinates
//                 follow: [{ point, bend: where the line to it bends towards, or null }, ...]
//     original    { properties, coordinates }, as it was, so it can still be shown if newer map
//                 data doesn't have it; not for one added

import { lineThrough, moveFrom } from "./curves.js";
import { isAt } from "./geometry.js";

const FORMAT = "railmaker-project";
const FILE_VERSION = 2; // 1 had no blank
const FILE_EXTENSION = ".railmaker.json";
const BACKUP_KEY = "railmaker.project";
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_POINTS = 20000;
const MAX_TEXT = 500;
const MAX_UNDO = 200;
const UNTITLED = "Untitled project";

// ------------------------------------------------------------ what can be edited
export const NUMBER_RANGES = { mph: [1, 300], route_tracks: [1, 30], plats: [1, 40] };
export const CRS_PATTERN = /^[A-Z]{3}$/;
const STATION_PROPS = ["name", "place", "plats", "crs"];
// What a line can be given: its name, and all the categories the map colours by.
export const editableProps = (type, categories) => type === "station" ? STATION_PROPS
    : ["name", ...Object.keys(categories).filter(prop => categories[prop].picker !== false)];

// What a new line or station has until it's changed. Open and Network Rail's, as the map leaves
// out lines without an operator until asked for them.
export const NEW_LINE = { kind: "rail", status: "open", owner: "network_rail", route_tracks: 1 };
// A new station has what the map filters by from the line it's on (its properties, if any).
export function newStation(line, categories) {
    const props = { place: "station", stn_kind: "rail", kind: "rail", status: "open", owner: "network_rail" };
    for (const [prop, c] of Object.entries(line ? categories : {})) {
        if (c.picker === false || c.per_track) continue;
        if (isValid(categories, prop, line[prop])) props[prop] = line[prop];
        else delete props[prop];
    }
    if (props.kind) props.stn_kind = props.kind;
    return props;
}
export const newId = () => `new-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

// Properties that say the same as another in more detail, so they go when it's changed.
const DETAILS = { elec: ["volts"], owner: ["operator"], line: ["track"], mph: ["tilt"] };
const DETAIL_PROPS = new Set(Object.values(DETAILS).flat());

// The changes ({ property: value or null }) to a line after giving one property a value, from
// its original properties and the changes it has. Back to its original value, it isn't changed.
export function withProperty(original, changed, prop, value) {
    const out = { ...changed };
    const set = (name, to) => {
        if (to === (original[name] ?? null)) delete out[name];
        else out[name] = to;
    };
    set(prop, value);
    for (const detail of DETAILS[prop] || []) {
        set(detail, prop in out ? null : original[detail] ?? null);
    }
    // A closed or planned line has no operator of its own, so it needs one once it's open.
    if (prop === "status") {
        const owner = "owner" in out ? out.owner : original.owner;
        if (value === "open" && owner === "not_open") return withProperty(original, out, "owner", "network_rail");
        if (!("status" in out) && original.owner === "not_open") return withProperty(original, out, "owner", "not_open");
    }
    return out;
}

// A line's properties with its changes.
export function changedProperties(original, changed) {
    const out = { ...original, ...changed };
    for (const [prop, value] of Object.entries(out)) if (value === null) delete out[prop];
    return out;
}

// What a change makes of its line or station, or what it was, if it's been removed.
export const propertiesNow = ({ action, properties, original }) => action === "add" ? properties
    : changedProperties(original.properties, properties);
// The properties for a new line that's part of a change's. Its number of tracks is how many that's
// drawn as: one of a route's tracks is just the one.
export function propertiesOfPart(change, categories) {
    const now = propertiesNow(change);
    const { tracks = 1, route_tracks: along = 1 } = (change.original || change).properties;
    const standsForAll = change.action === "add" || ("route_tracks" in change.properties && tracks >= along);
    const props = { route_tracks: (standsForAll && now.route_tracks) || (change.action === "add" ? 1 : tracks) };
    for (const prop of [...editableProps("line", categories), ...DETAIL_PROPS]) {
        if (prop !== "route_tracks" && isValid(categories, prop, now[prop])) props[prop] = now[prop];
    }
    return props;
}
export const coordinatesNow = ({ coordinates, original }) => coordinates || original.coordinates;
// What a change's line is made from: see lineThrough.
export const stopsNow = change => change.stops || coordinatesNow(change).map(point => ({ point, bend: null }));
// A line's shape for a change, from its stops, which are only kept if it has curves.
export const shapeOf = stops => ({ coordinates: lineThrough(stops), stops: stops.some(({ bend }) => bend) ? stops : undefined });

// The project's lines with a point exactly at a station, as snapping to it gives them, so they
// move with it: [{ id, stops }, ...]. The map's own lines aren't, unless they've been changed.
export const linesAt = (changes, station) => [...changes.values()]
    .filter(({ type, action }) => type === "line" && action !== "remove")
    .map(change => ({ id: change.id, stops: stopsNow(change) }))
    .filter(({ stops }) => stops.some(({ point }) => isAt(point, station)));
// Those lines once the station's moved.
export const movedWith = (lines, from, to, alone) => lines.map(({ id, stops }) => ({ id, stops: moveFrom(stops, from, to, alone) }));
// The changes with some of their lines, [{ id, stops }, ...], in new shapes.
export const withShapes = (changes, lines) =>
    new Map([...changes, ...lines.map(({ id, stops }) => [id, { ...changes.get(id), ...shapeOf(stops) }])]);

// --------------------------------------------------------------- checking a file
class ProjectError extends Error {}
const check = (ok, message) => { if (!ok) throw new ProjectError(message); };
const isObject = v => typeof v === "object" && v !== null && !Array.isArray(v);
const isWholeIn = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi;

const TEXT_PROPS = ["name", "elr", "volts", "track", "operator", "lor", "closed", "network"];
const NUMBER_PROPS = { ...NUMBER_RANGES, tracks: [1, 30], tilt: [1, 300], opened: [1700, 2100] };

// Whether a value is one a line can have for a property.
function isValid(categories, prop, value) {
    if (TEXT_PROPS.includes(prop)) return typeof value === "string" && value !== "" && value.length <= MAX_TEXT;
    if (Object.hasOwn(NUMBER_PROPS, prop)) return isWholeIn(value, NUMBER_PROPS[prop]);
    if (prop === "crs") return typeof value === "string" && CRS_PATTERN.test(value);
    if (prop === "her") return value === 1;
    if (prop === "wc") return ["yes", "limited", "no"].includes(value);
    if (prop === "stn_kind") prop = "kind";
    const c = Object.hasOwn(categories, prop) ? categories[prop] : null;
    return Boolean(c && c.values && c.values.some(v => v.value === value));
}

const isPoint = c => Array.isArray(c) && c.length === 2 && c.every(Number.isFinite)
    && c[0] >= -15 && c[0] <= 10 && c[1] >= 45 && c[1] <= 65;
// A line's or station's coordinates, checked and copied.
function readShape(type, coordinates, where) {
    const ok = type === "station" ? isPoint(coordinates)
        : Array.isArray(coordinates) && coordinates.length >= 2 && coordinates.length <= MAX_POINTS && coordinates.every(isPoint);
    check(ok, `${where} has a shape that isn't in Great Britain.`);
    return type === "station" ? [...coordinates] : coordinates.map(c => [...c]);
}

// A line's shape from its stops, which are checked and copied.
function readStops(stops, where) {
    const ok = Array.isArray(stops) && stops.length >= 2 && stops.length <= MAX_POINTS
        && stops.every(s => isObject(s) && isPoint(s.point) && (s.bend === null || isPoint(s.bend)));
    check(ok, `${where} has curves that aren't in Great Britain.`);
    const shape = shapeOf(stops.map(({ point, bend }, i) => ({ point: [...point], bend: i && bend ? [...bend] : null })));
    check(shape.coordinates.length <= MAX_POINTS, `${where} has too many curves.`);
    return shape;
}

const IDS = {
    line: id => Number.isSafeInteger(id) && id > 0,
    station: id => typeof id === "string" && /^[nw][1-9]\d{0,15}$/.test(id),
};
const isNewId = id => typeof id === "string" && /^new-[a-z0-9-]{1,40}$/.test(id);

function readChange(change, n, categories) {
    const where = `Change ${n}`;
    check(isObject(change) && Object.hasOwn(IDS, change.type), `${where} isn't a kind this version knows.`);
    const { type, id, action, original } = change;
    check(["add", "edit", "remove"].includes(action), `${where} has an unknown action.`);
    check((action === "add" ? isNewId : IDS[type])(id), `${where} has no valid id.`);
    const out = { type, id, action, properties: {} };
    if (action !== "add") {
        check(isObject(original) && isObject(original.properties), `${where} is missing what it was.`);
        // Only what the map knows of the original: categories may have changed since.
        const properties = type === "station" ? { id, place: "station", status: "open" } : { id, tracks: 1 };
        for (const [prop, value] of Object.entries(original.properties)) {
            if (isValid(categories, prop, value)) properties[prop] = value;
        }
        out.original = { properties, coordinates: readShape(type, original.coordinates, where) };
    }
    if (action === "remove") return out;
    if (action === "add" || change.coordinates !== undefined) out.coordinates = readShape(type, change.coordinates, where);
    if (type === "line" && out.coordinates && change.stops !== undefined) Object.assign(out, readStops(change.stops, where));
    check(isObject(change.properties), `${where} has no properties.`);
    check(out.coordinates || Object.keys(change.properties).length, `${where} doesn't change anything.`);
    const allowed = new Set([...editableProps(type, categories), ...DETAIL_PROPS]);
    if (type === "station" && action === "add") editableProps("line", categories).concat("stn_kind").forEach(prop => allowed.add(prop));
    for (const [prop, value] of Object.entries(change.properties)) {
        check(allowed.has(prop), `${where} changes something the map doesn't have (${prop.slice(0, 40)}).`);
        const canBeNone = action === "edit" && !["status", "kind", "place"].includes(prop);
        check(value === null ? canBeNone : isValid(categories, prop, value), `${where} has a value the map doesn't have for ${prop}.`);
        out.properties[prop] = value;
    }
    if (type === "station" && action === "add") check(out.properties.place, `${where} doesn't say what it is.`);
    return out;
}

// { name, blank, changes: Map of id -> change } from a project file's text. Throws a ProjectError,
// whose message is for the user, if it isn't a good one.
export function readProject(text, categories) {
    check(text.length <= MAX_FILE_BYTES, "That file is too big to be a project.");
    let data;
    try { data = JSON.parse(text); } catch (e) { throw new ProjectError("That isn't a RailMaker project file."); }
    check(isObject(data) && data.format === FORMAT, "That isn't a RailMaker project file.");
    check(Number.isInteger(data.version) && data.version >= 1, "That project file has no valid version.");
    check(data.version <= FILE_VERSION, "That project was made with a newer version of RailMaker.");
    check(Array.isArray(data.changes), "That project file has no list of changes.");
    const blank = data.blank === true;
    const changes = new Map();
    data.changes.forEach((c, i) => {
        const change = readChange(c, i + 1, categories);
        check(!blank || change.action === "add", `Change ${i + 1} is to a railway that project doesn't have.`);
        check(!changes.has(change.id), `${change.id} is in that project twice.`);
        changes.set(change.id, change);
    });
    return { name: cleanName(data.name), blank, changes };
}

export function writeProject({ name, blank, changes }, mapSource) {
    return JSON.stringify({
        format: FORMAT, version: blank ? FILE_VERSION : 1, name, saved: new Date().toISOString(), map_source: mapSource,
        ...(blank ? { blank } : {}),
        changes: [...changes.values()].map(({ type, id, action, properties, coordinates, stops, original }) =>
            ({ type, id, action, ...(action === "remove" ? {} : { properties, coordinates, stops }), original })),
    });
}

const cleanName = name => (typeof name === "string" && name.trim().slice(0, 100)) || UNTITLED;
export const fileName = name => `${name.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "project"}${FILE_EXTENSION}`;
export const MAX_BYTES = MAX_FILE_BYTES;

// -------------------------------------------------------------- the open project
// The project open on the page: its changes, and whether it's blank (without the map's own
// railways). Each change makes a new Map, so undoing is going back to an earlier one. Calls onChange after anything about it changes.
export class Project {
    constructor(categories, mapSource, onChange) {
        Object.assign(this, { categories, mapSource, onChange });
        this.reset({ name: UNTITLED, changes: new Map() });
        this.restore();
    }

    reset({ name, changes, blank = false }, downloaded = true) {
        Object.assign(this, { name, changes, blank, downloaded, past: [], future: [] });
    }

    // Opens one in place of this.
    open(opened) {
        this.reset(opened);
        this.changed();
    }
    // Starts a new one: with the map's own railways, or blank.
    clear(blank = false) {
        this.open({ name: UNTITLED, changes: new Map(), blank });
    }

    rename(name) {
        name = cleanName(name);
        if (name !== this.name) {
            this.name = name;
            this.downloaded = this.downloaded && !this.changes.size && !this.blank;
        }
        this.changed();
    }

    // Takes a Map of every change as it is now.
    update(changes, blank = this.blank) {
        this.past.push(this.state());
        if (this.past.length > MAX_UNDO) this.past.shift();
        this.future = [];
        Object.assign(this, { changes, blank });
        this.downloaded = false;
        this.changed();
    }
    state() {
        return { changes: this.changes, blank: this.blank };
    }
    undo() { this.step(this.past, this.future); }
    redo() { this.step(this.future, this.past); }
    step(from, to) {
        if (!from.length) return;
        to.push(this.state());
        Object.assign(this, from.pop());
        this.downloaded = false;
        this.changed();
    }

    // The file's text, which is taken as downloaded.
    download() {
        const text = writeProject(this, this.mapSource);
        this.downloaded = true;
        this.changed();
        return text;
    }

    changed() {
        this.backUp();
        this.onChange();
    }

    // The copy in the browser. backedUp is false when there's no room for it.
    backUp() {
        try {
            localStorage.setItem(BACKUP_KEY, JSON.stringify({
                downloaded: this.downloaded, project: writeProject(this, this.mapSource),
            }));
            this.backedUp = true;
        } catch (e) {
            this.backedUp = false;
        }
    }
    restore() {
        this.backedUp = true;
        try {
            const saved = JSON.parse(localStorage.getItem(BACKUP_KEY));
            if (!saved) return;
            this.reset(readProject(saved.project, this.categories), saved.downloaded === true);
        } catch (e) {
            console.error("Couldn't restore the project kept in this browser:", e);
        }
    }
}
