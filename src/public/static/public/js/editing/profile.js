// What the height profile of some lines is worked out from: the way along them, places spaced
// along it, and how steep the ground is. Nothing here needs the map.

import { between, distance, distancesAlong, metres, round, turn } from "./geometry.js";

const MAX_POINTS = 20000;     // more than this in the lines picked would be slow
const MAX_SEARCHES = 40;      // and so would looking from every end of a big station's tracks
const MAX_TURN_RAD = Math.PI / 2; // a train can't turn back where tracks join
const MIN_SPACING_M = 10;
const MAX_PLACES = 1000;
const STEEP_OVER_M = 200;     // the ground is bumpy, so gradients are measured over at least this
const STEEP_OVER_PLACES = 5;  // and this many of the places

// A queue of [cost, ...] that gives the lowest first.
class Queue {
    heap = [];
    push(item) {
        const { heap } = this;
        let i = heap.push(item) - 1;
        for (let up; i && heap[up = (i - 1) >> 1][0] > heap[i][0]; i = up) [heap[i], heap[up]] = [heap[up], heap[i]];
    }
    pop() {
        const { heap } = this;
        const [top, last] = [heap[0], heap.pop()];
        if (!heap.length) return top;
        heap[0] = last;
        for (let i = 0; ;) {
            let least = i;
            for (const k of [2 * i + 1, 2 * i + 2]) if (k < heap.length && heap[k][0] < heap[least][0]) least = k;
            if (least === i) return top;
            [heap[i], heap[least]] = [heap[least], heap[i]];
            i = least;
        }
    }
}

// The longest way a train could go along some lines (each its coordinates) that meet, as
// coordinates: between the two places furthest apart, by the shortest way. Null if there are too
// many to look through.
export function longestWay(lines) {
    if (lines.length === 1) return lines[0];
    if (lines.reduce((n, { length }) => n + length, 0) > MAX_POINTS) return null;
    const points = [];
    const ids = new Map(); // a point, as text -> where it is in points
    const next = [];       // for each point, those a line goes to from it
    const idOf = point => {
        const key = round(point).join();
        if (!ids.has(key)) {
            ids.set(key, points.push(point) - 1);
            next.push(new Set());
        }
        return ids.get(key);
    };
    for (const line of lines) {
        line.map(idOf).forEach((b, i, all) => {
            const a = all[i - 1];
            if (!i || a === b) return;
            next[a].add(b);
            next[b].add(a);
        });
    }
    // The furthest way from a point: { length, way: its points, ends: the line ends reached }.
    const furthest = start => {
        const queue = new Queue();
        const reached = new Map(); // "from,to" -> { length, before: the key of the stretch before }
        let best = { length: 0, key: null };
        const ends = [start];
        for (const to of next[start]) queue.push([distance(points[start], points[to]), start, to, null]);
        while (queue.heap.length) {
            const [length, from, to, before] = queue.pop();
            const key = `${from},${to}`;
            if (reached.has(key)) continue;
            reached.set(key, { from, to, before });
            if (length > best.length) best = { length, key };
            if (next[to].size === 1) ends.push(to);
            const ahead = metres(points[from], points[to]);
            for (const on of next[to]) {
                if (on === from || turn(ahead, metres(points[to], points[on])) > MAX_TURN_RAD) continue;
                queue.push([length + distance(points[to], points[on]), to, on, key]);
            }
        }
        const way = [];
        for (let { key } = best; key; key = reached.get(key).before) way.push(reached.get(key).to);
        return { length: best.length, way: [...way, start].reverse(), ends };
    };
    // From any end, the furthest place is one end of the longest way, and the furthest from that is
    // the other. Ends neither gets to are tried too: they're of other lines, or face the other way.
    let longest = { length: 0, way: [] };
    const tried = new Set();
    let searches = 0;
    const lineEnds = next.flatMap((to, i) => to.size === 1 ? [i] : []);
    for (const end of lineEnds.length ? lineEnds : [0]) { // none if it's a loop
        if (tried.has(end)) continue;
        if (searches++ === MAX_SEARCHES) break;
        const there = furthest(end);
        const back = furthest(there.way[there.way.length - 1]);
        [...there.ends, ...back.ends].forEach(one => tried.add(one));
        for (const found of [there, back]) if (found.length > longest.length) longest = found;
    }
    return longest.way.map(i => points[i]);
}

