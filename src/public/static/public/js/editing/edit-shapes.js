// Drawing on the map for edit-panel.js: new lines, where a new station goes, and moving a line's
// points or a station. One tool is used at a time. Places snap to lines nearby, unless Alt is
// held.

import { map, mapEl } from "../common/basemap.js";
import { snap } from "../railways/railways.js";

const DECIMALS = 6;            // ~10 cm
const SAME_PLACE_PX = 4;       // a double-click's second click, which isn't another point
const MAX_HANDLES = 300;       // points that can be dragged at once: any more would be slow
const MIDPOINT_MIN_PX = 36;    // stretches shorter than this on screen have no point to add
const STYLE = { color: "#00b7ff", weight: 4, interactive: false };

let tool = null; // { stop, click, and optionally undo, finish }, the one in use

export const isActive = () => Boolean(tool);
export const click = e => tool.click(e);
// Takes the last point back out of a line being drawn. Returns whether there's one being drawn.
export function undoPoint() {
    if (!tool || !tool.undo) return false;
    tool.undo();
    return true;
}
export const finish = () => { if (tool && tool.finish) tool.finish(); };
export function stop() {
    if (!tool) return;
    const { stop: end } = tool;
    tool = null;
    end();
}

const toPoint = ({ lng, lat }) => [lng, lat].map(v => Number(v.toFixed(DECIMALS)));
const toLatLng = ([lng, lat]) => L.latLng(lat, lng);

// A place on the map, on a line if there's one near: { point, line }.
export function placeAt(latlng, { event, except, snaps = true } = {}) {
    const found = snaps && !(event && event.altKey) ? snap(latlng, except) : null;
    return found ? { point: toPoint({ lng: found.point[0], lat: found.point[1] }), line: found.line } : { point: toPoint(latlng), line: null };
}

// A ring where a click or drag will snap to.
function snapRing() {
    const ring = L.circleMarker([0, 0], { radius: 8, color: "#222", weight: 2, fill: false, interactive: false });
    return {
        show: ({ point, line }) => line ? ring.setLatLng(toLatLng(point)).addTo(map) : ring.remove(),
        remove: () => ring.remove(),
    };
}

// Starts drawing a line. A click adds a point; double-clicking, Enter or finish() ends it.
// Calls changed(how many points) as they're added, and done(coordinates) at the end. start is its
// first point, if it has one already.
export function drawLine({ start, changed, done }) {
    stop();
    const points = start ? [start] : [];
    const line = L.polyline([], STYLE).addTo(map);
    const next = L.polyline([], { ...STYLE, weight: 2, dashArray: "4 6" }).addTo(map);
    const dots = L.layerGroup().addTo(map);
    const ring = snapRing();
    const draw = () => {
        line.setLatLngs(points.map(toLatLng));
        next.setLatLngs([]);
        dots.clearLayers();
        points.forEach(p => dots.addLayer(L.circleMarker(toLatLng(p), { ...STYLE, radius: 3, fillOpacity: 1 })));
        changed(points.length);
    };
    const move = e => {
        const place = placeAt(e.latlng, { event: e.originalEvent });
        ring.show(place);
        if (points.length) next.setLatLngs([points[points.length - 1], place.point].map(toLatLng));
    };
    const end = () => { if (points.length >= 2) { stop(); done(points); } };
    map.on("mousemove", move);
    map.on("dblclick", end);
    map.doubleClickZoom.disable();
    mapEl.classList.add("edit-drawing");
    tool = {
        click(e) {
            const { point } = placeAt(e.latlng, { event: e.originalEvent });
            const last = points[points.length - 1];
            if (last && map.latLngToContainerPoint(toLatLng(last)).distanceTo(map.latLngToContainerPoint(toLatLng(point))) < SAME_PLACE_PX) return;
            points.push(point);
            draw();
        },
        undo() {
            points.pop();
            draw();
        },
        finish: end,
        stop() {
            [line, next, dots, ring].forEach(l => l.remove());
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
    stop();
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

// Puts a handle on each point of a line in view: dragging one moves it, dragging one between
// two points adds a point there, and right-clicking one takes it out. Its ends snap to other
// lines. Calls changed(coordinates) after each, and crowded(whether there are too many points in
// view for handles).
export function moveLine(id, coordinates, { changed, crowded }) {
    stop();
    let points = coordinates;
    const handles = L.layerGroup().addTo(map);
    const preview = L.polyline([], STYLE).addTo(map);
    const ring = snapRing();
    let dragging = false;
    const update = now => {
        points = now;
        changed(points);
        draw();
    };
    // A handle that puts its place into the line: at(point) is the line with it there.
    function add(point, className, title, snaps, at) {
        const marker = handle(point, className, title);
        const place = e => placeAt(marker.getLatLng(), { event: e.originalEvent, except: id, snaps });
        let last = null;
        marker.on("dragstart", () => { dragging = true; });
        marker.on("drag", e => {
            last = place(e);
            ring.show(last);
            preview.setLatLngs(at(last.point).map(toLatLng));
        });
        marker.on("dragend", () => {
            dragging = false;
            ring.remove();
            preview.setLatLngs([]);
            if (last) update(at(last.point));
        });
        handles.addLayer(marker);
        return marker;
    }
    function draw() {
        if (dragging) return;
        handles.clearLayers();
        const view = map.getBounds().pad(0.1);
        const inView = points.map(p => view.contains(toLatLng(p)));
        const tooMany = inView.filter(Boolean).length > MAX_HANDLES;
        crowded(tooMany);
        if (tooMany) return;
        points.forEach((point, i) => {
            const isEnd = i === 0 || i === points.length - 1;
            if (inView[i]) {
                add(point, isEnd ? "edit-handle-end" : "", "Drag to move, right-click to take out", isEnd,
                    to => points.map((p, k) => k === i ? to : p))
                    .on("contextmenu", () => { if (points.length > 2) update(points.filter((_, k) => k !== i)); });
            }
            if (i === 0) return;
            const [a, b] = [points[i - 1], point].map(p => map.latLngToContainerPoint(toLatLng(p)));
            const middle = [(points[i - 1][0] + point[0]) / 2, (points[i - 1][1] + point[1]) / 2];
            if (a.distanceTo(b) < MIDPOINT_MIN_PX || !view.contains(toLatLng(middle))) return;
            add(middle, "edit-handle-new", "Drag to add a point", false, to => [...points.slice(0, i), to, ...points.slice(i)]);
        });
    }
    map.on("moveend", draw);
    tool = {
        click() {},
        stop() {
            [handles, preview, ring].forEach(l => l.remove());
            map.off("moveend", draw);
        },
    };
    draw();
}

// Puts a handle on a station, to drag it somewhere else. Calls changed(point) after.
export function moveStation(point, { changed }) {
    stop();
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
