// Drawing on the map for edit-panel.js: new lines, where a new station goes, and moving a line's
// points or a station. One tool is used at a time. Places snap to lines nearby, unless Alt is
// held.

import { map, mapEl } from "../common/basemap.js";
import { snap } from "../railways/railways.js";
import { round } from "./geometry.js";
import { comingFrom, curveTo, lineThrough, middleOf, moveShaper, shapersOf, straightOn, withMiddle, withoutStop } from "./curves.js";

const SAME_PLACE_PX = 4;       // a double-click's second click, which isn't another point
const STRAIGHT_ON_PX = 10;     // how near straight on from a curve a straight is taken to be exactly that
const MAX_HANDLES = 300;       // points that can be dragged at once: any more would be slow
const MIDPOINT_MIN_PX = 36;    // stretches shorter than this on screen have no point to add
const STYLE = { color: "#00b7ff", weight: 4, smoothFactor: 0, interactive: false }; // curves as they are, not simplified
const GUIDE_STYLE = { ...STYLE, color: "#555", weight: 1, dashArray: "2 4" };

// The one in use: { stop, click, and optionally undo, finish, modeChanged, deletePoint }.
let tool = null;
// The point or bend of a line clicked last, for deletePoint: { id: the line's, i, isBend }. It's
// kept while the same line's handles are put back, after undoing say.
let chosen = null;

export const click = e => tool.click(e);
// Takes the last click back out of a line being drawn. Returns whether there's one being drawn.
export function undoPoint() {
    if (!tool || !tool.undo) return false;
    tool.undo();
    return true;
}
export const finish = () => { if (tool && tool.finish) tool.finish(); };
// Takes out the point chosen, or brings it into view if it isn't. Returns false if the line can't
// do without it, or null if none is chosen.
export const deletePoint = () => tool && tool.deletePoint ? tool.deletePoint() : null;
export function stop() {
    chosen = null;
    endTool();
}
function endTool() {
    if (!tool) return;
    const { stop: end } = tool;
    tool = null;
    end();
}

const toPoint = ({ lng, lat }) => round([lng, lat]);
const toLatLng = ([lng, lat]) => L.latLng(lat, lng);

// A place on the map, on a line if there's one near: { point, line }.
export function placeAt(latlng, { event, except, snaps = true } = {}) {
    const found = snaps && !(event && event.altKey) ? snap(latlng, except) : null;
    return found ? { point: round(found.point), line: found.line } : { point: toPoint(latlng), line: null };
}

// A ring where a click or drag will snap to.
function snapRing() {
    const ring = L.circleMarker([0, 0], { radius: 8, color: "#222", weight: 2, fill: false, interactive: false });
    return {
        show: ({ point, line }) => line ? ring.setLatLng(toLatLng(point)).addTo(map) : ring.remove(),
        remove: () => ring.remove(),
    };
}

// Whether lines are drawn in curves: kept from one line to the next.
let curved = true;
export const isCurved = () => curved;
export function setCurved(on) {
    curved = on;
    if (tool && tool.modeChanged) tool.modeChanged();
}

