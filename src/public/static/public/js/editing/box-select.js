// Dragging a box on the map with the right mouse button. A right-click that isn't dragged does
// what it otherwise would.

import { map, mapEl } from "../common/basemap.js";

const DRAG_PX = 5; // moving less than this is still a click

const box = L.DomUtil.create("div", "edit-box", mapEl);
box.hidden = true;
let start = null;        // while the button is down: { point, target }
let held = null;         // the click's contextmenu event, where that comes before the button is let go
let afterDrag = false;   // whether one still to come is from a drag

function end() {
    start = null;
    held = null;
    box.hidden = true;
}

// Calls done([corner, opposite corner], as Leaflet points on the map, the mouse event) after each
// box. canStart() says whether one can be drawn now.
export function onBox(canStart, done) {
    mapEl.addEventListener("mousedown", e => {
        afterDrag = false;
        end();
        if (e.button !== 2 || e.target.closest(".edit-handle") || !canStart()) return;
        start = { point: map.mouseEventToContainerPoint(e), target: e.target };
    });
    document.addEventListener("mousemove", e => {
        if (!start) return;
        if (!(e.buttons & 2)) return end(); // let go outside the window
        const to = map.mouseEventToContainerPoint(e);
        if (box.hidden && to.distanceTo(start.point) < DRAG_PX) return;
        const { min, max } = L.bounds(start.point, to);
        box.hidden = false;
        Object.assign(box.style, { left: `${min.x}px`, top: `${min.y}px`, width: `${max.x - min.x}px`, height: `${max.y - min.y}px` });
    });
    document.addEventListener("mouseup", e => {
        if (e.button !== 2 || !start) return;
        const { point, target } = start;
        const [dragged, click] = [!box.hidden, held];
        end();
        if (dragged) {
            dropNextMenu();
            done([point, map.mouseEventToContainerPoint(e)], e);
        } else if (click) {
            target.dispatchEvent(new MouseEvent("contextmenu", click));
        }
    });
    // Windows sends this once the button is let go, others as soon as it's pressed.
    document.addEventListener("contextmenu", e => {
        if (!start && !afterDrag) return;
        if (start) held = e;
        afterDrag = false;
        e.preventDefault();
        e.stopPropagation();
    }, true);
    document.addEventListener("keydown", e => {
        if (e.key !== "Escape" || box.hidden) return;
        e.stopPropagation();
        end();
        afterDrag = true; // the button is still down
    }, true);
    map.on("movestart zoomstart", end);
}

function dropNextMenu() {
    afterDrag = true;
    setTimeout(() => { afterDrag = false; }, 100); // it comes straight away, if it does
}
