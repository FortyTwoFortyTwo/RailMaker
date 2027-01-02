// The height profile: a chart, along the bottom of the map, of the ground along the lines picked,
// with its steep stretches marked, or the best height for a track along it that's never too steep.
// The track is the colour its lines are on the map. Pointing at it shows where that is on the map.

import { map, mapEl } from "../common/basemap.js";
import { ELEVATION_ATTRIBUTION } from "../common/terrain.js";
import { fmt, fmtTenths, loadSetting, saveSetting } from "../common/util.js";
import { colouringNow, fixedOn, onRecoloured, structureName } from "../railways/railways.js";
import { fromWest, longestWay, placesAlong, resampled, steepness, stretchesAlong } from "./profile.js";
import { ABOVE, BELOW } from "./structures.js";
import { survey } from "./survey.js";
import { smoothedTrack, trackAlong } from "./terrain-route.js";

const STORAGE_KEY = "railmaker.heightProfile";
// Gradients worth marking, steepest first: about the most a fast passenger line has, and the most
// that suits heavy freight.
const STEEP = [
    { from: 1 / 40, className: "profile-very-steep", label: "steeper than 1 in 40" },
    { from: 1 / 100, className: "profile-steep", label: "1 in 100 to 1 in 40" },
];
const HEIGHT = 130; // of the chart, in pixels, with its labels
const MARGIN = { top: 8, right: 14, bottom: 20, left: 46 };
const TRACK_SPACING_M = 50; // how often the track's gradient can change
const OFF_M = 2; // how far off the ground the track can be where it should be on it, and not matter
const MIN_RANGE_M = 20; // the least it goes up, so flat ground looks flat

const div = L.DomUtil.create("div", "map-panel profile-panel", mapEl);
div.hidden = true;
L.DomEvent.disableClickPropagation(div);
L.DomEvent.disableScrollPropagation(div);
div.addEventListener("contextmenu", e => e.stopPropagation());
const spot = L.circleMarker([0, 0], { radius: 7, color: "#222", weight: 2, fillColor: "#fff", fillOpacity: 1, interactive: false });

let on = loadSetting(STORAGE_KEY) !== "off";
let lines = [];      // the coordinates of those picked
let grade = null;    // the steepest a track along them can be, or null to show just the ground
let lineIds = [];    // and whose they are
let kinds = [];      // what each is along it: see stretchesAlong
let described = "";  // what they are
let loading = 0;     // counts loads, as only the latest is shown
// { way, lines, places, spacing, length, heights, steep: see steepness, title, and if it has a track, track and off:
// see trackAlong, and trackGrade: the steepest it can be }
let profile = null;
let scales = null;   // { x, y }, from metres to pixels, and width
let pointed = null;  // which of its places is pointed at

export const isOn = () => on;
export function setOn(now) {
    on = now;
    saveSetting(STORAGE_KEY, on ? "on" : "off");
    load();
}

// Shows the profile of some lines, given the coordinates of each, or hides it if there are none.
// what says what they are, if it's not just those picked. grade is the steepest a track can be, in
// metres up per metre along, to show that too, for the lines with some ids.
// along has what each line is from its start to its end, for its colour: see stretchesAlong.
export function showProfile(now, { what = "", grade: steepest = null, ids = [], along } = {}) {
    const isRecoloured = JSON.stringify(along) !== JSON.stringify(kinds);
    kinds = along;
    if (steepest === grade && now.length === lines.length && now.every((line, i) => line === lines[i])) {
        if (isRecoloured && profile && profile.lines === lines) draw();
        return;
    }
    lines = now;
    described = what;
    grade = steepest;
    lineIds = ids;
    load();
}