// Starts drawing a line. Straight, each click is a point it goes through. Curved, after the first
// they take turns: one for the bend, then one it goes through. The first bend is where it's
// clicked. Later ones are straight on from the line so far, so it has no corners, and how far
// away the click is says how curvy it is (with Alt, they're where they're clicked too).
// Double-clicking, Enter or finish() ends it; a bend with nothing after it is then its end.
// Calls changed(how many clicks it has, what the next is: "start", "point", "bend" or "through")
// after each, and done(its stops: see lineThrough) at the end. start is its first point, if it
// has one already.
export function drawLine({ start, changed, done }) {
    endTool();
    const stops = start ? [{ point: start, bend: null }] : []; // see lineThrough
    let bend = null; // one still without the point after it
    let bendClick = null; // and where the click for it was
    const line = L.polyline([], STYLE).addTo(map);
    const next = L.polyline([], { ...STYLE, weight: 2, dashArray: "4 6" }).addTo(map);
    const guide = L.polyline([], GUIDE_STYLE).addTo(map);
    const dots = L.layerGroup().addTo(map);
    const ring = snapRing();
    const last = () => stops[stops.length - 1].point;
    const expects = () => !stops.length ? "start" : bend ? "through" : curved ? "bend" : "point";
    const clicks = () => stops.reduce((n, stop) => n + (stop.bend ? 2 : 1), bend ? 1 : 0);
    const dot = (point, style) => dots.addLayer(L.circleMarker(toLatLng(point), { ...STYLE, radius: 3, fillOpacity: 1, ...style }));
    const draw = () => {
        line.setLatLngs(lineThrough(stops).map(toLatLng));
        next.setLatLngs([]);
        guide.setLatLngs(bend ? [last(), bend].map(toLatLng) : []);
        dots.clearLayers();
        stops.forEach(({ point }) => dot(point));
        if (bend) dot(bend, { color: "#555", weight: 1, fillColor: "#fff" });
        changed(clicks(), expects());
    };
    // Where a click goes: see above. One for a bend isn't on the line, so it doesn't snap to
    // others. A straight after a curve snaps to straight on from it.
    const placeFor = e => {
        const event = e.originalEvent;
        const now = expects();
        const place = placeAt(e.latlng, { event, snaps: now !== "bend" });
        const smooth = now === "bend" || (now === "point" && stops[stops.length - 1].bend);
        const from = comingFrom(stops);
        if (!smooth || !from || place.line || (event && event.altKey)) return place;
        const [a, b, p] = [toLatLng(from), toLatLng(last()), e.latlng].map(at => {
            const { x, y } = map.latLngToContainerPoint(at);
            return [x, y];
        });
        const on = straightOn(a, b, p, now === "bend" ? Infinity : STRAIGHT_ON_PX);
        return on ? { point: toPoint(map.containerPointToLatLng(on)), line: null } : place;
    };
    const move = e => {
        const place = placeFor(e);
        ring.show(place);
        if (!stops.length) return;
        if (bend) next.setLatLngs([last(), ...curveTo(last(), bend, place.point)].map(toLatLng));
        else (expects() === "bend" ? guide : next).setLatLngs([last(), place.point].map(toLatLng));
    };
    // Makes a bend with nothing after it a point of the line.
    const settle = () => {
        if (bend) stops.push({ point: bendClick, bend: null });
        bend = null;
    };
    const end = () => {
        if (clicks() < 2) return;
        settle();
        stop();
        done(stops.map(({ point, bend: towards }) => ({ point, bend: towards })));
    };
    map.on("mousemove", move);
    map.on("dblclick", end);
    map.doubleClickZoom.disable();
    mapEl.classList.add("edit-drawing");
    tool = {
        click(e) {
            const { point } = placeFor(e);
            const before = bend ? bendClick : (stops.length ? last() : null);
            if (before && map.latLngToContainerPoint(toLatLng(before)).distanceTo(e.containerPoint) < SAME_PLACE_PX) return;
            if (expects() === "bend") {
                bend = point;
                bendClick = placeAt(e.latlng, { event: e.originalEvent }).point;
            } else {
                stops.push({ point, bend, bendClick });
                bend = null;
            }
            draw();
        },
        // Takes back one click: after a curve's end, its bend is still there.
        undo() {
            if (bend) bend = null;
            else if (stops.length) ({ bend, bendClick } = stops.pop());
            draw();
        },
        modeChanged() {
            if (!curved) settle();
            draw();
        },
        finish: end,
        stop() {
            [line, next, guide, dots, ring].forEach(l => l.remove());
            map.off("mousemove", move);
            map.off("dblclick", end);
            // Not before the double-click that ended it is over.
            setTimeout(() => map.doubleClickZoom.enable());
            mapEl.classList.remove("edit-drawing");
        },
    };
    draw();
}

// Waits for a click for where a new station goes, then calls done(point, line: the properties
// of the line it's on, or null).
export function placeStation({ done }) {
    endTool();
    const ring = snapRing();
    const move = e => ring.show(placeAt(e.latlng, { event: e.originalEvent }));
    map.on("mousemove", move);
    mapEl.classList.add("edit-drawing");
    tool = {
        click(e) {
            const { point, line } = placeAt(e.latlng, { event: e.originalEvent });
            stop();
            done(point, line);
        },
        stop() {
            ring.remove();
            map.off("mousemove", move);
            mapEl.classList.remove("edit-drawing");
        },
    };
}

const handle = (point, className, title) => L.marker(toLatLng(point), {
    draggable: true, keyboard: false, title, icon: L.divIcon({ className: `edit-handle ${className}`, iconSize: [14, 14] }),
});

