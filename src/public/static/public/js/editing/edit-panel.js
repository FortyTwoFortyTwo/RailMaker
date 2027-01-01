// The panel for changing the railways: the user's project (new, upload, download, undo), the
// lines or stations picked on the map and their properties, drawing new ones (see
// edit-shapes.js), and a list of what's been changed.

import { map, mapEl } from "../common/basemap.js";
import {
    CRS_PATTERN, MAX_BYTES, NEW_LINE, NUMBER_RANGES, Project, changedProperties, coordinatesNow, editableProps, fileName,
    newId, newStation, propertiesNow, readProject, shapeOf, stopsNow, withProperty,
} from "./project.js";
import { justDismissed, openMenu } from "./edit-menu.js";
import * as railways from "../railways/railways.js";
import * as shapes from "./edit-shapes.js";
import { escapeHtml, fmt } from "../common/util.js";

const LIST_LIMIT = 200; // changes listed
const VARIOUS = "(various)"; // the value of a field the lines picked don't agree on
const NEEDS_VALUE = ["status", "kind", "place"];
// The labels of what's not in index.json's categories, or has another name there.
const LABELS = { name: "Name", place: "Kind", plats: "Platforms", crs: "Station code" };
const TEXT_LENGTHS = { name: 200, crs: 3 };

let index = null;
let project = null;
let open = false;
// What's picked, all lines or all stations: id -> { type, properties, coordinates }, as it was
// before any change. (For one added, as it was when picked.)
let picked = new Map();
let using = null; // the tool in use: "line", "station" or "move" (for as long as just one is picked)
let moving = null; // the id of what "move" has handles on
let drawn = 0;    // clicks of the line being drawn
let nextClick = "start"; // and what its next is for: see drawLine in edit-shapes.js
let crowded = false; // too many points in view to move them
let message = "";
let question = null; // { text, yes, go }, asked in the panel before something is replaced
let missing = [];    // changed lines and stations the map data doesn't have
let picking = 0;     // counts picks, as each waits for its lines

const control = L.control({ position: "topleft" });
control.onAdd = () => {
    control.div = L.DomUtil.create("div", "map-panel edit-panel");
    L.DomEvent.disableClickPropagation(control.div);
    L.DomEvent.disableScrollPropagation(control.div);
    return control.div;
};

// ------------------------------------------------------------------ drawing it
const button = (action, icon, label, { disabled = false, style = "outline-secondary", title = "", pressed = null } = {}) =>
    `<button type="button" class="btn btn-sm btn-${style}" data-action="${action}" data-key="${action}"` +
    `${disabled ? " disabled" : ""}${pressed === null ? "" : ` aria-pressed="${pressed}"`}${title ? ` title="${title}" aria-label="${title}"` : ""}>` +
    `<i class="fa-solid ${icon}" aria-hidden="true"></i>${label ? ` ${label}` : ""}</button>`;
const count = (n, one) => `${fmt.format(n)} ${one}${n === 1 ? "" : "s"}`;
const labelOf = prop => LABELS[prop] || index.categories[prop].label;

function valueLabel(prop, value) {
    const c = index.categories[prop];
    if (value === null) return c ? c.missing[0].toLowerCase() : "none";
    if (!c || !c.values) return `${value}${c && c.unit ? ` ${c.unit}` : ""}`;
    return (c.values.find(v => v.value === value) || { label: value }).label;
}

const isRemoved = id => (project.changes.get(id) || {}).action === "remove";
const isAdded = id => (project.changes.get(id) || {}).action === "add";
// What's been changed about one: nothing for one added, which has no original.
const editsOf = id => isAdded(id) ? {} : (project.changes.get(id) || {}).properties || {};
// One as it is now, given it as it was.
const nowOf = (id, { properties, coordinates }) => {
    const change = project.changes.get(id);
    return change ? { properties: propertiesNow(change), coordinates: coordinatesNow(change) } : { properties, coordinates };
};
const pickedType = () => picked.size ? [...picked.values()][0].type : null;
const NOUNS = { line: "track", station: "station" };
const unnamed = type => type === "station" ? "Unnamed station" : "Unnamed line";