async function load() {
    const thisLoad = ++loading;
    const close = () => {
        point(null);
        profile = null;
    };
    const say = text => {
        close();
        div.innerHTML = `<div class="legend-title">Ground height</div><div class="legend-note" role="status">${text}</div>`;
    };
    div.hidden = !on || !lines.length;
    map.attributionControl[div.hidden ? "removeAttribution" : "addAttribution"](ELEVATION_ATTRIBUTION);
    if (div.hidden) return close();
    const way = longestWay(lines);
    if (!way) return say("Too many tracks are picked to show their height.");
    const line = fromWest(way);
    const along = way.length > 1 ? placesAlong(line) : null;
    if (!along) return say("This line is too short to show its height.");
    // What's there stays until the new one's ready, so it doesn't flicker as a line is changed.
    if (!profile) say("Loading…");
    try {
        const trackGrade = grade;
        const [ground, { fixed }] = await Promise.all([
            survey(along.places, along.spacing), trackGrade ? fixedOn(lineIds, line) : { fixed: [] },
        ]);
        if (thisLoad !== loading) return;
        point(null);
        profile = {
            ...along, way: line, lines, heights: ground.heights, steep: steepness(ground.heights, along.spacing),
            title: described || (lines.length > 1 ? "along the longest stretch picked" : ""),
            ...(trackGrade ? trackFor(ground, along.length, trackGrade, fixed) : null), trackGrade,
        };
        draw();
    } catch (err) {
        if (thisLoad !== loading) return;
        console.error(err);
        lines = []; // so picking it again tries again
        say("The height of the ground couldn't be loaded.");
    }
}

// The best track along the ground at the profile's places, without corners: see
// trackAlong and smoothedTrack. Null if it's too short.
function trackFor({ heights, isWater }, length, steepest, fixed) {
    const steps = Math.min(Math.floor(length / TRACK_SPACING_M), heights.length - 1);
    if (steps < 2) return null;
    const ground = {
        heights: resampled(heights, steps + 1),
        isWater: resampled(isWater.map(Number), steps + 1).map(share => share > 0.5),
    };
    const spacing = length / steps;
    const { track, off } = trackAlong(ground, spacing, steepest, fixed);
    return { track: resampled(smoothedTrack(track, spacing, fixed), heights.length), off };
}

// ------------------------------------------------------------------ drawing it
const distanceText = m => m < 1000 ? `${fmt.format(Math.round(m))} m` : `${fmtTenths.format(m / 1000)} km`;
const heightText = m => `${fmt.format(Math.round(m) || 0)} m`;
// As railways say it, and as a percentage.
const LEVEL = 1 / 1000;
const gradientText = gradient => Math.abs(gradient) < LEVEL ? "level"
    : `1 in ${fmt.format(Math.round(1 / Math.abs(gradient)))} (${fmtTenths.format(Math.abs(gradient) * 100)}%)`;
const goingText = gradient => Math.abs(gradient) < LEVEL ? "level"
    : `${gradient > 0 ? "rising" : "falling"} ${gradientText(gradient)} to the right`;
const classOf = gradient => STEEP.find(({ from }) => Math.abs(gradient) >= from) || null;

// Round numbers covering a range, about so many of them.
function ticks(from, to, about) {
    const rough = (to - from) / about;
    const ten = 10 ** Math.floor(Math.log10(rough));
    const step = ten * [1, 2, 5, 10].find(n => n * ten >= rough);
    const out = [];
    for (let k = Math.ceil(from / step); k * step <= to; k++) out.push(k * step);
    return out;
}

// The stretches of ground in each class of steepness: [{ className, from, to }, ...], by place.
function steepStretches({ gradients }) {
    const out = [];
    let last = null;
    gradients.forEach((gradient, i) => {
        const steep = classOf(gradient);
        if (!steep) last = null;
        else if (last && last.className === steep.className) last.to = i;
        else {
            last = { className: steep.className, from: last ? last.to : i, to: i };
            out.push(last);
        }
    });
    return out.filter(({ from, to }) => to > from);
}

// What's under the chart: { key, note }, for one with a track and one without.
const swatch = (className, text) => `<span><i class="profile-key ${className}"></i>${text}</span>`;
const eitherOf = structs => structs.map(structureName).join(" or ");
function trackNotes({ heights, track, off }, colours) {
    const deepest = Math.max(...heights.map((h, i) => h - track[i]));
    const highest = Math.max(...heights.map((h, i) => track[i] - h));
    return {
        key: (!colours ? swatch("profile-track", "track") : `<span>Track (${colours.label}):</span>` +
            [...new Map(colours.stretches.map(({ label, colour }) => [label, colour]))]
                .map(([label, colour]) => `<span><i class="profile-key profile-coloured" style="background:${colour}"></i>${label}</span>`).join("") +
            `<span class="profile-keys-break"></span>`) +
            swatch("profile-is-ground", "ground") +
            (deepest >= 1 ? swatch("profile-cut", `${eitherOf(BELOW)}, up to ${heightText(deepest)} deep`) : "") +
            (highest >= 1 ? swatch("profile-bank", `${eitherOf(ABOVE)}, up to ${heightText(highest)} high`) : ""),
        note: off < OFF_M ? "The track's best height, worked out from the ground. The ground can be steeper, where the track goes through or over it."
            : `The track is up to ${heightText(off)} off the ground at an end, station or junction: it can't get there without being steeper, or longer.`,
    };
}
function groundNotes({ steep, spacing }, stretches) {
    const lengthOf = className => stretches.filter(s => s.className === className).reduce((sum, { from, to }) => sum + (to - from) * spacing, 0);
    return {
        key: STEEP.filter(({ className }) => lengthOf(className)).reverse()
            .map(({ className, label }) => swatch(className, `${label}: ${distanceText(lengthOf(className))}`)).join(""),
        note: !steep ? "Too short to measure gradients."
            : `The ground's gradient, over ${distanceText(steep.over)}. The track's is usually gentler, with cuttings, embankments, bridges and tunnels.`,
    };
}

