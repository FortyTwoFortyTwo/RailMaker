// The panel for changing the railways: the user's project (new, upload, download, undo), the
// lines or stations picked on the map and their properties, drawing new ones (see
// edit-shapes.js), and a list of what's been changed.

import { map, mapEl } from "../common/basemap.js";
import {
    CRS_PATTERN, MAX_BYTES, NEW_LINE, NUMBER_RANGES, Project, changedProperties, coordinatesNow, editableProps, fileName,
    linesAt, movedWith, newId, newStation, propertiesNow, propertiesOfPart, readProject,
    shapeOf, stopsNow, withProperty, withShapes,
} from "./project.js";
import {
    cornerAngle, differentWays, endAt, extended, goesOn, isCorner, joinedSmoothly, lineThrough, loopedSmoothly, moveShaper,
    reversed, waysFrom, waysFromPlace,
} from "./curves.js";
import { distance, distancesAlong, isAt } from "./geometry.js";
import { onBox } from "./box-select.js";
import { justDismissed, openMenu } from "./edit-menu.js";
import {
    choose as chooseFit, fitHtml, found as foundFit, gradeChosen, isFitting, isFittingLines, partsToUse, showStray, startFitting, stopFitting,
} from "./fit-panel.js";
import { isOn as isProfileOn, setOn as setProfileOn, showProfile } from "./profile-panel.js";
import { asOneLine, nextOffGround } from "./routes.js";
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
// What's picked, lines and stations: id -> { type, properties, coordinates }, as it was
// before any change. (For one added, as it was when picked.)
let picked = new Map();
let using = null; // the tool in use: "line", "station" or "move" (for as long as just one is picked)
let moving = null; // the id of what "move" has handles on
let drawn = 0;    // clicks of the line being drawn
let nextClick = "start"; // and what its next is for: see drawLine in edit-shapes.js
let crowded = false; // too many points in view to move them
let message = "";
// { text, answers: [{ label, go, style }, ...] }, asked in the panel before something is replaced.
let question = null;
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
// Whether where a line is is the project's own, not the map's.
const isOwn = id => Boolean((project.changes.get(id) || {}).coordinates);
// What's been changed about one: nothing for one added, which has no original.
const editsOf = id => isAdded(id) ? {} : (project.changes.get(id) || {}).properties || {};
// One as it is now, given it as it was.
const nowOf = (id, { properties, coordinates }) => {
    const change = project.changes.get(id);
    return change ? { properties: propertiesNow(change), coordinates: coordinatesNow(change) } : { properties, coordinates };
};
const stopsOf = (id, { coordinates }) => stopsNow(project.changes.get(id) || { coordinates });
// The change there is to a line or station, or else one that doesn't change anything yet.
const changeOf = (id, { type, ...original }) =>
    project.changes.get(id) || { type, id, action: "edit", properties: {}, original };
const ofType = type => new Map([...picked].filter(([, one]) => one.type === type));
const TYPES = ["line", "station"];
const NOUNS = { line: "track", station: "station" };
const unnamed = type => type === "station" ? "Unnamed station" : "Unnamed line";

// A field for a property of some lines, or some stations.
function fieldHtml(type, prop, lines) {
    const values = new Set(lines.map(([id, line]) => nowOf(id, line).properties[prop] ?? null));
    const value = values.size === 1 ? [...values][0] : VARIOUS;
    const isChanged = lines.some(([id]) => prop in editsOf(id));
    const attrs = `id="edit-${type}-${prop}" data-type="${type}" data-prop="${prop}" data-key="field-${type}-${prop}"`;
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
    return `<div class="edit-field${isChanged ? " edit-field-changed" : ""}"><label for="edit-${type}-${prop}">${labelOf(prop)}</label>${input}</div>`;
}

const LINE_HINTS = {
    start: "Click where the line starts.",
    startEnd: "Click the end of the line to carry on from.",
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
            `<div class="legend-note"><strong>${LINE_HINTS[nextClick]}</strong> Double-click to end the line. It snaps to stations and lines nearby, unless you hold Alt.</div>` +
            `<div class="edit-buttons">` + button("finish", "fa-check", "Finish", { disabled: drawn < 2, style: "primary" }) +
            button("undoPoint", "fa-arrow-rotate-left", "Undo click", { disabled: !drawn }) + button("stop", "fa-xmark", "Cancel") + `</div>`;
    }
    return `<div class="legend-note">Click where the station goes. It snaps to a line nearby, unless you hold Alt.</div>` +
        `<div class="edit-buttons">` + button("stop", "fa-xmark", "Cancel") + `</div>`;
}

