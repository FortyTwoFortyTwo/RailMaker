// Lines that are parts of one route, end to end, such as what's left of one that was split into its
// tunnels, bridges and so on. A line is { stops (see lineThrough), struct (what it's on or in, or null for
// the ground) }, with anything else. Nothing here needs the map.

import { comingFrom, cornerAngle, isCorner, isSmoothAngle, reversed } from "./curves.js";
import { round } from "./geometry.js";

// The ends at each place, as text: [{ line, isStart }, ...].
function endsByPlace(lines) {
    const places = new Map();
    for (const line of lines) {
        for (const isStart of [true, false]) {
            const at = placeOf(line.stops, isStart);
            places.set(at, [...(places.get(at) || []), { line, isStart }]);
        }
    }
    return places;
}
const placeOf = (stops, isStart) => round(stops[isStart ? 0 : stops.length - 1].point).join();
// The line's stops going to that end, or from it.
const goingTo = ({ line: { stops }, isStart }) => isStart ? reversed(stops) : stops;
const goingFrom = ({ line: { stops }, isStart }) => isStart ? stops : reversed(stops);

// Whether a train could go from one line to another where their ends meet.
function goesThrough(one, other) {
    const [a, b] = [goingTo(one), goingTo(other)];
    const angle = cornerAngle(a[a.length - 1].point, comingFrom(a), comingFrom(b));
    return isSmoothAngle(angle) || isCorner(angle);
}

// Those of some other lines that carry on from an end of these where the track's off the ground, as it is
// if either is in a tunnel, on a bridge or so on. Not where there's more than one that could.
export function nextOffGround(lines, others) {
    const theirs = endsByPlace(others);
    const next = [...endsByPlace(lines)].flatMap(([at, ends]) => {
        if (ends.length > 1) return []; // they carry on from each other
        const on = (theirs.get(at) || []).filter(end => (end.line.struct || ends[0].line.struct) && goesThrough(ends[0], end));
        return on.length === 1 ? [on[0].line] : [];
    });
    return [...new Set(next)];
}

// Some lines as one, as its stops, going the way the first of them does. Null if they aren't all end to
// end. If they make a loop, it starts at one that's on the ground, if any is.
export function asOneLine(lines) {
    if (lines.length === 1) return lines[0].stops;
    const places = endsByPlace(lines);
    const free = [...places.values()].filter(ends => ends.length === 1);
    if ([...places.values()].some(ends => ends.length > 2) || ![0, 2].includes(free.length)) return null;
    const start = free.length ? free[0][0] : { line: lines.find(({ struct }) => !struct) || lines[0], isStart: true };
    const used = new Set();
    let stops = [];
    let isBackwards = false;
    for (let end = start; end;) {
        used.add(end.line);
        if (end.line === lines[0]) isBackwards = !end.isStart;
        stops = [...stops, ...goingFrom(end).slice(stops.length ? 1 : 0)];
        end = places.get(placeOf(stops, false)).find(({ line }) => !used.has(line));
    }
    if (used.size < lines.length) return null;
    return isBackwards ? reversed(stops) : stops;
}
