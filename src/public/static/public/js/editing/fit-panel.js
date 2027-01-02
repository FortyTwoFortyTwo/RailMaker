// Fitting a line to the terrain: the part of the panel (see edit-panel.js) that looks for an
// easier way for the line picked (see terrain-route.js), and shows it on the map to compare
// before it's used.

import { map } from "../common/basemap.js";
import { colouringNow, fixedOn, onRecoloured, structureName } from "../railways/railways.js";
import { escapeHtml, fmt, fmtTenths } from "../common/util.js";
import { lineThrough } from "./curves.js";
import { hideLimits, showLimits } from "./fit-limits.js";
import { survey } from "./survey.js";
import { HIGHEST, LOWEST } from "./structures.js";
import { NoWayError, USUAL_MPH, fitToTerrain, radiusFor } from "./terrain-route.js";

const GRADES = [40, 70, 100, 200]; // 1 in
const [MIN_STRAY_M, MAX_STRAY_M, STRAY_STEP_M] = [100, 5000, 10];
const WORTH_IT = 0.98; // of what it took before
const OFF_M = 2; // how far off the ground it can be where it should be on it, and not matter
const SHOWN_FROM_M = 50; // shorter lengths of cutting and so on are left out
const PAUSE_MS = 30; // the most it works for before the page gets a turn
const choices = { grade: 100, stray: 1000 }; // kept from one line to the next

// The line being fitted: see startFitting. It also has its result, once there is one, or the problem
// with finding one, as text, and partsNow if the line can still be marked as it is. Null if none is.
let fitting = null;
const preview = L.layerGroup();
// The line whole, see-through as one (or its dark edges would show through its colour), under its dashes.
const GAP_OPACITY = 0.45;
for (const [name, zIndex, opacity] of [["fit-gaps", 401, GAP_OPACITY], ["fit-dashes", 402, 1]]) {
    Object.assign(map.createPane(name).style, { zIndex, opacity, pointerEvents: "none" });
}
const STYLE = { lineCap: "butt", smoothFactor: 0, interactive: false };
const LAYERS = [{ ...STYLE, pane: "fit-gaps" }, { ...STYLE, pane: "fit-dashes", dashArray: "8 5" }];
const PLAIN_COLOUR = "#d100b8"; // with the railways off
// Shows the way found on the map, if there is one, in the colours its parts will have there.
function showPreview() {
    preview.clearLayers();
    if (!found()) return;
    const colouring = colouringNow();
    for (const { properties, stops } of found().parts) {
        const way = lineThrough(stops).map(([lng, lat]) => [lat, lng]);
        const colour = colouring ? colouring.of(properties).colour : PLAIN_COLOUR;
        for (const style of LAYERS) {
            // With dark edges, as pale colours wouldn't show.
            if (colouring) preview.addLayer(L.polyline(way, { ...style, color: "#222", weight: 7 }));
            preview.addLayer(L.polyline(way, { ...style, color: colour, weight: 4 }));
        }
    }
    preview.addTo(map);
}
onRecoloured(showPreview);
export const isFitting = () => fitting !== null;
// Whether that's these lines, each { id, coordinates }, and they're still where they were.
export const isFittingLines = lines => isFitting() && lines.length === fitting.lines.length && lines.every(({ id, coordinates }) =>
    fitting.lines.some(line => line.id === id && line.coordinates === coordinates));
// The way found, once it has been, or null: what fitToTerrain gives, with its coordinates, and the
// properties that each of its parts will have.
export const found = () => fitting && fitting.result;
// The line's new parts, each { struct, length, stops }: of the way found, or of the line as it is if
// there's no easier one. Null if there's nothing to use.
export const partsToUse = () => fitting && (fitting.result ? fitting.result.parts : fitting.partsNow);

// Looks for a way for a line: { lines: those it's made of, end to end, each { id, coordinates },
// coordinates, stops, properties, mph (if it has a speed), added (whether it's one that's been added), own
// (whether where it is is the project's own, not the map's), changed (called when there's something new to
// show) }.
export function startFitting(line) {
    stopFitting();
    fitting = line;
    look();
}
export function stopFitting() {
    fitting = null;
    preview.remove();
    hideLimits();
}
// Shows another distance, without looking for a way yet.
export function showStray(m) {
    choices.stray = Math.min(Math.max(Math.round(m / STRAY_STEP_M) * STRAY_STEP_M, MIN_STRAY_M), MAX_STRAY_M);
    shade();
    for (const input of document.querySelectorAll("[data-fit=stray]")) input.value = choices.stray;
}
const shade = () => showLimits({ line: fitting.coordinates, reach: choices.stray, resize: showStray, resized: look });
// Looks again with another choice: "grade" or "stray".
export function choose(name, value) {
    if (name === "stray") showStray(Number(value) || choices.stray); // as it was, if it's left empty
    else choices[name] = Number(value);
    look();
}

// The gradient the track's kept to: metres up per metre along.
export const gradeChosen = () => 1 / choices.grade;