// How to move what's picked.
function movingHint(there) {
    if (there.length > 1) return "Pick a single track to move its points, or a single station to move it.";
    if (there[0][1].type === "station") return "Drag the station to move it, with any lines you've snapped to it. It snaps to a line nearby, unless you hold Alt.";
    if (crowded) return "Zoom in to see this line's points.";
    const { stops } = project.changes.get(there[0][0]) || {};
    return "Drag a point to move it, or a faint one to add a point. Right-click a point to delete it, split the line or join the curves smoothly there, " +
        "or click it (it turns orange) and press Del. Points snap to stations, and the ends to other lines too, unless you hold Alt." + (!stops ? "" :
        " Drag a square to change a curve, or right-click it to make that stretch straight. Other squares move if " +
        "they need to, to keep curves smoothly joined, unless you hold Alt.");
}

function pickedHtml() {
    if (!picked.size) {
        const isEmpty = project.blank && !project.changes.size;
        return `<div class="edit-buttons">` + button("drawLine", "fa-pen", "Draw line") + button("addStation", "fa-plus", "Add station") +
            (isEmpty ? "" : button("removeAll", "fa-trash", "Delete everything", { style: "outline-danger" })) + `</div>` +
            (!project.blank ? "" : `<div class="legend-note">Started from scratch, without the existing railways.</div>` +
                `<div class="edit-buttons">` + button("bringBack", "fa-rotate-left", "Bring them back") + `</div>`) +
            `<div class="legend-note">Click a line or station to change it, and Shift+click to pick more. ` +
            `Drag a box with the right mouse button to pick all it touches, or right-click the map for a menu. ` +
            `Zoomed out, a line is a whole route section; zoom in for a single track.</div>`;
    }
    const lines = [...picked];
    const there = lines.filter(([id]) => !isRemoved(id));
    const names = new Set(lines.map(([id, line]) => nowOf(id, line).properties.name || unnamed(line.type)));
    const title = names.size === 1 ? escapeHtml([...names][0]) : count(names.size, "different name");
    if (isFitting()) return `<div class="legend-title">Fit ${title} to the terrain</div>` + fitHtml(button);
    const types = TYPES.filter(type => ofType(type).size);
    const counts = types.map(type => count(ofType(type).size, NOUNS[type])).join(" and ");
    // The fields of each type, under a heading if there are both.
    const fields = type => {
        const ones = there.filter(([, one]) => one.type === type);
        return !ones.length ? "" : (types.length > 1 ? `<div class="edit-type">${count(ones.length, NOUNS[type])}</div>` : "") +
            editableProps(type, index.categories).map(prop => fieldHtml(type, prop, ones)).join("");
    };
    return `<div class="legend-title">${title}</div>` +
        `<div class="legend-subtitle">${counts} picked${there.length < lines.length ? `, ${fmt.format(lines.length - there.length)} removed` : ""}</div>` +
        (!there.length ? "" : `<div class="legend-note">${movingHint(there)}</div>` + types.map(fields).join("")) +
        `<div class="edit-buttons">` +
        (types.includes("line") ? button("route", "fa-route", "Whole section", { title: "Pick every track of this route section" }) : "") +
        (there.length && types.length === 1 && (there.length === 1 || types[0] === "line") ? button("carryOn", "fa-arrow-trend-up", shapes.hasChosenPoint() ? "Continue from point" : "Continue line",
            { title: `Carry on the way ${types[0] === "station" ? "the line here" : "this one"} is going. From its end it's made longer, and from anywhere else it's a new line` }) : "") +
        (there.some(([, { type }]) => type === "line") ? button("profile", "fa-chart-area", "Height profile",
            { style: isProfileOn() ? "secondary" : "outline-secondary", pressed: isProfileOn(), title: "Height profile: show the height of the ground along it" }) : "") +
        ((lines.length === 1 ? there.length && types[0] === "line" : canFitTogether()) ? button("fit", "fa-mountain", "Fit to terrain",
            { title: "Fit to terrain: look for an easier way for it nearby, around hills and water" }) : "") +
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
    if (!index.overview_ids && project.changes.size && !project.blank) {
        notes.push("Changes only show zoomed in, until the map data is rebuilt.");
    }
    const html = notes.map(note => `<div class="edit-message" role="status">${note}</div>`).join("");
    return !question ? html : html + `<div class="edit-message" role="alert">${escapeHtml(question.text)}<div class="edit-buttons">` +
        (project.downloaded ? "" : button("download", "fa-download", "Download")) +
        question.answers.map(({ label, style = "danger" }, i) => button(`answer${i}`, "fa-check", label, { style })).join("") +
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
// gives its value before the keyboard has moved to the next. Not while a button or slider is held down:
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
    if (isFitting()) {
        if (using === "move") stopTool();
        return;
    }
    if (using === "move" && moving !== id) stopTool();
    if (using === null && id !== null) startMoving();
}
function refresh() {
    // Something else has been picked, or it's been changed.
    const now = [...picked].map(([id, one]) => ({ id, coordinates: isRemoved(id) ? null : nowOf(id, one).coordinates }));
    if (isFitting() && !isFittingLines(now)) stopFitting();
    showHandles();
    render();
    mark();
    profilePicked();
}