function fieldHtml(prop, lines) {
    const values = new Set(lines.map(([id, line]) => nowOf(id, line).properties[prop] ?? null));
    const value = values.size === 1 ? [...values][0] : VARIOUS;
    const isChanged = lines.some(([id]) => prop in editsOf(id));
    const attrs = `id="edit-${prop}" data-prop="${prop}" data-key="field-${prop}"`;
    let input;
    if (TEXT_LENGTHS[prop] || NUMBER_RANGES[prop]) {
        const [min, max] = NUMBER_RANGES[prop] || [];
        const kind = TEXT_LENGTHS[prop] ? `type="text" maxlength="${TEXT_LENGTHS[prop]}"` : `type="number" min="${min}" max="${max}" step="1"`;
        const shown = value === null || value === VARIOUS ? "" : escapeHtml(value).replace(/"/g, "&quot;");
        input = `<input class="form-control form-control-sm" ${kind} ${attrs} value="${shown}"` +
            ` placeholder="${value === VARIOUS ? "Various" : "Not recorded"}">`;
    } else {
        const c = index.categories[prop];
        const option = (v, label, off) =>
            `<option value="${v}"${(value ?? "") === v ? " selected" : ""}${off ? " disabled" : ""}>${escapeHtml(label)}</option>`;
        // A route section's mixed value isn't one a track can have.
        const choices = c.values.filter(v => !v.mixed).map(v => option(v.value, v.label));
        if (value === VARIOUS) choices.unshift(option(VARIOUS, "Various", true));
        if (!NEEDS_VALUE.includes(prop) || value === null) {
            choices.unshift(option("", c.missing[0], NEEDS_VALUE.includes(prop)));
        }
        input = `<select class="form-select form-select-sm" ${attrs}>${choices.join("")}</select>`;
    }
    return `<div class="edit-field${isChanged ? " edit-field-changed" : ""}"><label for="edit-${prop}">${labelOf(prop)}</label>${input}</div>`;
}

const LINE_HINTS = {
    start: "Click where the line starts.",
    point: "Click the next point along the line.",
    bend: "Click where the line should bend towards: the further out, the curvier.",
    nextBend: "Click for how curvy it is next: the further away, the curvier. It carries on the way the line's going.",
    through: "Click where the curve goes to.",
};
function toolHtml() {
    if (using === "line") {
        const mode = (action, icon, label, on) => button(action, icon, label, { style: on ? "secondary" : "outline-secondary", pressed: on });
        return `<div class="edit-buttons">` + mode("drawCurved", "fa-bezier-curve", "Curved", shapes.isCurved()) +
            mode("drawStraight", "fa-slash", "Straight", !shapes.isCurved()) + `</div>` +
            `<div class="legend-note"><strong>${LINE_HINTS[nextClick === "bend" && drawn > 1 ? "nextBend" : nextClick]}</strong> Double-click to end the line. It snaps to lines nearby, unless you hold Alt.</div>` +
            `<div class="edit-buttons">` + button("finish", "fa-check", "Finish", { disabled: drawn < 2, style: "primary" }) +
            button("undoPoint", "fa-arrow-rotate-left", "Undo click", { disabled: !drawn }) + button("stop", "fa-xmark", "Cancel") + `</div>`;
    }
    return `<div class="legend-note">Click where the station goes. It snaps to a line nearby, unless you hold Alt.</div>` +
        `<div class="edit-buttons">` + button("stop", "fa-xmark", "Cancel") + `</div>`;
}

// How to move what's picked.
function movingHint(type, there) {
    if (there.length > 1) return type === "station" ? "Pick just one station to move it." : "Pick a single track to see its points.";
    if (type === "station") return "Drag the station to move it. It snaps to a line nearby, unless you hold Alt.";
    if (crowded) return "Zoom in to see this line's points.";
    const { stops } = project.changes.get(there[0][0]) || {};
    return "Drag a point to move it, or a faint one to add a point. Right-click a point to take it out, or click it " +
        "(it turns orange) and press Del. The ends snap to other lines." + (!stops ? "" :
        " Drag a square to change a curve, or right-click it to make that stretch straight. Other squares move if " +
        "they need to, to keep curves smoothly joined, unless you hold Alt.");
}

function pickedHtml() {
    if (!picked.size) {
        return `<div class="edit-buttons">` + button("drawLine", "fa-pen", "Draw line") + button("addStation", "fa-plus", "Add station") + `</div>` +
            `<div class="legend-note">Click a line or station to change it, and Shift+click to pick more. Right-click the map for a menu. ` +
            `Zoomed out, a line is a whole route section; zoom in for a single track.</div>`;
    }
    const lines = [...picked];
    const type = pickedType();
    const there = lines.filter(([id]) => !isRemoved(id));
    const names = new Set(lines.map(([id, line]) => nowOf(id, line).properties.name || unnamed(type)));
    const title = names.size === 1 ? escapeHtml([...names][0]) : count(names.size, "different name");
    return `<div class="legend-title">${title}</div>` +
        `<div class="legend-subtitle">${count(lines.length, NOUNS[type])} picked${there.length < lines.length ? `, ${fmt.format(lines.length - there.length)} removed` : ""}</div>` +
        (!there.length ? "" : `<div class="legend-note">${movingHint(type, there)}</div>` +
            editableProps(type, index.categories).map(prop => fieldHtml(prop, there)).join("")) +
        `<div class="edit-buttons">` +
        (type === "line" ? button("route", "fa-route", "Whole section", { title: "Pick every track of this route section" }) : "") +
        (there.length ? button("remove", "fa-trash", "Remove", { style: "outline-danger", title: "Remove (Del)" }) : "") +
        (lines.some(([id]) => project.changes.has(id) && !isAdded(id)) ? button("original", "fa-rotate-left", "Back to original") : "") +
        button("unpick", "fa-xmark", "Done") + `</div>`;
}

function changesHtml() {
    const changes = [...project.changes.values()];
    if (!changes.length) return "";
    const rows = changes.slice(-LIST_LIMIT).reverse().map(change => {
        const { type, id, action, properties, coordinates } = change;
        const name = propertiesNow(change).name || (action === "add" ? unnamed(type) : type === "line" ? `Line ${id}` : unnamed(type));
        const shown = editableProps(type, index.categories);
        const what = action === "remove" ? "removed" : action === "add" ? `new ${type}` : [
            ...(coordinates ? ["moved"] : []),
            ...Object.entries(properties).filter(([prop]) => shown.includes(prop))
                .map(([prop, value]) => `${labelOf(prop)}: ${valueLabel(prop, value)}`),
        ].join(", ");
        return `<button type="button" data-action="go" data-id="${id}" data-key="go-${id}"><strong>${escapeHtml(name)}</strong><br>` +
            `<span class="text-muted">${escapeHtml(what)}</span></button>`;
    }).join("");
    return `<hr><div class="legend-title">${count(changes.length, "change")}</div><div class="edit-list">${rows}</div>` +
        (changes.length > LIST_LIMIT ? `<div class="legend-note">The latest ${LIST_LIMIT} are listed.</div>` : "");
}

function notesHtml() {
    const notes = [];
    if (message) notes.push(escapeHtml(message));
    if (!project.backedUp) notes.push("This project is too big to keep in this browser: download it before leaving the page.");
    if (missing.length) {
        notes.push(`${count(missing.length, "change")} ${missing.length === 1 ? "is" : "are"} to something this map data doesn't have any more, so shown as saved.`);
    }
    if (!index.overview_ids && project.changes.size) {
        notes.push("Changes only show zoomed in, until the map data is rebuilt.");
    }
    const html = notes.map(note => `<div class="edit-message" role="status">${note}</div>`).join("");
    return !question ? html : html + `<div class="edit-message" role="alert">${escapeHtml(question.text)}<div class="edit-buttons">` +
        button("download", "fa-download", "Download") + button("yes", "fa-check", question.yes, { style: "danger" }) +
        button("no", "fa-xmark", "Cancel") + `</div></div>`;
}

function html() {
    const n = project.changes.size;
    const toggle = button("toggle", open ? "fa-chevron-up" : "fa-pen", open ? "Close" : `Edit railways${n ? ` (${fmt.format(n)})` : ""}`,
        { style: open ? "outline-secondary" : "primary" });
    if (!open) return toggle;
    return `<div class="edit-buttons">${toggle}` +
        button("undo", "fa-arrow-rotate-left", "", { disabled: !project.past.length, title: "Undo" }) +
        button("redo", "fa-arrow-rotate-right", "", { disabled: !project.future.length, title: "Redo" }) + `</div>` +
        `<input class="form-control form-control-sm" type="text" maxlength="100" data-key="name" data-project-name` +
        ` aria-label="Project name" value="${escapeHtml(project.name).replace(/"/g, "&quot;")}">` +
        `<div class="edit-buttons">` + button("new", "fa-file", "New") + button("upload", "fa-upload", "Upload") +
        button("download", "fa-download", "Download", { style: project.downloaded ? "outline-secondary" : "primary" }) + `</div>` +
        (project.downloaded ? "" : `<div class="legend-note">Changes not downloaded yet</div>`) +
        notesHtml() + `<hr>` + (using === null || using === "move" ? pickedHtml() : toolHtml()) + changesHtml();
}

// Redraws the panel, keeping the keyboard and the list where they were: in a moment, as a field
// gives its value before the keyboard has moved to the next. Not while a button is held down:
// leaving a field redraws, and the button being clicked would be lost.
let pressed = false;
let waiting = false;
let drawing = null;
function render() {
    if (drawing === null) drawing = setTimeout(draw);
}
function draw() {
    drawing = null;
    if (pressed) { waiting = true; return; }
    waiting = false;
    const { div } = control;
    const key = div.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const scrolled = [div.scrollTop, (div.querySelector(".edit-list") || {}).scrollTop || 0];
    div.classList.toggle("edit-open", open);
    div.innerHTML = html();
    div.scrollTop = scrolled[0];
    if (div.querySelector(".edit-list")) div.querySelector(".edit-list").scrollTop = scrolled[1];
    const again = key && [...div.querySelectorAll("[data-key]")].find(el => el.dataset.key === key);
    if (!again) return;
    again.focus({ preventScroll: true });
    if (again.matches("input")) again.select(); // as Tab does
}
function released() {
    pressed = false;
    // After the click it ends in.
    setTimeout(() => { if (waiting) render(); });
}

// The marks on the map, while the panel is open.
function mark() {
    const feature = (coordinates, name) => ({
        type: "Feature", properties: { mark: name },
        geometry: { type: Array.isArray(coordinates[0]) ? "LineString" : "Point", coordinates },
    });
    railways.highlight(!open ? [] : [
        ...[...project.changes.values()].map(c => feature(coordinatesNow(c), c.action === "remove" ? "removed" : "changed")),
        ...[...picked].map(([id, line]) => feature(nowOf(id, line).coordinates, "selected")),
    ]);
}
// Puts handles on the station or the line's points picked, if it's just one, and takes them off
// once it isn't.
function showHandles() {
    const [id] = picked.size === 1 ? picked.keys() : [null];
    if (using === "move" && moving !== id) stopTool();
    if (using === null && id !== null) startMoving();
}
function refresh() {
    showHandles();
    render();
    mark();
}

// ------------------------------------------------------------- changing things
function projectChanged() {
    // Undoing can take away one that was added.
    for (const id of picked.keys()) if (String(id).startsWith("new-") && !project.changes.has(id)) picked.delete(id);
    if (using === "move" && !movedHere) startMoving(); // undone, say: put the handles where it is now
    refresh();
    railways.showChanges(project.changes).then(ids => {
        if (ids === null || ids.join() === missing.join()) return;
        missing = ids;
        render();
    }).catch(failed);
}
function failed(err) {
    console.error(err);
    message = "Something couldn't be loaded, so the map may not show every change.";
    render();
}

async function setProperty(prop, value) {
    let lines = picked;
    if (prop === "route_tracks") {
        try {
            lines = new Map([...await givenTracksWith(picked), ...picked]);
        } catch (err) {
            return failed(err);
        }
    }
    const changes = new Map(project.changes);
    for (const [id, { type, ...original }] of lines) {
        if (isRemoved(id)) continue;
        const change = project.changes.get(id);
        if (isAdded(id)) {
            const { properties } = change;
            changes.set(id, { ...change, properties: changedProperties(properties, withProperty(properties, {}, prop, value)) });
            continue;
        }
        const properties = withProperty(original.properties, editsOf(id), prop, value);
        if (Object.keys(properties).length || (change && change.coordinates)) {
            changes.set(id, { type, id, action: "edit", ...change, properties, original });
        } else {
            changes.delete(id);
        }
    }
    project.update(changes);
}

// The other tracks along the same route sections that have been given a number of tracks, which
// is the route's: they'd disagree if only these had a new one.
async function givenTracksWith(lines) {
    const given = id => !isRemoved(id) && "route_tracks" in editsOf(id);
    if (![...project.changes.keys()].some(id => !lines.has(id) && !isAdded(id) && given(id))) return new Map();
    const mapped = [...lines].filter(([id]) => !isAdded(id)).map(([id, { coordinates }]) => ({ id, coordinates }));
    const ids = (await railways.routeOf(mapped)).filter(id => !lines.has(id) && project.changes.has(id) && given(id));
    return new Map(ids.map(id => [id, before(project.changes.get(id))]));
}

// Adds a line or station, and picks it. shape is { coordinates, and for a line with curves stops }.
function add(type, properties, shape) {
    const id = newId();
    picked = new Map([[id, { type, properties, coordinates: shape.coordinates }]]);
    project.update(new Map(project.changes).set(id, { type, id, action: "add", properties, ...shape }));
}

// Lets the one picked be moved with handles on the map, or stops if it can't be.
let movedHere = false; // while the handles are what's changing the project
function startMoving() {
    const [[id, was]] = picked.size === 1 ? picked : [[null]];
    if (id === null || isRemoved(id)) return stopTool();
    const changed = shape => {
        const { type, ...original } = was;
        const change = project.changes.get(id) || { type, id, action: "edit", properties: {}, original };
        movedHere = true;
        project.update(new Map(project.changes).set(id, { ...change, ...shape }));
        movedHere = false;
    };
    using = "move";
    moving = id;
    if (was.type === "station") {
        return shapes.moveStation(nowOf(id, was).coordinates, { changed: coordinates => changed({ coordinates }) });
    }
    shapes.moveLine(id, stopsNow(project.changes.get(id) || { original: was }), {
        changed: stops => changed(shapeOf(stops)),
        crowded(now) {
            if (now === crowded) return;
            crowded = now;
            render();
        },
    });
}
function stopTool() {
    shapes.stop();
    using = null;
    moving = null;
    crowded = false;
}

// Reads a field the user has changed, and gives its value to the lines picked.
function fieldChanged(input) {
    const { prop } = input.dataset;
    const text = input.value.trim();
    message = "";
    if (NUMBER_RANGES[prop]) {
        const [min, max] = NUMBER_RANGES[prop];
        const n = Number(text);
        if (input.validity.badInput || (text && !(Number.isInteger(n) && n >= min && n <= max))) {
            message = `${labelOf(prop)} must be a whole number from ${min} to ${max}.`;
            return render();
        }
        return setProperty(prop, text ? n : null);
    }
    if (prop === "crs" && text && !CRS_PATTERN.test(text.toUpperCase())) {
        message = "A station code is three letters.";
        return render();
    }
    setProperty(prop, (prop === "crs" ? text.toUpperCase() : text) || null);
}

function download() {
    const url = URL.createObjectURL(new Blob([project.download()], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName(project.name);
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// Does something that replaces the project, asking first if it has changes not downloaded.
function replacing(text, yes, go) {
    if (project.downloaded) return go();
    question = { text: `"${project.name}" has changes you haven't downloaded. ${text}`, yes, go };
    render();
}

async function upload(file) {
    message = "";
    try {
        if (file.size > MAX_BYTES) throw new Error("That file is too big to be a project.");
        const opened = readProject(await file.text(), index.categories);
        replacing(`Open "${opened.name}" in its place?`, "Open", () => {
            stopTool();
            picked = new Map();
            project.open(opened);
            if (project.changes.size) goTo([...project.changes.values()].map(coordinatesNow));
        });
    } catch (err) {
        message = err.message;
        render();
    }
}
const fileInput = document.createElement("input");
fileInput.type = "file";
fileInput.accept = ".json,application/json";
fileInput.addEventListener("change", () => {
    if (fileInput.files.length) upload(fileInput.files[0]);
    fileInput.value = ""; // so the same file can be picked again
});

// Shows some lines and stations, given their coordinates.
function goTo(shapesToShow) {
    let [west, south, east, north] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [lng, lat] of shapesToShow.flatMap(shape => Array.isArray(shape[0]) ? shape : [shape])) {
        [west, south] = [Math.min(west, lng), Math.min(south, lat)];
        [east, north] = [Math.max(east, lng), Math.max(north, lat)];
    }
    map.fitBounds([[south, west], [north, east]], { padding: [60, 60], maxZoom: 16 });
}

// How a change's line or station was before it, or as it is now if it's been added.
const before = change => ({
    type: change.type, ...(change.original || { properties: change.properties, coordinates: change.coordinates }),
});
// The lines with some ids, as they were: from the project if it's changed them, or the map.
async function linesOf(ids) {
    const found = await railways.originalLines(ids.filter(id => !project.changes.has(id)));
    const out = new Map();
    for (const id of ids) {
        const change = project.changes.get(id);
        const f = found.get(id);
        if (change) out.set(id, before(change));
        else if (f) out.set(id, { type: "line", properties: f.properties, coordinates: f.geometry.coordinates });
    }
    return out;
}
async function stationOf(id) {
    const change = project.changes.get(id);
    if (change) return new Map([[id, before(change)]]);
    const f = await railways.originalStation(id);
    return new Map(f ? [[id, { type: "station", properties: f.properties, coordinates: f.geometry.coordinates }]] : []);
}

// Picks the station or lines under a click; with Shift or Ctrl, adds them to those picked, or
// takes them out if they all are already. Lines and stations aren't picked together.
async function pick(e) {
    const adding = e.originalEvent.shiftKey || e.originalEvent.ctrlKey || e.originalEvent.metaKey;
    const thisPick = ++picking;
    const { ids, type } = await whatIsAt(e);
    if (thisPick === picking) await pickThese(ids, type, adding);
}
// The station or lines at a place on the map: { ids (null for none), type }.
async function whatIsAt(e) {
    const station = railways.stationAt(e);
    return station === null ? { ids: await railways.tracksAt(e), type: "line" } : { ids: [station], type: "station" };
}
// Resolves with whether they were: not if something else has been picked meanwhile.
async function pickThese(ids, type, adding = false) {
    const thisPick = ++picking;
    message = "";
    if (!ids) {
        if (!adding) picked = new Map();
        if (map.getZoom() < index.detail_min_zoom) message = "Zoom in further to pick a line.";
        refresh();
        return false;
    }
    const found = type === "line" ? await linesOf(ids) : await stationOf(ids[0]);
    if (thisPick !== picking) return false;
    if (!adding || pickedType() !== type) picked = found;
    else if (ids.every(id => picked.has(id))) ids.forEach(id => picked.delete(id));
    else found.forEach((one, id) => picked.set(id, one));
    refresh();
    return true;
}

// Gives the value of the field being typed in to what's picked, before something else is.
function leaveField() {
    const { activeElement } = document;
    if (control.div.contains(activeElement)) activeElement.blur();
}

// A click on the map: for the tool in use, or else to pick what's there. Clicking elsewhere ends
// moving.
function mapClicked(e) {
    leaveField();
    if (using === "move") stopTool();
    else if (using) return shapes.click(e);
    pick(e).catch(failed);
}

// The menu for a right-click: for the line being drawn, or else for what's there and what can be
// added. It opens the panel, if what's chosen needs it.
async function openMenuAt(e) {
    leaveField();
    if (using === "line") {
        return openMenu(e.containerPoint, [
            { icon: "fa-check", label: "Finish line here", go() { shapes.click(e); shapes.finish(); } },
            ...(drawn ? [{ icon: "fa-arrow-rotate-left", label: "Take back last click", go: shapes.undoPoint }] : []),
            shapes.isCurved() ? { icon: "fa-slash", label: "Draw straight", go: ACTIONS.drawStraight }
                : { icon: "fa-bezier-curve", label: "Draw curves", go: ACTIONS.drawCurved },
            { icon: "fa-xmark", label: "Cancel line", go: ACTIONS.stop },
        ]);
    }
    const thisPick = ++picking;
    const { ids, type } = await whatIsAt(e);
    if (thisPick !== picking) return;
    const opened = go => () => {
        if (!open) ACTIONS.toggle();
        stopTool();
        go();
    };
    // Picks what's there, then does something with it.
    const withIt = (icon, label, go = () => {}) =>
        ({ icon, label, go: opened(() => pickThese(ids, type).then(done => { if (done) go(); }).catch(failed)) });
    const one = type === "station" ? "station" : ids && ids.length > 1 ? "route section" : "track";
    openMenu(e.containerPoint, [
        ...(!ids ? [] : [
            withIt("fa-pen", `Change this ${one}`),
            withIt("fa-trash", `Remove this ${one}`, ACTIONS.remove),
            null,
        ]),
        { icon: "fa-route", label: "Start a line here", go: opened(() => ACTIONS.drawLine(null, shapes.placeAt(e.latlng, { event: e.originalEvent }).point)) },
        { icon: "fa-plus", label: "Add a station here", go: opened(() => {
            const { point, line } = shapes.placeAt(e.latlng, { event: e.originalEvent });
            picking++;
            add("station", newStation(line, index.categories), { coordinates: point });
        }) },
    ]);
}

const ACTIONS = {
    toggle() {
        stopTool();
        open = !open;
        question = null;
        message = "";
        if (open) railways.turnOn();
        else picked = new Map();
        refresh();
    },
    undo: () => shapes.undoPoint() || project.undo(),
    redo: () => project.redo(),
    download,
    upload: () => fileInput.click(),
    new: () => replacing("Start a new one in its place?", "Start new", () => {
        stopTool();
        picked = new Map();
        project.clear();
    }),
    yes() {
        const { go } = question;
        question = null;
        go();
    },
    no() {
        question = null;
        render();
    },
    drawLine(_, start) {
        picking++;
        picked = new Map();
        shapes.drawLine({
            start,
            changed(clicks, next) {
                drawn = clicks;
                nextClick = next;
                render();
            },
            done(stops) {
                using = null;
                add("line", { ...NEW_LINE }, shapeOf(stops));
            },
        });
        using = "line";
        refresh();
    },
    addStation() {
        picking++;
        picked = new Map();
        shapes.placeStation({
            done(point, line) {
                using = null;
                add("station", newStation(line, index.categories), { coordinates: point });
            },
        });
        using = "station";
        refresh();
    },
    drawCurved: () => shapes.setCurved(true),
    drawStraight: () => shapes.setCurved(false),
    finish: shapes.finish,
    undoPoint: shapes.undoPoint,
    stop() {
        stopTool();
        refresh();
    },
    remove() {
        if ([...picked.keys()].every(isRemoved)) return;
        stopTool();
        const changes = new Map(project.changes);
        for (const [id, { type, ...original }] of picked) {
            if (isAdded(id)) changes.delete(id);
            else changes.set(id, { type, id, action: "remove", properties: {}, original });
        }
        project.update(changes);
    },
    // The last click of a line being drawn, the point chosen, or else everything picked.
    deleteKey() {
        if (using === "line") return shapes.undoPoint();
        message = "";
        const done = shapes.deletePoint();
        if (done === null) return ACTIONS.remove();
        if (!done) message = "A line needs two points. To remove all of it, click Remove.";
        render();
    },
    original() {
        const changes = new Map(project.changes);
        for (const id of picked.keys()) if (!isAdded(id)) changes.delete(id);
        project.update(changes);
    },
    unpick() {
        stopTool();
        picked = new Map();
        refresh();
    },
    async route() {
        const thisPick = ++picking;
        const ids = await railways.routeOf([...picked].map(([id, { coordinates }]) => ({ id, coordinates })));
        const lines = await linesOf(ids);
        if (thisPick !== picking) return;
        lines.forEach((line, id) => picked.set(id, line));
        refresh();
    },
    go(target) {
        const change = [...project.changes.values()].find(c => String(c.id) === target.dataset.id);
        stopTool();
        picking++;
        picked = new Map([[change.id, before(change)]]);
        goTo([coordinatesNow(change)]);
        refresh();
    },
};

function listen() {
    const { div } = control;
    div.addEventListener("pointerdown", e => { pressed = Boolean(e.target.closest("button")); }, true);
    window.addEventListener("pointerup", released, true);
    window.addEventListener("pointercancel", released, true);
    div.addEventListener("click", e => {
        const target = e.target.closest("[data-action]");
        if (!target) return;
        message = "";
        if (question && !["yes", "no", "download"].includes(target.dataset.action)) question = null;
        Promise.resolve(ACTIONS[target.dataset.action](target)).catch(failed);
    });
    div.addEventListener("change", e => {
        if (e.target.dataset.prop) fieldChanged(e.target);
        else if ("projectName" in e.target.dataset) project.rename(e.target.value);
    });
    map.on("click", e => {
        // A click on a panel that redraws itself reaches the map too, from a button that's gone.
        if (open && e.originalEvent.target.isConnected && !justDismissed()) mapClicked(e);
    });
    map.on("contextmenu", e => openMenuAt(e).catch(failed));
    document.addEventListener("keydown", e => {
        if (!open || e.target.matches("input[type=text], input[type=number]")) return;
        const inList = e.target.matches("select"); // which has its own use for some keys
        if (e.key === "Delete") {
            if (!inList && !e.repeat && !question) ACTIONS.deleteKey();
            return;
        }
        if (using === "move" && ["Escape", "Enter"].includes(e.key)) {
            if (e.key === "Escape" && !inList) ACTIONS.unpick(); // there's nothing to finish
            return;
        }
        if (using && (e.key === "Escape" || (e.key === "Enter" && !e.target.closest("button")))) {
            ACTIONS[e.key === "Enter" && using === "line" ? "finish" : "stop"]();
            return;
        }
        if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
        const key = e.key.toLowerCase();
        const action = key === "y" || (key === "z" && e.shiftKey) ? "redo" : key === "z" ? "undo" : null;
        if (!action) return;
        e.preventDefault();
        ACTIONS[action]();
    });
    // A project file dropped on the map.
    const hasFile = e => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    mapEl.addEventListener("dragover", e => {
        if (!hasFile(e)) return;
        e.preventDefault();
        mapEl.classList.add("edit-dropping");
    });
    mapEl.addEventListener("dragleave", () => mapEl.classList.remove("edit-dropping"));
    mapEl.addEventListener("drop", e => {
        mapEl.classList.remove("edit-dropping");
        if (!hasFile(e)) return;
        e.preventDefault();
        if (!open) ACTIONS.toggle();
        upload(e.dataTransfer.files[0]);
    });
    window.addEventListener("beforeunload", e => {
        if (!project.backedUp && !project.downloaded) e.preventDefault();
    });
}

// Adds the panel once the railways' index has loaded, with the project kept in this browser.
export function addEditPanel() {
    railways.whenLoaded().then(loaded => {
        index = loaded;
        project = new Project(index.categories, index.source, projectChanged);
        control.addTo(map);
        listen();
        render();
        if (project.changes.size) projectChanged();
    }).catch(err => console.error(err)); // the railways' own panel says so
}
