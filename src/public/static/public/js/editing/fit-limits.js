// How far a line can go to fit the terrain, shaded on the map, with an edge to drag to change it.

import { map, mapEl } from "../common/basemap.js";
import { metres, nearestOnLine } from "./geometry.js";

const EQUATOR_M = 40075017;
const GRAB_PX = 7; // how near the edge the mouse has to be to drag it
const CURSORS = ["ew-resize", "nesw-resize", "ns-resize", "nwse-resize"]; // by eighths of a turn, from east

// What's shown: { line (its coordinates), reach (in metres), resize, resized: see showLimits }, or null.
let shown = null;
let dragging = false;

// The shading is the line, drawn as wide as it can go. All of it, as its edges can be in view when
// it isn't.
const STYLE = { color: "#d100b8", smoothFactor: 0, noClip: true, interactive: false };
const shading = L.polyline([], { ...STYLE, opacity: 0.13 });
// The edge is the same a little wider, with a mask taking out the middle.
const EDGE_WIDTH = 1.5;
const edge = L.polyline([], { ...STYLE, opacity: 0.8 });
const mask = document.createElementNS("http://www.w3.org/2000/svg", "mask");
const EVERYWHERE = `x="-50000" y="-50000" width="100000" height="100000"`;
mask.id = "fit-limits-edge";
mask.setAttribute("maskUnits", "userSpaceOnUse");
for (const [, name, value] of EVERYWHERE.matchAll(/(\w+)="(.*?)"/g)) mask.setAttribute(name, value);
mask.innerHTML = `<rect ${EVERYWHERE} fill="#fff"/><path fill="none" stroke="#000" stroke-linecap="round" stroke-linejoin="round"/>`;

function draw() {
    if (!shown) return;
    const { line, reach } = shown;
    const [, lat] = line[Math.floor(line.length / 2)];
    const width = 2 * reach * map.options.crs.scale(map.getZoom()) / (EQUATOR_M * Math.cos(lat * Math.PI / 180));
    const latLngs = line.map(([lng, at]) => [at, lng]);
    edge.setStyle({ weight: width + 2 * EDGE_WIDTH }).setLatLngs(latLngs).addTo(map).bringToBack();
    shading.setStyle({ weight: width }).setLatLngs(latLngs).addTo(map).bringToBack();
    const path = edge.getElement();
    path.parentNode.append(mask);
    path.setAttribute("mask", `url(#${mask.id})`);
    mask.lastChild.setAttribute("d", path.getAttribute("d"));
    mask.lastChild.setAttribute("stroke-width", width);
}
map.on("zoomend viewreset", draw);

// Shades within reach metres of a line, given its coordinates. Calls resize(metres) as its edge is
// dragged, for it to be shown with that, and resized() once it has been.
export function showLimits(limits) {
    shown = limits;
    draw();
}
export function hideLimits() {
    shown = null;
    shading.remove();
    edge.remove();
    mapEl.classList.remove("fit-resizing");
}

// How far a place on screen is from the line: { distance (in metres), fromEdge (in pixels), cursor }.
function measure(e) {
    const { lng, lat } = map.mouseEventToLatLng(e);
    const { point, distance } = nearestOnLine([lng, lat], shown.line);
    const pixels = map.latLngToContainerPoint([point[1], point[0]]).distanceTo(map.mouseEventToContainerPoint(e));
    const [east, north] = metres(point, [lng, lat]);
    const eighths = Math.round(Math.atan2(north, east) / (Math.PI / 4));
    return {
        distance,
        fromEdge: Math.abs(pixels - shown.reach * pixels / (distance || 1)),
        cursor: CURSORS[(eighths + 8) % 4],
    };
}
const isOnMap = e => !e.target.closest(".map-panel, .leaflet-control, .edit-handle");
const isAtEdge = e => shown !== null && isOnMap(e) && measure(e).fromEdge <= GRAB_PX;
function showCursor(e) {
    const on = shown !== null && (dragging || isAtEdge(e));
    mapEl.classList.toggle("fit-resizing", on);
    if (on) mapEl.style.setProperty("--fit-cursor", measure(e).cursor);
}

mapEl.addEventListener("pointermove", e => {
    if (shown && !dragging) showCursor(e);
});
// Before the map gets it, and is dragged itself.
mapEl.addEventListener("pointerdown", e => {
    if (e.button !== 0 || !e.isPrimary || !isAtEdge(e)) return;
    dragging = true;
    map.dragging.disable();
    const { line, reach } = shown;
    const move = now => {
        if (now.pointerId !== e.pointerId || !shown) return;
        shown.resize(measure(now).distance);
        showCursor(now);
    };
    const end = now => {
        if (now.pointerId !== e.pointerId) return;
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", end, true);
        window.removeEventListener("pointercancel", end, true);
        // The click it ends in isn't for picking what's there.
        const swallow = click => click.stopPropagation();
        window.addEventListener("click", swallow, true);
        setTimeout(() => {
            window.removeEventListener("click", swallow, true);
            map.dragging.enable();
            dragging = false;
        });
        if (shown && shown.line === line && shown.reach !== reach) shown.resized();
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", end, true);
    window.addEventListener("pointercancel", end, true);
}, true);