// ------------------------------------------------------------- lines of one route
// A line as routes.js takes it.
const routeLine = (id, was) => ({ id, was, stops: stopsOf(id, was), struct: nowOf(id, was).properties.struct || null });
const pickedLines = () => [...ofType("line")].filter(([id]) => !isRemoved(id)).map(([id, was]) => routeLine(id, was));
// The project's own lines, but for some.
const ownLinesBut = lines => [...project.changes.values()]
    .filter(({ type, id, action }) => type === "line" && action !== "remove" && isOwn(id) && !lines.some(line => line.id === id))
    .map(change => routeLine(change.id, before(change)));
const hasAtMostOneOfMaps = lines => lines.filter(({ id }) => !isAdded(id)).length <= 1;
// Whether lines could be parts of one: alike but for what they're on or in, and at most one the map's, as
// only the project's own can be taken away.
function areAlike(lines) {
    if (!hasAtMostOneOfMaps(lines)) return false;
    const kinds = lines.map(({ id, was }) => {
        const { struct, ...rest } = propertiesOfPart(changeOf(id, was), index.categories);
        return JSON.stringify(Object.entries(rest).sort());
    });
    return kinds.every(kind => kind === kinds[0]);
}
// Whether the several picked are all lines that are parts of one.
function canFitTogether() {
    const lines = pickedLines();
    return lines.length > 1 && lines.length === picked.size && areAlike(lines) && asOneLine(lines) !== null;
}
// The line picked, or those that are one route, with the rest of its route as far as where it's on the
// ground: a tunnel can't be fitted without what leads to it. Null if they aren't one.
function linesToFit() {
    if (picked.size > 1 && !canFitTogether()) return null;
    const lines = pickedLines();
    if (!lines.length) return null;
    const others = ownLinesBut(lines).filter(line => areAlike([lines[0], line]));
    for (;;) {
        const next = nextOffGround(lines, others.filter(line => !lines.includes(line)))
            .find(line => hasAtMostOneOfMaps([...lines, line]) && asOneLine([...lines, line]));
        if (!next) return lines;
        lines.push(next);
    }
}
// The one of those picked that the route found for them is a change to: the map's, if one is.
const mainOf = ones => [...ones.keys()].find(id => !isAdded(id)) ?? [...ones.keys()][0];

// With the track's height too, for a line that's being fitted to the terrain, or lines that are all the
// project's own: where the map's railways really are isn't known. Nor is it for only part of a route, if
// it's off the ground where the rest carries on.
function profilePicked() {
    const lines = [...ofType("line")].filter(([id]) => !isRemoved(id));
    const ids = lines.map(([id]) => id);
    const now = lines.map(([id, line]) => nowOf(id, line));
    if (foundFit()) {
        const { coordinates, parts } = foundFit();
        return showProfile([coordinates], { what: "along the new route", grade: gradeChosen(), ids, along: [parts] });
    }
    const isWhole = () => {
        const ours = pickedLines();
        return !nextOffGround(ours, ownLinesBut(ours)).length;
    };
    const hasTrack = isFitting() || (ids.length > 0 && ids.every(isOwn) && isWhole());
    showProfile(now.map(({ coordinates }) => coordinates), {
        grade: hasTrack ? gradeChosen() : null, ids, along: now.map(({ properties }) => [{ length: Infinity, properties }]),
    });
}