// The way with its west end first, as on the map, or its north end if it's mostly north to south.
export function fromWest(way) {
    const [east, north] = metres(way[0], way[way.length - 1]);
    return (Math.abs(east) >= Math.abs(north) ? east < 0 : north > 0) ? way.slice().reverse() : way;
}

// What each stretch of the way along some lines is, given the way from longestWay and fromWest, and what
// each of the lines is from its start to its end, [{ length (in metres), properties }, ...]:
// [{ to (metres along the way), properties }, ...], in order. Several lines are each the same all along.
export function stretchesAlong(way, lines, kinds) {
    if (lines.length === 1) {
        const parts = way === lines[0] ? kinds[0] : kinds[0].slice().reverse();
        let to = 0;
        return parts.map(({ length, properties }, i) => ({ to: i === parts.length - 1 ? Infinity : to += length, properties }));
    }
    const keyOf = (a, b) => [a, b].map(point => round(point).join()).sort().join(" ");
    const kindOf = new Map(); // two points next to each other -> the properties of the line there
    lines.forEach((line, i) => line.forEach((point, k) => { if (k) kindOf.set(keyOf(line[k - 1], point), kinds[i][0].properties); }));
    const out = [];
    distancesAlong(way).forEach((to, i) => {
        if (!i) return;
        const properties = kindOf.get(keyOf(way[i - 1], way[i])) || {};
        const last = out[out.length - 1];
        if (last && last.properties === properties) last.to = to;
        else out.push({ to, properties });
    });
    return out;
}

// Places evenly spaced along a line, with both its ends: { places, spacing (metres), length }.
// Null if it has no length. They're at least so many metres apart.
export function placesAlong(line, least = MIN_SPACING_M) {
    const along = distancesAlong(line);
    const length = along[along.length - 1];
    if (!length) return null;
    const steps = Math.ceil(length / Math.max(least, length / MAX_PLACES));
    const spacing = length / steps;
    const places = [];
    for (let k = 0, i = 1; k <= steps; k++) {
        const at = Math.min(k * spacing, length);
        while (i < line.length - 1 && along[i] < at) i++;
        places.push(between(line[i - 1], line[i], (at - along[i - 1]) / (along[i] - along[i - 1] || 1)));
    }
    return { places, spacing, length };
}

// Some values evenly spaced along a line as so many, as evenly spaced, with the same ends.
export const resampled = (values, count) => Array.from({ length: count }, (_, k) => {
    const at = k * (values.length - 1) / (count - 1);
    const i = Math.min(Math.floor(at), values.length - 2);
    return values[i] + (values[i + 1] - values[i]) * (at - i);
});

// How steep the ground is at each of some places, given their heights: { gradients (metres up per
// metre along), over (the metres each is measured over) }. Null if they don't go far enough.
export function steepness(heights, spacing) {
    const window = Math.max(Math.ceil(STEEP_OVER_M / spacing), STEEP_OVER_PLACES);
    if (heights.length <= window) return null;
    // The slope of the best straight line through those around it, or the nearest it can be at an end.
    const middle = window / 2;
    let squares = 0;
    for (let k = 0; k <= window; k++) squares += (k - middle) ** 2;
    const slopes = [];
    for (let i = 0; i + window < heights.length; i++) {
        let sum = 0;
        for (let k = 0; k <= window; k++) sum += (k - middle) * heights[i + k];
        slopes.push(sum / squares / spacing);
    }
    const before = Math.floor(middle);
    return {
        gradients: heights.map((_, i) => slopes[Math.min(Math.max(i - before, 0), slopes.length - 1)]),
        over: window * spacing,
    };
}
