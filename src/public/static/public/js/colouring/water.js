// The water too wide to ignore between places: the sea, harbours and estuaries, but not
// a river like the Thames in central London (see map_data/water.py, which works it out).

import { mapEl } from "../common/basemap.js";
import { fetchJson, once } from "../common/util.js";
import { kmAcross } from "./places.js";

let water = null; // { bits (one for each cell), width, height, left, top (in cells), size (cells across the world) }

// Loads build_water's water.json. Data from before there was one works without it: then nothing is
// over water.
export const loadWater = once(() => fetchJson(new URL("water.json", new URL(mapEl.dataset.outputAreasUrl, location.href)), "Map water")
    .then(setWater).catch(err => console.warn(err)));
function setWater({ zoom, cells, x, y, width, rows }) {
    const bits = new Uint8Array(Math.ceil(width * rows.length / 8));
    rows.forEach((runs, row) => {
        let at = row * width;
        runs.forEach((length, i) => {
            if (i % 2) for (let c = at; c < at + length; c++) bits[c >> 3] |= 1 << (c & 7);
            at += length;
        });
    });
    water = { bits, width, height: rows.length, left: x * cells, top: y * cells, size: 2 ** zoom * cells };
}

// Whether a place is in wide water.
export function inWater({ x, y }) {
    if (!water) return false;
    const { bits, width, height, left, top, size } = water;
    const column = Math.floor(x * size) - left, row = Math.floor(y * size) - top;
    if (column < 0 || row < 0 || column >= width || row >= height) return true; // out at sea
    const cell = row * width + column;
    return (bits[cell >> 3] >> (cell & 7) & 1) === 1;
}

// Whether a straight line between two places goes over wide water, for more than
// ALLOWED_KM in all: clipping a bay, or a station on a pier, doesn't count.
const ALLOWED_KM = 0.3;
export function overWater(a, b) {
    if (!water) return false;
    const dx = b.x - a.x, dy = b.y - a.y;
    const steps = Math.ceil(Math.hypot(dx, dy) * water.size); // about a cell each
    const allowed = ALLOWED_KM / kmAcross(a.y) * water.size;
    let over = 0;
    for (let i = 0; i < steps; i++) {
        const t = (i + 0.5) / steps;
        if (inWater({ x: a.x + dx * t, y: a.y + dy * t }) && ++over > allowed) return true;
    }
    return false;
}