// ------------------------------------------------------------- changing things
function projectChanged() {
    // Undoing can take away one that was added, or the map's own.
    for (const id of picked.keys()) {
        if ((project.blank || String(id).startsWith("new-")) && !project.changes.has(id)) picked.delete(id);
    }
    if (using === "move" && !movedHere) startMoving(); // undone, say: put the handles where it is now
    refresh();
    railways.showChanges(project.changes, project.blank).then(ids => {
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

// Gives the lines picked, or the stations, a value.
async function setProperty(type, prop, value) {
    let lines = ofType(type);
    if (prop === "route_tracks") {
        try {
            lines = new Map([...await givenTracksWith(lines), ...lines]);
        } catch (err) {
            return failed(err);
        }
    }
    const changes = new Map(project.changes);
    for (const [id, { type: _, ...original }] of lines) {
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
    const changed = (shape, lines = []) => {
        movedHere = true;
        project.update(withShapes(new Map(project.changes).set(id, { ...changeOf(id, was), ...shape }), lines));
        movedHere = false;
    };
    using = "move";
    moving = id;
    if (was.type === "station") {
        return shapes.moveStation(nowOf(id, was).coordinates, {
            linesAt: point => linesAt(project.changes, point),
            changed: (coordinates, lines) => changed({ coordinates }, lines),
        });
    }
    shapes.moveLine(id, stopsOf(id, was), {
        changed: stops => changed(shapeOf(stops)),
        crowded(now) {
            if (now === crowded) return;
            crowded = now;
            render();
        },
        chose: render,
        menu: at => openPointMenu(at).catch(failed),
    });
}
function stopTool() {
    shapes.stop();
    using = null;
    moving = null;
    crowded = false;
}

// Draws a line that carries on those at a place, or within some metres of it: see drawLine in
// edit-shapes.js.
const AT_STATION_M = 100; // how far its lines can be from a station's place on the map
async function carryOnFrom(place, reach) {
    const thisPick = ++picking;
    const lines = await railways.linesNear(place, reach);
    if (thisPick !== picking) return;
    const ways = differentWays(place, lines.flatMap(line => waysFromPlace(stopsOf(line.id, line), place)));
    if (ways.length) return ACTIONS.drawLine(null, { starts: [{ point: place, ways }] });
    message = "There's no line here to continue.";
    render();
}

// Adds a line that carries on from a place, where it was coming from way. If that's the end of a
// line, it's made longer instead, unless there's another that goes on from there already. Of
// several lines ending there, it's one of those in preferred if it can be.
async function addOnto(stops, way, preferred) {
    const place = stops[0].point;
    const near = (await railways.linesNear(place, 1)).map(line => ({ id: line.id, stops: stopsOf(line.id, line) }));
    const ending = near.filter(line => endAt(line.stops, place, way) >= 0
        && !near.some(other => other !== line && goesOn(other.stops, place, way)));
    for (const { id } of ending.sort((a, b) => preferred.has(b.id) - preferred.has(a.id))) {
        // What's drawn can be only part of it.
        const was = asItWas(id, "line", project.changes.has(id) ? null : await railways.originalLineAt(id, place));
        if (!was) continue;
        const now = stopsOf(id, was);
        const i = endAt(now, place, way);
        if (i < 0) continue;
        picked = new Map([[id, was]]);
        project.update(new Map(project.changes).set(id, { ...changeOf(id, was), ...shapeOf(extended(now, i, stops)) }));
        return;
    }
    add("line", { ...NEW_LINE }, shapeOf(stops));
}

// --------------------------------------------------- joining curves smoothly
const CORNER_PX = 12;         // how near a corner a right-click has to be to be for that
const MOST_OF_LOOP = 0.1;     // the most of a line's length its ends can be apart and be meant as a loop
const SMOOTH_ITEM = { icon: "fa-bezier-curve", label: "Join the curves smoothly here" };

// The corner where two lines meet, or at a point of one: { sides, way, isLoop, isOnItself }, or null if
// there isn't one. sides is what can change, each { id, was, stops, i (which of its stops it is),
// isAfter (whether it's the part of the line after that) }. There are two, or one if it's where a line
// makes a loop (isLoop), or meets one partway along, which goes on that way (isOnItself if that's the
// same line). With an id, it has to be of that line.
async function cornerAt(place, only = null) {
    const lines = [];
    for (const { id } of await railways.linesNear(place, 1)) {
        // What's drawn can be only part of it.
        const was = asItWas(id, "line", project.changes.has(id) ? null : await railways.originalLineAt(id, place));
        if (!was) continue;
        const stops = stopsOf(id, was);
        // It can be there more than once, as with a loop.
        const there = stops.flatMap(({ point }, i) => isAt(point, place) ? [i] : []);
        for (const i of there.length ? there : [-1]) lines.push({ id, was, stops, i });
    }
    if (lines.length === 1 && lines[0].i >= 0) {
        const [{ stops, ...line }] = lines;
        const last = stops.length - 1;
        if ([0, last].includes(line.i) && nearlyMeets(stops)) {
            return { sides: [{ ...line, stops: moveShaper(stops, last, false, stops[0].point) }], isLoop: true };
        }
    }
    const isEnd = ({ stops, i }) => i === 0 || i === stops.length - 1;
    const sideOf = line => ({ ...line, isAfter: line.i === 0 });
    for (const line of lines.filter(({ id, i }) => i >= 0 && (only === null || id === only))) {
        const ways = waysFrom(line.stops, line.i);
        if (!isEnd(line)) {
            if (ways.length < 2 || !isCorner(cornerAngle(place, ...ways))) continue;
            return { sides: [{ ...line, isAfter: false }, { ...line, isAfter: true }] };
        }
        if (!ways.length) continue;
        // The straightest way on from its end. If that's straight already, there's no corner.
        const [on] = lines.filter(other => other !== line)
            .flatMap(other => (other.i >= 0 ? waysFrom(other.stops, other.i) : waysFromPlace(other.stops, place))
                .map(way => ({ other, way, angle: cornerAngle(place, ways[0], way) })))
            .sort((a, b) => a.angle - b.angle);
        if (!on || !isCorner(on.angle)) continue;
        const isOnItself = on.other.id === line.id;
        if (isOnItself && isEnd(on.other)) return { sides: [sideOf(line)], isLoop: true };
        const meetsEnd = on.other.i >= 0 && isEnd(on.other);
        return { sides: [line, ...(meetsEnd ? [on.other] : [])].map(sideOf), way: on.way, isOnItself };
    }
    return null;
}
// Whether a line's ends look like they meet, but don't: the end should be where it starts.
function nearlyMeets(stops) {
    const coordinates = lineThrough(stops);
    const [start, end] = [coordinates[0], coordinates[coordinates.length - 1]];
    const [a, b] = [start, end].map(([lng, lat]) => map.latLngToContainerPoint([lat, lng]));
    return stops.length > 2 && a.distanceTo(b) <= shapes.CLOSE_PX
        && distance(start, end) <= MOST_OF_LOOP * distancesAlong(coordinates).pop();
}
// The same as cornerAt for the point of a line nearest a right-click, if it's near one.
async function cornerNear({ latlng, containerPoint }) {
    const place = [latlng.lng, latlng.lat];
    const reach = map.distance(latlng, map.containerPointToLatLng(containerPoint.add([CORNER_PX, 0])));
    const [nearest] = (await railways.linesNear(place, reach)).flatMap(line => stopsOf(line.id, line))
        .map(({ point }) => ({ point, away: distance(point, place) }))
        .filter(({ away }) => away <= reach).sort((a, b) => a.away - b.away);
    return nearest ? cornerAt(nearest.point) : null;
}
// The menu still has everything else if the lines there can't be loaded.
const noCorner = err => {
    console.error(err);
    return null;
};
// Has the curves there go smoothly into each other.
function joinSmoothly({ sides, way, isLoop, isOnItself }) {
    const [first, second] = sides;
    const [one, other = null] = sides.map(({ stops, i, isAfter }) => isAfter ? reversed(stops.slice(i)) : stops.slice(0, i + 1));
    const looped = isLoop ? loopedSmoothly(first.stops) : null;
    const joined = isLoop ? null : joinedSmoothly(one, other, second ? undefined : way);
    // Changing the end of a line that meets itself can have changed the way it goes past there.
    const isOff = Boolean(joined && isOnItself) &&
        !goesOn(joined[0].slice(0, -1), joined[0][joined[0].length - 1].point, waysFrom(joined[0], joined[0].length - 1)[0]);
    if ((!looped && !joined) || isOff) {
        message = isLoop && first.stops.length < 4 ? "A loop needs at least three curves to have no corners. Drag a faint point to add one, then try again."
            : "These can't meet smoothly with their points where they are. Try moving the points next to this one.";
        return render();
    }
    picking++;
    const changes = new Map(project.changes);
    const change = ({ id, was }, stops) => changes.set(id, { ...changeOf(id, was), ...shapeOf(stops) });
    if (isLoop) change(first, looped);
    else if (second && first.id === second.id) change(first, [...joined[0], ...reversed(joined[1]).slice(1)]);
    else sides.forEach((side, k) => change(side, side.isAfter ? reversed(joined[k]) : joined[k]));
    if (!sides.some(({ id }) => picked.has(id))) picked = new Map(sides.map(({ id, was }) => [id, was]));
    message = "";
    project.update(changes);
}

// The ends of several lines picked, such as a route section's tracks, except where two of them
// meet: as drawLine takes them.
function endsOfPicked() {
    const ends = new Map(); // the place, as text -> { point, ways }, or null if they meet there
    for (const [id, line] of ofType("line")) {
        if (isRemoved(id)) continue;
        const stops = stopsOf(id, line);
        for (const i of [0, stops.length - 1]) {
            const { point } = stops[i];
            ends.set(point.join(), ends.has(point.join()) ? null : { point, ways: waysFrom(stops, i) });
        }
    }
    return [...ends.values()].filter(Boolean);
}

// Reads a field the user has changed, and gives its value to what it's for.
function fieldChanged(input) {
    const { type, prop } = input.dataset;
    const text = input.value.trim();
    message = "";
    if (NUMBER_RANGES[prop]) {
        const [min, max] = NUMBER_RANGES[prop];
        const n = Number(text);
        if (input.validity.badInput || (text && !(Number.isInteger(n) && n >= min && n <= max))) {
            message = `${labelOf(prop)} must be a whole number from ${min} to ${max}.`;
            return render();
        }
        return setProperty(type, prop, text ? n : null);
    }
    if (prop === "crs" && text && !CRS_PATTERN.test(text.toUpperCase())) {
        message = "A station code is three letters.";
        return render();
    }
    setProperty(type, prop, (prop === "crs" ? text.toUpperCase() : text) || null);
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
    question = { text: `"${project.name}" has changes you haven't downloaded. ${text}`, answers: [{ label: yes, go }] };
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
// A line or station as it was, for picked: from the project if it's changed it, or the map's
// feature for it. Null if there's neither.
function asItWas(id, type, feature) {
    if (project.changes.has(id)) return before(project.changes.get(id));
    return feature ? { type, properties: feature.properties, coordinates: feature.geometry.coordinates } : null;
}
// The lines or stations with some ids, as they were: from the project if it's changed them, or
// the map.
async function originalsOf(ids, type) {
    const unchanged = ids.filter(id => !project.changes.has(id));
    const found = await (type === "line" ? railways.originalLines(unchanged) : railways.originalStations(unchanged));
    return new Map(ids.map(id => [id, asItWas(id, type, found.get(id))]).filter(([, one]) => one));
}

// Picks the station or lines under a click; with Shift or Ctrl, adds them to those picked, or
// takes them out if they all are already.
const isAdding = e => e.shiftKey || e.ctrlKey || e.metaKey;
async function pick(e) {
    const thisPick = ++picking;
    const found = await whatIsAt(e);
    if (thisPick === picking) await pickThese(found, isAdding(e.originalEvent));
}
// Picks all that's in a box dragged on the map, the same way.
async function pickBox(corners, e) {
    leaveField();
    const thisPick = ++picking;
    const found = await railways.allIn(corners.map(corner => map.containerPointToLatLng(corner)));
    if (thisPick !== picking) return;
    if (!open) {
        if (!hasAny(found)) return;
        ACTIONS.toggle();
    }
    if (!await pickThese(found, isAdding(e)) || map.getZoom() >= index.detail_min_zoom) return;
    message = "Only stations were picked. Zoom in further to pick lines too.";
    render();
}
const hasAny = ids => TYPES.some(type => ids[type].length);
// The ids of the station or lines at a place on the map, by type.
async function whatIsAt(e) {
    const station = railways.stationAt(e);
    return station === null ? { line: await railways.tracksAt(e), station: [] } : { line: [], station: [station] };
}
// Picks some lines and stations, given their ids by type. Resolves with whether they were: not if
// there are none, or something else has been picked meanwhile.
async function pickThese(ids, adding = false) {
    const thisPick = ++picking;
    message = "";
    if (!hasAny(ids)) {
        if (!adding) picked = new Map();
        if (map.getZoom() < index.detail_min_zoom) message = "Zoom in further to pick a line.";
        refresh();
        return false;
    }
    const ofEach = await Promise.all(TYPES.map(type => originalsOf(ids[type], type)));
    const found = new Map(ofEach.flatMap(ones => [...ones]));
    if (thisPick !== picking) return false;
    if (!adding) picked = found;
    else if ([...found.keys()].every(id => picked.has(id))) found.forEach((_, id) => picked.delete(id));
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

// The menu for a point of the line picked, which has just been chosen.
async function openPointMenu(at) {
    const [id] = picked.keys();
    const [{ point }] = shapes.waysOn();
    const thisPick = ++picking;
    const corner = await cornerAt(point, id).catch(noCorner);
    if (thisPick !== picking) return;
    openMenu(at, [
        ...(corner ? [{ ...SMOOTH_ITEM, go: () => joinSmoothly(corner) }] : []),
        { icon: "fa-trash", label: "Delete this point", go: ACTIONS.deleteKey },
        ...(shapes.halves() ? [{ icon: "fa-scissors", label: "Split into two lines here", go: ACTIONS.split }] : []),
        { icon: "fa-arrow-trend-up", label: "Continue the line from here", go: ACTIONS.carryOn },
        null,
        { icon: "fa-mountain", label: "Fit this line to the terrain", go: ACTIONS.fit },
    ]);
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
    const found = await whatIsAt(e);
    const corner = hasAny(found) && map.getZoom() >= index.detail_min_zoom ? await cornerNear(e).catch(noCorner) : null;
    if (thisPick !== picking) return;
    const opened = go => () => {
        if (!open) ACTIONS.toggle();
        stopTool();
        go();
    };
    // Picks what's there, then does something with it.
    const withIt = (icon, label, go = () => {}) =>
        ({ icon, label, go: opened(() => pickThese(found).then(done => done && go()).catch(failed)) });
    const one = found.station.length ? "station" : found.line.length > 1 ? "route section" : "track";
    openMenu(e.containerPoint, [
        ...(!hasAny(found) ? [] : [
            withIt("fa-pen", `Change this ${one}`),
            withIt("fa-arrow-trend-up", "Continue the line from here", found.station.length ? () => ACTIONS.carryOn()
                : () => carryOnFrom(shapes.placeAt(e.latlng).point, 1)),
            ...(corner ? [{ ...SMOOTH_ITEM, go: opened(() => joinSmoothly(corner)) }] : []),
            ...(found.line.length === 1 ? [withIt("fa-mountain", "Fit this track to the terrain", ACTIONS.fit)] : []),
            withIt("fa-trash", `Remove this ${one}`, ACTIONS.remove),
            null,
        ]),
        { icon: "fa-route", label: "Start a line here", go: opened(() => ACTIONS.drawLine(null, { start: shapes.placeAt(e.latlng, { event: e.originalEvent, stations: true }).point })) },
        { icon: "fa-plus", label: "Add a station here", go: opened(() => {
            const { point, line } = shapes.placeAt(e.latlng, { event: e.originalEvent });
            picking++;
            add("station", newStation(line, index.categories), { coordinates: point });
        }) },
    ]);
}

// Does what the answer clicked says.
function answer(i) {
    const { go } = question.answers[i];
    question = null;
    go();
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
    // Asks what to start with, even if there's nothing to lose.
    new() {
        const style = project.downloaded ? "primary" : "danger";
        const start = blank => () => {
            stopTool();
            picking++;
            picked = new Map();
            project.clear(blank);
        };
        question = {
            text: (project.downloaded ? "" : `"${project.name}" has changes you haven't downloaded. `) +
                "Start a new project with the existing railways, or from scratch, without any lines or stations?",
            answers: [
                { label: "Existing railways", go: start(false), style },
                { label: "From scratch", go: start(true), style },
            ],
        };
        render();
    },
    // Starts from scratch: takes out the map's own railways, and all that's been changed.
    removeAll() {
        question = {
            text: "Delete every railway and station, with any changes you've made, and start from scratch?",
            answers: [{
                label: "Delete everything",
                go() {
                    stopTool();
                    picking++;
                    picked = new Map();
                    project.update(new Map(), true);
                },
            }],
        };
        render();
    },
    bringBack: () => project.update(new Map(project.changes), false),
    answer0: () => answer(0),
    answer1: () => answer(1),
    no() {
        question = null;
        render();
    },
    drawLine(_, { start, starts = [] } = {}) {
        picking++;
        const preferred = new Set(picked.keys());
        picked = new Map();
        shapes.drawLine({
            start,
            starts,
            changed(clicks, next) {
                drawn = clicks;
                nextClick = next;
                render();
            },
            done(stops, way) {
                using = null;
                if (way) return addOnto(stops, way, preferred).catch(failed);
                add("line", { ...NEW_LINE }, shapeOf(stops));
            },
        });
        using = "line";
        refresh();
    },
    // Carries on the line picked, from the point chosen or an end, or the lines at the station picked.
    carryOn() {
        const [[id, one]] = [...picked].filter(([each]) => !isRemoved(each));
        if (one.type === "station") return carryOnFrom(nowOf(id, one).coordinates, AT_STATION_M);
        const starts = picked.size === 1 ? shapes.waysOn() : endsOfPicked();
        if (starts.length) ACTIONS.drawLine(null, { starts });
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
    // Splits the line picked at the point chosen: it's then the part up to there, and the rest is a
    // new line like it.
    split() {
        const halves = shapes.halves();
        if (!halves) return;
        const [[id, was]] = picked;
        const change = changeOf(id, was);
        const rest = newId();
        stopTool(); // for the handles to be put back on just its part
        project.update(new Map(project.changes)
            .set(id, { ...change, ...shapeOf(halves[0]) })
            .set(rest, { type: "line", id: rest, action: "add", properties: propertiesOfPart(change, index.categories), ...shapeOf(halves[1]) }));
    },
    original() {
        let changes = new Map(project.changes);
        const putBack = [...picked.keys()].filter(id => changes.has(id) && !isAdded(id)).map(id => changes.get(id));
        putBack.forEach(({ id }) => changes.delete(id));
        // Lines go back with a station that was moved.
        for (const { type, action, coordinates, original } of putBack) {
            if (type !== "station" || action === "remove" || !coordinates) continue;
            changes = withShapes(changes, movedWith(linesAt(changes, coordinates), coordinates, original.coordinates));
        }
        project.update(changes);
    },
    unpick() {
        stopTool();
        picked = new Map();
        refresh();
    },
    profile() {
        setProfileOn(!isProfileOn());
        render();
    },
    // Looks for an easier way for the line picked, or those that are one route, to be used or not.
    fit() {
        const lines = linesToFit();
        const stops = lines && asOneLine(lines);
        if (!stops) return;
        picked = new Map(lines.map(({ id, was }) => [id, was]));
        const now = lines.map(({ id, was }) => ({ id, ...nowOf(id, was) }));
        const main = mainOf(picked);
        const { properties } = now.find(({ id }) => id === main);
        startFitting({
            lines: now, coordinates: now.length === 1 ? now[0].coordinates : lineThrough(stops), properties, stops,
            mph: properties.mph, added: isAdded(main), own: now.every(({ id }) => isOwn(id)),
            changed() {
                render();
                profilePicked();
            },
        });
        refresh();
    },
    // Puts the line there, split into a line for each tunnel, bridge and so on, and what's between. As
    // with split, it's then the first of them, and the rest are new lines like it. They're all picked.
    useFit() {
        const parts = partsToUse();
        if (!parts) return;
        stopFitting();
        const id = mainOf(picked);
        const was = picked.get(id);
        const change = changeOf(id, was);
        const [{ struct, stops }, ...rest] = parts;
        const properties = isAdded(id) ? changedProperties(change.properties, { struct })
            : withProperty(change.original.properties, change.properties, "struct", struct);
        const changes = new Map(project.changes).set(id, { ...change, properties, ...shapeOf(stops) });
        // The others that were fitted with it are part of it now.
        for (const other of picked.keys()) if (other !== id) changes.delete(other);
        picked = new Map([[id, was]]);
        for (const part of rest) {
            const added = {
                type: "line", id: newId(), action: "add", ...shapeOf(part.stops),
                properties: changedProperties(propertiesOfPart(change, index.categories), { struct: part.struct }),
            };
            changes.set(added.id, added);
            picked.set(added.id, before(added));
        }
        project.update(changes);
    },
    cancelFit() {
        stopFitting();
        refresh();
    },
    async route() {
        const thisPick = ++picking;
        const ids = await railways.routeOf([...ofType("line")].map(([id, { coordinates }]) => ({ id, coordinates })));
        const lines = await originalsOf(ids, "line");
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
    div.addEventListener("pointerdown", e => { pressed = Boolean(e.target.closest("button, input[type=range]")); }, true);
    window.addEventListener("pointerup", released, true);
    window.addEventListener("pointercancel", released, true);
    div.addEventListener("click", e => {
        const target = e.target.closest("[data-action]");
        if (!target) return;
        message = "";
        if (question && !["answer0", "answer1", "no", "download"].includes(target.dataset.action)) question = null;
        Promise.resolve(ACTIONS[target.dataset.action](target)).catch(failed);
    });
    div.addEventListener("input", e => {
        if (e.target.matches("input[type=range][data-fit]")) showStray(Number(e.target.value)); // as it's dragged
    });
    div.addEventListener("change", e => {
        if (e.target.dataset.fit) chooseFit(e.target.dataset.fit, e.target.value);
        else if (e.target.dataset.prop) fieldChanged(e.target);
        else if ("projectName" in e.target.dataset) project.rename(e.target.value);
    });
    map.on("click", e => {
        // A click on a panel that redraws itself reaches the map too, from a button that's gone.
        if (open && e.originalEvent.target.isConnected && !justDismissed()) mapClicked(e);
    });
    map.on("contextmenu", e => openMenuAt(e).catch(failed));
    onBox(() => using === null || using === "move", (corners, e) => pickBox(corners, e).catch(failed));
    document.addEventListener("keydown", e => {
        if (!open || e.target.matches("input[type=text], input[type=number]")) return;
        const inList = e.target.matches("select, input[type=range]"); // which has its own use for some keys
        if (e.key === "Delete") {
            if (!inList && !e.repeat && !question) ACTIONS.deleteKey();
            return;
        }
        if (isFitting() && e.key === "Escape") return ACTIONS.cancelFit();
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
        if (project.changes.size || project.blank) projectChanged();
    }).catch(err => console.error(err)); // the railways' own panel says so
}
