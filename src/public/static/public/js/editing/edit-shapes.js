// Drawing on the map for edit-panel.js: new lines, where a new station goes, and moving a line's
// points or a station. One tool is used at a time. Places snap to lines nearby, and a line's points
// to stations, unless Alt is held.

import { map, mapEl } from "../common/basemap.js";
import { snap, snapToStation } from "../railways/railways.js";
import { isAt, round } from "./geometry.js";
import { movedWith } from "./project.js";
import {
    comingFrom, curveTo, isLoop, lineThrough, middleOf, moveInLoop, shapersOf, splitAt, straightOn, wayTo, waysFrom,
    withMiddle, withoutStop,
} from "./curves.js";

const SAME_PLACE_PX = 4;       // a double-click's second click, which isn't another point
const STRAIGHT_ON_PX = 10;     // how near straight on from a curve a straight is taken to be exactly that
export const CLOSE_PX = 12;    // how near one end of a line the other snaps to it, making a loop
const MAX_HANDLES = 300;       // points that can be dragged at once: any more would be slow
const MIDPOINT_MIN_PX = 36;    // stretches shorter than this on screen have no point to add
const STYLE = { color: "#00b7ff", weight: 4, smoothFactor: 0, interactive: false }; // curves as they are, not simplified
const GUIDE_STYLE = { ...STYLE, color: "#555", weight: 1, dashArray: "2 4" };

// The one in use: { stop, click, and optionally undo, finish, modeChanged, deletePoint, waysOn, halves }.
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
// Where the line being moved can be carried on from, as drawLine takes them: the point chosen, or
// else either end. Empty if none is.
export const waysOn = () => tool && tool.waysOn ? tool.waysOn() : [];
// The line being moved as two, split at the point chosen: each one's stops. Null if it can't be.
export const halves = () => hasChosenPoint() ? tool.halves() : null;
// Whether that's a point that's been chosen.
export const hasChosenPoint = () => Boolean(tool && tool.waysOn && chosen && !chosen.isBend);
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

// A place on the map, at a station or on a line if it snaps to those and there's one near:
// { point, line: the properties of the line it's on, or null, snapped }. Stations come first, as
// they're usually on a line, which would always be nearer.
export function placeAt(latlng, { event, except, lines = true, stations = false } = {}) {
    const free = event && event.altKey;
    const station = stations && !free ? snapToStation(latlng) : null;
    if (station) return { point: round(station), line: null, snapped: true };
    const found = lines && !free ? snap(latlng, except) : null;
    return found ? { point: round(found.point), line: found.line, snapped: true }
        : { point: toPoint(latlng), line: null, snapped: false };
}

// The same for one end of a line, which snaps to the other end before anything else.
function endPlaceAt(latlng, otherEnd, options) {
    const isFree = options.event && options.event.altKey;
    const isNear = !isFree && map.latLngToContainerPoint(toLatLng(otherEnd)).distanceTo(map.latLngToContainerPoint(latlng)) <= CLOSE_PX;
    return isNear ? { point: otherEnd, line: null, snapped: true } : placeAt(latlng, options);
}

