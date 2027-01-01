// The height profile: a chart, along the bottom of the map, of the ground along the lines picked,
// with its steep stretches marked. Pointing at it shows where that is on the map.

import { map, mapEl } from "../common/basemap.js";
import { ELEVATION_ATTRIBUTION, heightsAt } from "../common/terrain.js";
import { fmt, fmtTenths, loadSetting, saveSetting } from "../common/util.js";
import { fromWest, longestWay, placesAlong, steepness } from "./profile.js";

const STORAGE_KEY = "railmaker.heightProfile";
// Gradients worth marking, steepest first: about the most a fast passenger line has, and the most
// that suits heavy freight.
const STEEP = [
    { from: 1 / 40, className: "profile-very-steep", label: "steeper than 1 in 40" },
    { from: 1 / 100, className: "profile-steep", label: "1 in 100 to 1 in 40" },
];
const HEIGHT = 130; // of the chart, in pixels, with its labels
const MARGIN = { top: 8, right: 14, bottom: 20, left: 46 };
const MIN_RANGE_M = 20; // the least it goes up, so flat ground looks flat

const div = L.DomUtil.create("div", "map-panel profile-panel", mapEl);
div.hidden = true;
L.DomEvent.disableClickPropagation(div);
L.DomEvent.disableScrollPropagation(div);
div.addEventListener("contextmenu", e => e.stopPropagation());
const spot = L.circleMarker([0, 0], { radius: 7, color: "#222", weight: 2, fillColor: "#fff", fillOpacity: 1, interactive: false });

let on = loadSetting(STORAGE_KEY) !== "off";
let lines = [];      // the coordinates of those picked
let loading = 0;     // counts loads, as only the latest is shown
let profile = null;  // { places, spacing, length, heights, steep: see steepness, ofSeveral }
let scales = null;   // { x, y }, from metres to pixels, and width
let pointed = null;  // which of its places is pointed at

export const isOn = () => on;
export function setOn(now) {
    on = now;
    saveSetting(STORAGE_KEY, on ? "on" : "off");
    load();
}

// Shows the profile of some lines, given the coordinates of each, or hides it if there are none.
export function showProfile(now) {
    if (now.length === lines.length && now.every((line, i) => line === lines[i])) return;
    lines = now;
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
    const along = way.length > 1 ? placesAlong(fromWest(way)) : null;
    if (!along) return say("This line is too short to show its height.");
    // What's there stays until the new one's ready, so it doesn't flicker as a line is changed.
    if (!profile) say("Loading…");
    try {
        const heights = await heightsAt(along.places, along.spacing);
        if (thisLoad !== loading) return;
        point(null);
        profile = { ...along, heights, steep: steepness(heights, along.spacing), ofSeveral: lines.length > 1 };
        draw();
    } catch (err) {
        if (thisLoad !== loading) return;
        console.error(err);
        lines = []; // so picking it again tries again
        say("The height of the ground couldn't be loaded.");
    }
}

// ------------------------------------------------------------------ drawing it
const distanceText = m => m < 1000 ? `${fmt.format(Math.round(m))} m` : `${fmtTenths.format(m / 1000)} km`;
const heightText = m => `${fmt.format(Math.round(m) || 0)} m`;
// As railways say it, and as a percentage.
const gradientText = gradient => Math.abs(gradient) < 1 / 1000 ? "level"
    : `1 in ${fmt.format(Math.round(1 / Math.abs(gradient)))} (${fmtTenths.format(Math.abs(gradient) * 100)}%)`;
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

function draw() {
    if (!profile) return;
    const { heights, spacing, length, steep, ofSeveral } = profile;
    const [low, high] = [Math.min(...heights), Math.max(...heights)];
    const spare = Math.max(MIN_RANGE_M - (high - low), (high - low) * 0.1) / 2;
    const [bottom, top] = [low - spare, high + spare];
    const style = getComputedStyle(div);
    const width = Math.max(div.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight), 200);
    const floor = HEIGHT - MARGIN.bottom;
    const x = m => MARGIN.left + m / length * (width - MARGIN.left - MARGIN.right);
    const y = h => floor - (h - bottom) / (top - bottom) * (floor - MARGIN.top);
    scales = { x, y, width };
    const path = (from, to) => "M" + heights.slice(from, to + 1)
        .map((h, k) => `${x((from + k) * spacing).toFixed(1)},${y(h).toFixed(1)}`).join("L");
    const inKm = length >= 2000;
    const unit = inKm ? 1000 : 1;
    const stretches = steep ? steepStretches(steep) : [];
    const steepest = steep && steep.gradients.reduce((a, b) => Math.abs(b) > Math.abs(a) ? b : a);

    const facts = [distanceText(length), `${heightText(low)} to ${heightText(high)} above sea level`];
    if (steep) facts.push(Math.abs(steepest) < 1 / 1000 ? "level" : `steepest ${gradientText(steepest)}`);
    const key = STEEP.slice().reverse().map(({ className, label }) => {
        const m = stretches.filter(s => s.className === className).reduce((sum, { from, to }) => sum + (to - from) * spacing, 0);
        return m ? `<span><i class="profile-key ${className}"></i>${label}: ${distanceText(m)}</span>` : "";
    }).join("");
    const note = !steep ? "Too short to measure gradients." :
        `The ground's gradient, over ${distanceText(steep.over)}. The track's is usually gentler, with cuttings, embankments, bridges and tunnels.`;
    div.innerHTML = `<div class="legend-title">Ground height${ofSeveral ? " along the longest stretch picked" : ""}</div>` +
        `<div class="legend-subtitle">${facts.join(" · ")}</div>` +
        `<svg width="${width}" height="${HEIGHT}" tabindex="0" role="img" aria-label="Ground height along the line: ${facts.join(", ")}. Use the left and right arrow keys to read it.">` +
        ticks(bottom, top, 3).map(h => `<line class="profile-grid" x1="${MARGIN.left}" x2="${width - MARGIN.right}" y1="${y(h)}" y2="${y(h)}"/>` +
            `<text x="${MARGIN.left - 6}" y="${y(h)}" dy="0.35em" text-anchor="end">${heightText(h)}</text>`).join("") +
        ticks(0, length / unit, Math.min(width / 90, 8)).map(d => `<text x="${x(d * unit)}" y="${HEIGHT - 5}" text-anchor="middle">` +
            `${Number(d.toFixed(3))}${inKm ? " km" : " m"}</text>`).join("") +
        `<path class="profile-ground" d="${path(0, heights.length - 1)}L${x(length)},${floor}L${x(0)},${floor}Z"/>` +
        `<path class="profile-line" d="${path(0, heights.length - 1)}"/>` +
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
    const { heights, places, spacing, steep } = profile;
    const [lng, lat] = places[pointed];
    spot.setLatLng([lat, lng]).addTo(map);
    const [px, py] = [scales.x(pointed * spacing), scales.y(heights[pointed])];
    pointer.querySelector("line").setAttribute("x1", px);
    pointer.querySelector("line").setAttribute("x2", px);
    pointer.querySelector("circle").setAttribute("cx", px);
    pointer.querySelector("circle").setAttribute("cy", py);
    const gradient = steep && steep.gradients[pointed];
    const way = !steep ? "" : Math.abs(gradient) < 1 / 1000 ? ", level"
        : `, ${gradient > 0 ? "rising" : "falling"} ${gradientText(gradient)} to the right`;
    readout.innerHTML = `<strong>${heightText(heights[pointed])}</strong> at ${distanceText(pointed * spacing)}${way}`;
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