async function look() {
    const one = fitting = { ...fitting, result: null, problem: null, partsNow: null }; // another look replaces it
    preview.remove();
    shade();
    one.changed();
    let worked = performance.now();
    const pause = async () => {
        if (performance.now() - worked > PAUSE_MS) {
            await new Promise(resolve => setTimeout(resolve));
            worked = performance.now();
        }
        if (fitting !== one) throw new Error("No longer wanted");
    };
    try {
        const places = await fixedOn(one.lines.map(({ id }) => id), one.coordinates);
        const result = await fitToTerrain(one.stops, {
            ...places, radius: radiusFor(one.mph), grade: gradeChosen(), stray: choices.stray, survey, pause,
        });
        if (fitting !== one) return;
        const isReached = result.before.off > OFF_M && result.after.off < result.before.off - OFF_M;
        if (result.after.cost > result.before.cost * WORTH_IT && !isReached) {
            one.problem = "No easier way was found: the line's already about as good as it can be, staying this near.";
            if (one.own) one.partsNow = result.partsNow; // what the map's own lines are on is known
        } else {
            one.result = {
                ...result, coordinates: lineThrough(result.stops), fixed: places.fixed.length,
                parts: result.parts.map(part => ({ ...part, properties: { ...one.properties, struct: part.struct } })),
            };
            showPreview();
        }
    } catch (err) {
        if (fitting !== one) return;
        const isExpected = err instanceof NoWayError;
        if (!isExpected) console.error(err);
        one.problem = isExpected ? err.message : "Something went wrong, such as the height of the ground not loading. Try again in a moment.";
    }
    one.changed();
}

const kmText = m => m < SHOWN_FROM_M ? "none" : m < 1000 ? `${fmt.format(Math.round(m / 10) * 10)} m` : `${fmtTenths.format(m / 1000)} km`;
const select = (name, label, title, options) => `<div class="edit-field" title="${title}"><label for="fit-${name}">${label}</label>` +
    `<select class="form-select form-select-sm" id="fit-${name}" data-fit="${name}" data-key="fit-${name}">` +
    options.map(([value, text]) => `<option value="${value}"${value === choices[name] ? " selected" : ""}>${text}</option>`).join("") + `</select></div>`;

function strayHtml() {
    const range = `min="${MIN_STRAY_M}" max="${MAX_STRAY_M}" value="${choices.stray}" data-fit="stray"`;
    return `<div class="edit-field" title="How far the new route can be from where the line is now: the shaded area on the map">` +
        `<label for="fit-stray">Stay within (m)</label><input class="form-control form-control-sm" type="number" id="fit-stray" step="${STRAY_STEP_M}" ${range} data-key="fit-stray"></div>` +
        `<input class="form-range fit-range" type="range" step="50" ${range} data-key="fit-stray-range" aria-label="Stay within, in metres">`;
}

// What the line will be marked with, in the order of how much there is of each.
function partsHtml(parts) {
    const lengths = new Map();
    for (const { struct, length } of parts) if (struct) lengths.set(struct, (lengths.get(struct) || 0) + length);
    const texts = [...lengths].sort(([, a], [, b]) => b - a)
        .map(([struct, length]) => `${structureName(struct)} (${kmText(Math.max(length, SHOWN_FROM_M))})`);
    return `<div class="legend-note">${texts.length ? `It'll be marked with ${texts.join(", ")}.` : "It's all near the ground, so it'll have no bridges, tunnels or earthworks."}` +
        (parts.length > 1 ? ` That splits it into ${fmt.format(parts.length)} lines.` : "") + `</div>`;
}

function resultHtml({ before, after, tightest, fixed, parts }, radius) {
    const easier = Math.round((1 - after.cost / before.cost) * 100);
    const rows = [
        ["Length", "length"], [`Over ${-LOWEST.height} m deep (${structureName(LOWEST.struct)})`, "deep"],
        [`Over ${HIGHEST.height} m high (${structureName(HIGHEST.struct)})`, "high"], ["Over water", "water"],
    ].filter(([, key]) => key === "length" || Math.max(before[key], after[key]) >= SHOWN_FROM_M);
    return `<table class="fit-table"><thead><tr><th></th><th scope="col">Now</th><th scope="col">New</th></tr></thead><tbody>` +
        rows.map(([label, key]) => `<tr><th scope="row">${label}</th><td>${kmText(before[key])}</td><td>${kmText(after[key])}</td></tr>`).join("") +
        `</tbody></table><div><strong>${easier > 0 ? `Roughly ${easier}% easier to build` : "Harder to build, but gets nearer the ground where it has to"}</strong></div>` +
        partsHtml(parts) +
        (after.off > OFF_M ? `<div class="legend-note">A track this gentle can't reach the ground everywhere it should: it's up to ${fmt.format(Math.round(after.off))} m off at ${fixed ? "an end, station or junction" : "an end"}.</div>` : "") +
        (tightest < radius * 0.95 ? `<div class="legend-note">Its tightest curve is ${fmt.format(Math.round(tightest / 10) * 10)} m, to fit in.</div>` : "") +
        (fixed ? `<div class="legend-note">It still goes through ${fixed === 1 ? "the station or junction" : `all ${fixed} stations and junctions`} along it.</div>` : "");
}

// Its part of the panel. button is edit-panel.js's.
export function fitHtml(button) {
    const { mph, added, result, problem, partsNow } = fitting;
    const radius = radiusFor(mph);
    return select("grade", "Steepest track", "The steepest the track can be", GRADES.map(n => [n, `1 in ${n} (${fmtTenths.format(100 / n)}%)`])) +
        strayHtml() +
        `<div class="legend-note">The new route stays in the shaded area: drag its edge to change it. Curves of ${fmt.format(radius)} m or more, for ${mph || USUAL_MPH} mph${mph ? "" : ", as it has no line speed"}.</div>` +
        `<div role="status">${result ? resultHtml(result, radius) : `<div class="edit-message">${problem ? escapeHtml(problem) : "Looking for an easier way…"}</div>${partsNow ? partsHtml(partsNow) : ""}`}</div>` +
        (result ? `<div class="legend-note">It doesn't know about towns, roads or rivers, so check what's in the way.${added ? "" : " Only this track moves, not any beside it."}</div>` : "") +
        `<div class="edit-buttons">` + button("useFit", "fa-check", partsNow ? "Mark it as it is" : "Use this route", { disabled: !partsToUse(), style: "primary" }) +
        button("cancelFit", "fa-xmark", "Cancel") + `</div>`;
}