// What the track's coloured by, as on the map: { label, stretches: [{ from, to (metres along), colour,
// label }, ...] }, or null if the railways are off.
function trackColours({ way, lines: ofThese, length }) {
    const colouring = colouringNow();
    if (!colouring) return null;
    const stretches = [];
    for (const { to, properties } of stretchesAlong(way, ofThese, kinds)) {
        const { colour, label } = colouring.of(properties);
        const last = stretches[stretches.length - 1];
        if (last && last.label === label) last.to = Math.min(to, length);
        else stretches.push({ from: last ? last.to : 0, to: Math.min(to, length), colour, label });
    }
    return { label: colouring.label, stretches };
}

function draw() {
    if (!profile) return;
    const { heights, spacing, length, steep, title, track, trackGrade } = profile;
    const [low, high] = [Math.min(...heights), Math.max(...heights)];
    const [least, most] = track ? [Math.min(low, ...track), Math.max(high, ...track)] : [low, high];
    const spare = Math.max(MIN_RANGE_M - (most - least), (most - least) * 0.1) / 2;
    const [bottom, top] = [least - spare, most + spare];
    const style = getComputedStyle(div);
    const width = Math.max(div.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight), 200);
    const floor = HEIGHT - MARGIN.bottom;
    const x = m => MARGIN.left + m / length * (width - MARGIN.left - MARGIN.right);
    const y = h => floor - (h - bottom) / (top - bottom) * (floor - MARGIN.top);
    scales = { x, y, width };
    const path = (from, to, values = heights) => "M" + values.slice(from, to + 1)
        .map((h, k) => `${x((from + k) * spacing).toFixed(1)},${y(h).toFixed(1)}`).join("L");
    const inKm = length >= 2000;
    const unit = inKm ? 1000 : 1;
    const stretches = steep && !track ? steepStretches(steep) : [];
    const steepest = steep && steep.gradients.reduce((a, b) => Math.abs(b) > Math.abs(a) ? b : a);

    const facts = [distanceText(length), `${track ? "ground " : ""}${heightText(low)} to ${heightText(high)} above sea level`];
    if (track) facts.push(`track no steeper than ${gradientText(trackGrade)}`);
    else if (steep) facts.push(Math.abs(steepest) < LEVEL ? "level" : `steepest ${gradientText(steepest)}`);
    const last = heights.length - 1;
    // The ground above the track, or below it.
    const gap = (className, edge) => `<path class="${className}" d="${path(0, last, heights.map((h, i) => edge(h, track[i])))}L` +
        `${path(0, last, track).slice(1).split("L").reverse().join("L")}Z"/>`;
    const colours = track && trackColours(profile);
    // The track between two places so many metres along it.
    const trackBetween = (from, to) => {
        const heightAt = m => {
            const i = Math.min(Math.floor(m / spacing), last - 1);
            return track[i] + (track[i + 1] - track[i]) * (m / spacing - i);
        };
        const inside = track.map((_, i) => i * spacing).filter(m => m > from && m < to);
        return "M" + [from, ...inside, to].map(m => `${x(m).toFixed(1)},${y(heightAt(m)).toFixed(1)}`).join("L");
    };
    const { key, note } = track ? trackNotes(profile, colours) : groundNotes(profile, stretches);
    div.innerHTML = `<div class="legend-title">${track ? "Track and ground" : "Ground"} height ${title}</div>` +
        `<div class="legend-subtitle">${facts.join(" · ")}</div>` +
        `<svg width="${width}" height="${HEIGHT}" tabindex="0" role="img" aria-label="${track ? "Track and ground" : "Ground"} height along the line: ${facts.join(", ")}. Use the left and right arrow keys to read it.">` +
        ticks(bottom, top, 3).map(h => `<line class="profile-grid" x1="${MARGIN.left}" x2="${width - MARGIN.right}" y1="${y(h)}" y2="${y(h)}"/>` +
            `<text x="${MARGIN.left - 6}" y="${y(h)}" dy="0.35em" text-anchor="end">${heightText(h)}</text>`).join("") +
        ticks(0, length / unit, Math.min(width / 90, 8)).map(d => `<text x="${x(d * unit)}" y="${HEIGHT - 5}" text-anchor="middle">` +
            `${Number(d.toFixed(3))}${inKm ? " km" : " m"}</text>`).join("") +
        `<path class="profile-ground" d="${path(0, last)}L${x(length)},${floor}L${x(0)},${floor}Z"/>` +
        `<path class="profile-line" d="${path(0, last)}"/>` +
        (!track ? "" : gap("profile-cut", Math.max) + gap("profile-bank", Math.min) + `<path class="profile-track-line${colours ? " profile-track-outline" : ""}" d="${path(0, last, track)}"/>` +
            (colours ? colours.stretches : []).map(({ from, to, colour }) =>
                `<path class="profile-track-line profile-track-colour" style="stroke:${colour}" d="${trackBetween(from, to)}"/>`).join("")) +
        stretches.map(({ className, from, to }) => `<path class="profile-line ${className}" d="${path(from, to)}"/>`).join("") +
        `<g data-pointer visibility="hidden"><line class="profile-pointer" y1="${MARGIN.top}" y2="${floor}"/><circle r="4"/></g></svg>` +
        `<div class="profile-readout" role="status"></div>` +
        `<div class="profile-keys">${key}</div><div class="legend-note">${note}</div>`;
    point(pointed);
}