// Puts a handle on each point of a line in view, and on each of its curves' bends: dragging one
// moves it, dragging one between two points adds a point there, and right-clicking one, or
// clicking it and then deletePoint(), takes it out. Its ends snap to other lines. Smooth joins
// stay smooth, unless Alt is held. line is its stops: see lineThrough. Calls changed(stops) after
// each, and crowded(whether there are too many in view for handles).
export function moveLine(id, line, { changed, crowded }) {
    endTool();
    let stops = line;
    const handles = L.layerGroup().addTo(map);
    const preview = L.polyline([], STYLE).addTo(map);
    const guides = L.polyline([], GUIDE_STYLE).addTo(map);
    const ring = snapRing();
    let markers = []; // { marker, i, isBend }, of stops
    let dragging = false;
    const update = now => {
        stops = now;
        changed(stops);
        draw();
    };
    const isChosen = ({ i, isBend }) => chosen !== null && chosen.i === i && chosen.isBend === isBend;
    const choose = (i, isBend) => {
        chosen = { id, i, isBend };
        markers.forEach(one => one.marker.getElement().classList.toggle("edit-handle-chosen", isChosen(one)));
    };
    // Takes out a point, or makes the stretch a bend is for straight, and then has next chosen.
    // Returns whether it could.
    const takeOut = (i, isBend, next = null) => {
        if (!isBend && stops.length <= 2) return false;
        chosen = next;
        update(isBend ? stops.map((s, k) => k === i ? { ...s, bend: null } : s) : withoutStop(stops, i));
        return true;
    };
    // Lines from each bend to the two points it's between.
    const guide = now => guides.setLatLngs(now.flatMap(({ point, bend }, i) =>
        i && bend ? [[now[i - 1].point, bend, point].map(toLatLng)] : []));
    // A handle for one of the line's shapers (see shapersOf), { i, isBend }, or one it'll have
    // once it's dragged. movedTo(point, alone) is the line's stops with it there.
    function add(at, { i, isBend }, { className, title, snaps = false }, movedTo) {
        const marker = handle(at, className, title);
        let last = null;
        marker.on("dragstart", () => {
            dragging = true;
            mapEl.classList.add("edit-dragging");
        });
        marker.on("drag", e => {
            const place = placeAt(marker.getLatLng(), { event: e.originalEvent, except: id, snaps });
            last = movedTo(place.point, Boolean(e.originalEvent && e.originalEvent.altKey));
            ring.show(place);
            preview.setLatLngs(lineThrough(last).map(toLatLng));
            guide(last);
            if (last.length !== stops.length) return;
            for (const other of markers) {
                if (other.marker !== marker) other.marker.setLatLng(toLatLng(last[other.i][other.isBend ? "bend" : "point"]));
            }
        });
        marker.on("dragend", () => {
            dragging = false;
            mapEl.classList.remove("edit-dragging");
            ring.remove();
            preview.setLatLngs([]);
            if (!last) return;
            chosen = { id, i, isBend };
            update(last);
        });
        handles.addLayer(marker);
        return marker;
    }
    function draw() {
        if (dragging) return;
        handles.clearLayers();
        markers = [];
        const view = map.getBounds().pad(0.1);
        const inView = shapersOf(stops).filter(({ at }) => view.contains(toLatLng(at)));
        const tooMany = inView.length > MAX_HANDLES;
        crowded(tooMany);
        guide(tooMany ? [] : stops);
        if (tooMany) return;
        for (let i = 1; i < stops.length; i++) {
            const [a, b] = [stops[i - 1], stops[i]].map(({ point }) => map.latLngToContainerPoint(toLatLng(point)));
            const middle = middleOf(stops, i);
            if (a.distanceTo(b) < MIDPOINT_MIN_PX || !view.contains(toLatLng(middle))) continue;
            add(middle, { i, isBend: false }, { className: "edit-handle-new", title: "Drag to add a point" },
                (to, alone) => moveShaper(withMiddle(stops, i), i, false, to, alone));
        }
        for (const shaper of inView) {
            const { i, isBend, at } = shaper;
            const isEnd = !isBend && (i === 0 || i === stops.length - 1);
            const marker = add(at, shaper, {
                className: `${isBend ? "edit-handle-bend" : isEnd ? "edit-handle-end" : ""} ${isChosen(shaper) ? "edit-handle-chosen" : ""}`,
                title: isBend ? "Drag to change the curve, right-click to make it straight" : "Drag to move, right-click to take out",
                snaps: isEnd,
            }, (to, alone) => moveShaper(stops, i, isBend, to, alone));
            marker.on("click", () => choose(i, isBend));
            marker.on("contextmenu", () => takeOut(i, isBend));
            markers.push({ marker, i, isBend });
        }
    }
    map.on("moveend", draw);
    if (chosen && (chosen.id !== id || !shapersOf(stops).some(isChosen))) chosen = null;
    tool = {
        click() {},
        // The next point is then chosen, so the key that does this can be pressed again without
        // taking out the whole line.
        deletePoint() {
            if (!chosen) return null;
            if (dragging) return true;
            const { i, isBend } = chosen;
            const at = toLatLng(stops[i][isBend ? "bend" : "point"]);
            if (!markers.length || !map.getBounds().contains(at)) {
                map.panTo(at);
                return true;
            }
            return takeOut(i, isBend, { id, i: isBend ? i : Math.min(i, stops.length - 2), isBend: false });
        },
        stop() {
            [handles, preview, guides, ring].forEach(l => l.remove());
            mapEl.classList.remove("edit-dragging");
            map.off("moveend", draw);
        },
    };
    draw();
}

// Puts a handle on a station, to drag it somewhere else. Calls changed(point) after.
export function moveStation(point, { changed }) {
    endTool();
    const marker = handle(point, "edit-handle-end", "Drag to move").addTo(map);
    const ring = snapRing();
    let last = null;
    marker.on("drag", e => {
        last = placeAt(marker.getLatLng(), { event: e.originalEvent });
        ring.show(last);
    });
    marker.on("dragend", () => {
        ring.remove();
        if (!last) return;
        marker.setLatLng(toLatLng(last.point));
        changed(last.point);
    });
    tool = {
        click() {},
        stop() { [marker, ring].forEach(l => l.remove()); },
    };
}