// A ring where a click or drag will snap to.
function snapRing() {
    const ring = L.circleMarker([0, 0], { radius: 8, color: "#222", weight: 2, fill: false, interactive: false });
    return {
        show: ({ point, snapped }) => snapped ? ring.setLatLng(toLatLng(point)).addTo(map) : ring.remove(),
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
// Calls changed(how many clicks it has, what the next is: "start", or "startEnd" to choose from
// starts; "point"; "bend", or "nextBend" if it's straight on; or "through") after each, and done(its stops: see lineThrough) at the end. start is its first point, if it
// has one already. Or it carries on another line from one of starts, [{ point, ways: see
// waysFrom }, ...], the one clicked if there are several: straight on from it, as after a curve,
// whichever of its ways the mouse is nearest. done then gets the way it went too.
export function drawLine({ start, starts = [], changed, done }) {
    endTool();
    if (starts.length === 1) start = starts[0].point;
    const stops = start ? [{ point: start, bend: null }] : []; // see lineThrough
    let bend = null; // one still without the point after it
    let bendClick = null; // and where the click for it was
    const line = L.polyline([], STYLE).addTo(map);
    const next = L.polyline([], { ...STYLE, weight: 2, dashArray: "4 6" }).addTo(map);
    const guide = L.polyline([], GUIDE_STYLE).addTo(map);
    const dots = L.layerGroup().addTo(map);
    const ring = snapRing();
    const last = () => stops[stops.length - 1].point;
    // Where the line is coming from, for going straight on to a place, or null if it's just starting.
    const from = to => stops.length === 1 ? startWay(to) : comingFrom(stops);
    // The same at its first point, if it's carrying on another.
    const startWay = to => {
        const on = starts.find(({ point }) => isAt(point, stops[0].point));
        return on ? wayTo(on.point, on.ways, to) : null;
    };
    const nearestStart = latlng => starts.map(({ point }) => point).reduce((best, point) =>
        map.distance(latlng, toLatLng(point)) < map.distance(latlng, toLatLng(best)) ? point : best);
    const expects = () => !stops.length ? "start" : bend ? "through" : curved ? "bend" : "point";
    const expectsExactly = () => {
        const now = expects();
        if (now === "start" && starts.length) return "startEnd";
        return now === "bend" && from(last()) ? "nextBend" : now;
    };
    const clicks = () => stops.reduce((n, stop) => n + (stop.bend ? 2 : 1), bend ? 1 : 0);
    const dot = (point, style) => dots.addLayer(L.circleMarker(toLatLng(point), { ...STYLE, radius: 3, fillOpacity: 1, ...style }));
    const draw = () => {
        line.setLatLngs(lineThrough(stops).map(toLatLng));
        next.setLatLngs([]);
        guide.setLatLngs(bend ? [last(), bend].map(toLatLng) : []);
        dots.clearLayers();
        stops.forEach(({ point }) => dot(point));
        if (bend) dot(bend, { color: "#555", weight: 1, fillColor: "#fff" });
        changed(clicks(), expectsExactly());
    };
    // Where a click goes: see above. One for a bend isn't on the line, so it doesn't snap to
    // others, or to stations. A straight after a curve snaps to straight on from it.
    const placeFor = e => {
        const event = e.originalEvent;
        const now = expects();
        if (now === "start" && starts.length) return { point: nearestStart(e.latlng), line: null, snapped: true };
        const options = { event, lines: now !== "bend", stations: now !== "bend" };
        // Once it's been somewhere else, it can come back to where it started.
        const place = now !== "bend" && stops.length > 1 ? endPlaceAt(e.latlng, stops[0].point, options)
            : placeAt(e.latlng, options);
        const smooth = now === "bend" || (now === "point" && (stops[stops.length - 1].bend || stops.length === 1));
        const before = smooth ? from(toPoint(e.latlng)) : null;
        if (!before || place.snapped || (event && event.altKey)) return place;
        const [a, b, p] = [toLatLng(before), toLatLng(last()), e.latlng].map(at => {
            const { x, y } = map.latLngToContainerPoint(at);
            return [x, y];
        });
        const on = straightOn(a, b, p, now === "bend" ? Infinity : STRAIGHT_ON_PX);
        return on ? { point: toPoint(map.containerPointToLatLng(on)), line: null, snapped: false } : place;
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
        done(stops.map(({ point, bend: towards }) => ({ point, bend: towards })), startWay(stops[1].bend || stops[1].point));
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
                bendClick = placeAt(e.latlng, { event: e.originalEvent, stations: true }).point;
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
// moves it, dragging one between two points adds a point there, and clicking one and then
// deletePoint() takes it out. Right-clicking a bend does too, and a point chooses it and calls
// menu(where that is on the map, in pixels). Its points snap to stations, and its ends to other
// lines too. Smooth joins stay smooth, unless Alt is held. line is its stops: see lineThrough. Calls
// changed(stops) after each, crowded(whether there are too many in view for handles), and chose()
// when a point or bend is clicked.
export function moveLine(id, line, { changed, crowded, chose, menu }) {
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
        chose();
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
    function add(at, { i, isBend }, { className, title, lines = false }, movedTo) {
        const marker = handle(at, className, title);
        let last = null;
        marker.on("dragstart", () => {
            dragging = true;
            mapEl.classList.add("edit-dragging");
        });
        marker.on("drag", e => {
            const options = { event: e.originalEvent, except: [id], lines, stations: !isBend };
            const canClose = lines && stops.length > 2 && !isLoop(stops);
            const place = canClose ? endPlaceAt(marker.getLatLng(), stops[i === 0 ? stops.length - 1 : 0].point, options)
                : placeAt(marker.getLatLng(), options);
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
                (to, alone) => moveInLoop(withMiddle(stops, i), i, false, to, alone));
        }
        for (const shaper of inView) {
            const { i, isBend, at } = shaper;
            const isEnd = !isBend && (i === 0 || i === stops.length - 1);
            const marker = add(at, shaper, {
                className: `${isBend ? "edit-handle-bend" : isEnd ? "edit-handle-end" : ""} ${isChosen(shaper) ? "edit-handle-chosen" : ""}`,
                title: isBend ? "Drag to change the curve, right-click to make it straight" : "Drag to move, right-click to delete, split and more",
                lines: isEnd,
            }, (to, alone) => moveInLoop(stops, i, isBend, to, alone));
            marker.on("click", () => choose(i, isBend));
            marker.on("contextmenu", e => {
                if (isBend) return takeOut(i, isBend);
                choose(i, isBend);
                menu(e.containerPoint);
            });
            markers.push({ marker, i, isBend });
        }
    }
    map.on("moveend", draw);
    if (chosen && (chosen.id !== id || !shapersOf(stops).some(isChosen))) chosen = null;
    tool = {
        click() {},
        waysOn() {
            const at = chosen && !chosen.isBend ? [chosen.i] : [0, stops.length - 1];
            return at.map(i => ({ point: stops[i].point, ways: waysFrom(stops, i) }));
        },
        halves: () => splitAt(stops, chosen.i),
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

// Puts a handle on a station, to drag it somewhere else. The lines linesAt(point) gives, as
// [{ id, stops }, ...], go with it. Calls changed(point, those lines as they are then) after.
export function moveStation(point, { linesAt, changed }) {
    endTool();
    const marker = handle(point, "edit-handle-end", "Drag to move").addTo(map);
    const ring = snapRing();
    const previews = L.polyline([], STYLE).addTo(map);
    let attached = [];
    let last = null; // { place, lines }
    marker.on("dragstart", () => {
        attached = linesAt(point);
        last = null;
    });
    marker.on("drag", e => {
        const event = e.originalEvent;
        const place = placeAt(marker.getLatLng(), { event, except: attached.map(({ id }) => id) });
        const alone = Boolean(event && event.altKey);
        last = { place, lines: movedWith(attached, point, place.point, alone) };
        ring.show(place);
        previews.setLatLngs(last.lines.map(({ stops }) => lineThrough(stops).map(toLatLng)));
    });
    marker.on("dragend", () => {
        ring.remove();
        previews.setLatLngs([]);
        if (!last) return;
        point = last.place.point;
        marker.setLatLng(toLatLng(point));
        changed(point, last.lines);
    });
    tool = {
        click() {},
        stop() { [marker, ring, previews].forEach(l => l.remove()); },
    };
}