// Shows one of the places on the chart and the map, or none.
function point(i) {
    pointed = profile && i !== null ? Math.min(Math.max(i, 0), profile.heights.length - 1) : null;
    const pointer = div.querySelector("[data-pointer]");
    if (pointer) pointer.setAttribute("visibility", pointed === null ? "hidden" : "visible");
    const readout = div.querySelector(".profile-readout");
    if (pointed === null) {
        spot.remove();
        if (readout) readout.textContent = "Point at the chart to see where it is on the map.";
        return;
    }
    const { heights, places, spacing, steep, track } = profile;
    const [lng, lat] = places[pointed];
    spot.setLatLng([lat, lng]).addTo(map);
    const [px, py] = [scales.x(pointed * spacing), scales.y((track || heights)[pointed])];
    pointer.querySelector("line").setAttribute("x1", px);
    pointer.querySelector("line").setAttribute("x2", px);
    pointer.querySelector("circle").setAttribute("cx", px);
    pointer.querySelector("circle").setAttribute("cy", py);
    const at = `at ${distanceText(pointed * spacing)}`;
    if (!track) {
        readout.innerHTML = `<strong>${heightText(heights[pointed])}</strong> ${at}${steep ? `, ${goingText(steep.gradients[pointed])}` : ""}`;
        return;
    }
    const next = Math.min(pointed + 1, track.length - 1);
    const off = heights[pointed] - track[pointed];
    readout.innerHTML = `<strong>Track ${heightText(track[pointed])}</strong> ${at}, ${goingText((track[next] - track[next - 1]) / spacing)}, ` +
        (Math.abs(off) < 1 ? "on the ground" : `${heightText(Math.abs(off))} ${off > 0 ? "below" : "above"} the ground`);
}

div.addEventListener("pointermove", e => {
    const svg = e.target.closest("svg");
    if (!profile || !svg) return point(null);
    const along = (e.clientX - svg.getBoundingClientRect().left - MARGIN.left) / (scales.width - MARGIN.left - MARGIN.right);
    point(Math.round(along * (profile.heights.length - 1)));
});
div.addEventListener("pointerleave", () => point(null));
div.addEventListener("focusout", () => point(null));
div.addEventListener("keydown", e => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!step || !profile) return;
    e.preventDefault();
    e.stopPropagation();
    const many = Math.max(Math.round(profile.heights.length / 100), 1);
    point(pointed === null ? (step > 0 ? 0 : profile.heights.length - 1) : pointed + step * many);
});
map.on("resize", draw);
onRecoloured(draw);
