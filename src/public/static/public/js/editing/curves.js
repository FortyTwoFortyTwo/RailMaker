// Curves for drawing lines with: from one point to another, bent towards a third. On coordinates
// ([lng, lat]). Nothing here needs the map.

import { between, distance, distancesAlong, isAt, metres, moved, nearestOnLine, round, turn } from "./geometry.js";

const TOLERANCE_M = 0.3; // how far the line can be from the true curve
const MIN_STEPS = 4;
const MAX_STEPS = 200;

// The points of a curve after its first, ending exactly at to. It leaves from heading for bend,
// and arrives at to coming from it, so the further away bend is, the curvier it is.
export function curveTo(from, bend, to) {
    // Twice how far bend is from halfway: what the gaps between the points and the curve go by.
    const off = 2 * distance(bend, between(from, to, 0.5));
    const steps = Math.min(Math.max(Math.ceil(Math.sqrt(off / (4 * TOLERANCE_M))), MIN_STEPS), MAX_STEPS);
    const out = [];
    for (let k = 1; k < steps; k++) {
        const t = k / steps;
        out.push(round(between(between(from, bend, t), between(bend, to, t), t)));
    }
    return [...out, to];
}

// The coordinates of a line drawn as stops: [{ point, bend: what the line to it from the one
// before bends towards, or null if it's straight }, ...].
export function lineThrough(stops) {
    return stops.flatMap(({ point, bend }, i) => i && bend ? curveTo(stops[i - 1].point, bend, point) : [point]);
}

// A line's stops the other way round: a bend is then for the stretch from what was the stop after.
export const reversed = stops =>
    stops.map(({ point }, i) => ({ point, bend: i < stops.length - 1 ? stops[i + 1].bend : null })).reverse();

// Where the line comes from as it reaches the last of its stops, or null if it only has one.
export function comingFrom(stops) {
    if (stops.length < 2) return null;
    return stops[stops.length - 1].bend || stops[stops.length - 2].point;
}

// The place straight on from one through another that's as far from the second as a point is, all
// [x, y] on screen. Null if there's no direction to go in, or the place is further than reach
// from the point.
export function straightOn(from, through, point, reach = Infinity) {
    const [dx, dy] = [through[0] - from[0], through[1] - from[1]];
    const length = Math.hypot(dx, dy);
    if (!length) return null;
    const far = Math.hypot(point[0] - through[0], point[1] - through[1]) / length;
    const on = [through[0] + dx * far, through[1] + dy * far];
    return Math.hypot(on[0] - point[0], on[1] - point[1]) > reach ? null : on;
}

// ----------------------------------------------------------- carrying on a line
const DIRECTION_M = 5;      // points nearer than this don't give a direction to rely on
const SAME_WAY_RAD = 0.17;  // ways on this close are the same one: tracks side by side, say

// The first of some places far enough from another to give a direction, or else the last that's
// not in the same place, or null.
function towards(at, places) {
    const far = places.find(place => distance(at, place) >= DIRECTION_M);
    return far || places.filter(place => distance(at, place) > 0).pop() || null;
}
// The ways a line can be carried on from one of its stops, as where each would be coming from
// (see comingFrom): one from an end, or two from anywhere else.
export function waysFrom(stops, i) {
    const points = stops.map(({ point }) => point);
    const before = (i && stops[i].bend) || towards(points[i], points.slice(0, i).reverse());
    const after = (i < stops.length - 1 && stops[i + 1].bend) || towards(points[i], points.slice(i + 1));
    return [before, after].filter(Boolean);
}
// The same from a place on a line, or beside it, going the way the line does there.
export function waysFromPlace(stops, place) {
    const i = stops.findIndex(({ point }) => isAt(point, place));
    if (i >= 0) return waysFrom(stops, i);
    const coordinates = lineThrough(stops);
    const { point: on, i: next } = nearestOnLine(place, coordinates);
    return [towards(on, coordinates.slice(0, next).reverse()), towards(on, coordinates.slice(next))]
        .filter(Boolean).map(from => from.map((v, axis) => v + place[axis] - on[axis]));
}
// How far apart two ways on from a place are, in radians.
const turnBetween = (place, a, b) => turn(metres(a, place), metres(b, place));
// Ways on from a place without those much the same as one before.
export const differentWays = (place, ways) => ways.reduce((kept, way) =>
    kept.some(other => turnBetween(place, other, way) < SAME_WAY_RAD) ? kept : [...kept, way], []);
// The one of them nearest to the way from there to another place.
export const wayTo = (place, ways, to) => {
    const ahead = between(place, to, -1); // where it would be coming from
    return ways.reduce((best, way) => best && turnBetween(place, best, ahead) <= turnBetween(place, way, ahead) ? best : way, null);
};

// Which end of a line, as one of its stops, is at a place with the line getting there a way, or
// -1 if neither is.
export const endAt = (stops, place, way) => [0, stops.length - 1].find(i => {
    const [from] = waysFrom(stops, i);
    return from && isAt(stops[i].point, place) && turnBetween(place, from, way) < SAME_WAY_RAD;
}) ?? -1;
// Whether a line goes on from a place the way that another gets there.
export const goesOn = (stops, place, way) => {
    const ahead = between(place, way, -1);
    return waysFromPlace(stops, place).some(from => turnBetween(place, from, ahead) < SAME_WAY_RAD);
};
// A line's stops with more, which start where it ends, or at its start if i is 0.
export function extended(stops, i, more) {
    if (i > 0) return [...stops, ...more.slice(1)];
    return [...reversed(more), ...stops.slice(1)];
}

// ------------------------------------------------------------- changing a curve
const SMOOTH_RAD = 0.05;    // a turn smaller than this isn't a corner
const GENTLE = 0.1;         // the sine of a turn small enough to take care with
const MIN_REACH = 0.2;      // how much nearer a bend can get to its point as another moves,
const MAX_REACH = 1.5;      // and how much further away
const SETTLED_M = 0.1;      // how far off the line past it can be and count as where it was
const MIN_AHEAD = 0.02;     // how far on from a straight its bend must be, in lengths of it

// Everything that makes the shape of a line, in order: its points, and each bend between the
// two it's for. [{ i: the stop it belongs to, isBend, at }, ...]
export const shapersOf = stops => stops.flatMap(({ point, bend }, i) =>
    [...(i && bend ? [{ i, isBend: true, at: bend }] : []), { i, isBend: false, at: point }]);

// Whether the line goes through a point without a corner, into or out of a curve.
function isSmooth(shapers, k) {
    const [before, here, after] = [shapers[k - 1], shapers[k], shapers[k + 1]];
    if (here.isBend || !before || !after || !(before.isBend || after.isBend)) return false;
    const [into, out] = [metres(before.at, here.at), metres(here.at, after.at)];
    return Boolean(Math.hypot(...into) && Math.hypot(...out)) && turn(into, out) < SMOOTH_RAD;
}

// Where a bend goes for the line to go straight on from one place through a point. If it can, it
// stays on the way from the next point (beyond, or null if there's a corner there or it's the
// end) to where it was, so the line past that needn't change. But it can't get much nearer to its
// point, or further away. Returns { at, settled: whether the line past it is as it was }, or null
// if there's no direction to go in.
function realigned(from, through, bend, beyond) {
    const [dx, dy] = metres(from, through);
    const length = Math.hypot(dx, dy);
    if (!length) return null;
    const [ux, uy] = [dx / length, dy / length];
    const was = distance(through, bend);
    let far = was;
    let settled = true;
    if (beyond) {
        const [[fx, fy], [vx, vy]] = [metres(through, beyond), metres(beyond, bend)];
        const long = Math.hypot(vx, vy);
        // How much the line turns at the bend, as sines: now, and with the bend where it was.
        // They meet as much further away as it turns less. Turning the other way, they'd have
        // to meet behind, which is past infinitely far ahead.
        const start = (fx * vy - fy * vx) / long;
        const turned = start / was;
        const turns = (ux * vy - uy * vx) / long * (turned < 0 ? -1 : 1);
        const ease = Math.max(GENTLE - Math.abs(turned), 0); // or it would race off with hardly any turn
        const further = turns + ease > 0 ? (Math.abs(turned) + ease) / (turns + ease) : Infinity;
        far = was * Math.min(Math.max(further, MIN_REACH), MAX_REACH);
        settled = Math.abs(turns * far - Math.abs(start)) < SETTLED_M;
    }
    return { at: moved(through, [ux * far, uy * far]), settled };
}

// The stops with one of their shapers (see shapersOf) somewhere else. Every other point stays
// where it is. Where the line had no corner it still hasn't, if it can: the bends nearby move,
// as few as will do. A bend next to a straight only moves in line with it. With alone, nothing
// else moves and it goes anywhere.
export function moveShaper(stops, i, isBend, to, alone = false) {
    const shapers = shapersOf(stops);
    const m = shapers.findIndex(s => s.i === i && s.isBend === isBend);
    const now = shapers.map(({ at }) => at);
    const smooth = shapers.map((_, k) => !alone && isSmooth(shapers, k));
    now[m] = to;

    // Puts right the bends one way along (step 1 or -1) from one that's moved.
    const follow = (k, step) => {
        while (smooth[k + step] && shapers[k + 2 * step].isBend) {
            const [point, bend, beyond] = [k + step, k + 2 * step, k + 3 * step];
            const found = realigned(now[k], now[point], shapers[bend].at, smooth[beyond] ? now[beyond] : null);
            if (!found) return;
            now[bend] = found.at;
            if (found.settled) return;
            k = bend;
        }
    };
    const sides = [-1, 1];
    if (isBend) {
        const straights = sides.filter(step => smooth[m + step] && !shapers[m + 2 * step].isBend);
        if (straights.length === 1) {
            const [from, through] = [now[m + 2 * straights[0]], now[m + straights[0]]];
            const [[dx, dy], [px, py]] = [metres(from, through), metres(through, to)];
            const along = Math.max((px * dx + py * dy) / (dx * dx + dy * dy), MIN_AHEAD);
            now[m] = between(from, through, 1 + along);
        }
        sides.forEach(step => follow(m, step));
    } else if (smooth[m] && sides.every(step => shapers[m + step].isBend)) {
        for (const step of sides) {
            now[m + step] = now[m + step].map((v, axis) => v + to[axis] - shapers[m].at[axis]);
            follow(m + step, step);
        }
    } else {
        for (const step of sides) {
            follow(m, step); // along a straight, to the curve it leads into
            if (smooth[m] && !shapers[m + step].isBend) follow(m + step, -step);
        }
    }
    const out = stops.map(({ point, bend }) => ({ point, bend }));
    shapers.forEach((s, k) => {
        if (now[k] !== s.at) out[s.i][s.isBend ? "bend" : "point"] = round(now[k]);
    });
    return out;
}

// The stops with any at one place moved to another: see moveInLoop.
export const moveFrom = (stops, from, to, alone = false) =>
    stops.reduce((now, { point }, i) => isAt(point, from) ? moveInLoop(now, i, false, to, alone) : now, stops);

// --------------------------------------------------- joining curves smoothly
const DOUBLING_BACK_RAD = 2.6; // turning more than this isn't for a train to go round
const SHARES = 20;             // how many ways for them to meet are tried

// How much a train turns at a place, given two ways there (see comingFrom), and whether that's a
// corner it could go round if it was smooth.
export const cornerAngle = (place, from, other) => turn(metres(from, place), metres(place, other));
export const isSmoothAngle = angle => angle < SMOOTH_RAD;
export const isCorner = angle => angle >= SMOOTH_RAD && angle < DOUBLING_BACK_RAD;

// The stops with the last stretch arriving from another way, [east, north] of length 1, by moving
// or adding its bend. No point moves, and the line has no new corners. Null if it can't.
function arrivingFrom(stops, [ux, uy]) {
    const i = stops.length - 1;
    const [{ point: start, bend: startBend }, { point: end, bend }] = stops.slice(-2);
    const [ox, oy] = metres(end, comingFrom(stops));
    if (turn([ox, oy], [ux, uy]) < 1e-6) return stops;
    const now = stops.map((stop, k) => k === i ? { point: end, bend: bend || between(start, end, 0.5) } : stop);
    const from = now[i].bend;
    const was = distance(end, from);
    const placed = far => round(moved(end, [ux * far, uy * far]));
    if (i > 1 && turn(metres(comingFrom(stops.slice(0, i)), start), metres(start, from)) < SMOOTH_RAD) {
        // Where it still leaves the stop before the way it did, if it can, so the rest can stay.
        const [[fx, fy], [vx, vy]] = [metres(end, start), metres(start, from)];
        const crossed = ux * vy - uy * vx;
        const [far, ahead] = [(fx * vy - fy * vx) / crossed, (fx * uy - fy * ux) / crossed];
        if (far > was * MIN_REACH && far < was / MIN_REACH && ahead > MIN_AHEAD) {
            return now.map((stop, k) => k === i ? { ...stop, bend: placed(far) } : stop);
        }
        if (!startBend) return null; // it's straight there, so there's no curve to go with it
    }
    return moveShaper(now, i, true, placed(was));
}

// Two lines that meet at a place, as stops ending there, without a corner between them: only their
// bends move, each about as much as the other, or a curve to go with a straight. The second can
// be null, for the first to go with what comes from a way there, which stays as it is. Returns the
// stops of each, or null if it can't be done without moving a point.
export function joinedSmoothly(one, other, way = comingFrom(other)) {
    for (const [back, on] of waysThrough(one, other, way)) {
        const first = arrivingFrom(one, back);
        const second = other && arrivingFrom(other, on);
        if (first && (second || !other)) return [first, second];
    }
    return null;
}
// The ways two lines could both go through the place they end at, the best first: [the way back
// along the first, and the way on], each [east, north] of length 1.
function waysThrough(one, other, way) {
    const { point: place } = one[one.length - 1];
    const [[ax, ay], [bx, by]] = [metres(comingFrom(one), place), metres(place, way)];
    const turned = Math.atan2(ax * by - ay * bx, ax * bx + ay * by);
    const [oneBends, otherBends] = [one, other].map(stops => Boolean(stops && stops[stops.length - 1].bend));
    // How much of the turn is made by the first.
    const best = !other || (oneBends && !otherBends) ? 1 : otherBends && !oneBends ? 0 : 0.5;
    const shares = !other ? [best] : Array.from({ length: SHARES + 1 }, (_, k) => k / SHARES)
        .sort((a, b) => Math.abs(a - best) - Math.abs(b - best));
    return shares.map(share => {
        const heading = Math.atan2(ay, ax) + share * turned;
        const on = [Math.cos(heading), Math.sin(heading)];
        return [on.map(v => -v), on];
    });
}

// ------------------------------------------------------------------- loops
const SETTLED_RAD = 0.01; // changes to a corner smaller than this don't matter
const LOOP_PASSES = 8;    // changing one end can change the other, so it can take a few goes

// Whether a line ends where it starts.
export const isLoop = stops => stops.length > 2 && isAt(stops[0].point, stops[stops.length - 1].point);
// How much it turns there.
export const loopAngle = stops => cornerAngle(stops[0].point, comingFrom(stops), comingFrom(reversed(stops)));
// How much it turns at each of its other points.
const anglesBetween = stops => stops.slice(1, -1).map(({ point, bend }, k) =>
    cornerAngle(point, bend || stops[k].point, stops[k + 2].bend || stops[k + 2].point));

// A loop without a corner where it starts and ends, or any new ones: see joinedSmoothly. Of the ways
// it could be, it's the one that makes the corners it has elsewhere the least worse. Null if it
// can't be, as with only two curves.
export function loopedSmoothly(stops) {
    const were = anglesBetween(stops);
    let [best, least] = [null, Infinity];
    for (const [back, on] of waysThrough(stops, reversed(stops), comingFrom(reversed(stops)))) {
        let now = stops;
        for (let pass = 0; now && pass < LOOP_PASSES; pass++) {
            const ended = arrivingFrom(now, back);
            const started = ended && arrivingFrom(reversed(ended), on);
            now = started && reversed(started);
            if (now && loopAngle(now) < SMOOTH_RAD / 10) {
                const are = anglesBetween(now);
                const worse = Math.max(0, ...are.map((angle, i) => angle - were[i]));
                const hasNew = are.some((angle, i) => were[i] < SMOOTH_RAD && angle >= SMOOTH_RAD);
                if (!hasNew && worse < least - SETTLED_RAD) [best, least] = [now, worse];
                break;
            }
        }
        if (least < SETTLED_RAD) break;
    }
    return best;
}
// The same as moveShaper, but a loop stays one, and without a corner where it starts and ends if it
// had none, and can. With alone, nothing else moves.
export function moveInLoop(stops, i, isBend, to, alone = false) {
    if (alone || !isLoop(stops)) return moveShaper(stops, i, isBend, to, alone);
    const last = stops.length - 1;
    const now = !isBend && (i === 0 || i === last) ? moveShaper(moveShaper(stops, 0, false, to), last, false, to)
        : moveShaper(stops, i, isBend, to);
    return loopAngle(stops) < SMOOTH_RAD ? loopedSmoothly(now) || now : now;
}

// The middle of the stretch to a stop from the one before.
export function middleOf(stops, i) {
    const [from, { point: to, bend }] = [stops[i - 1].point, stops[i]];
    return bend ? between(between(from, bend, 0.5), between(bend, to, 0.5), 0.5) : between(from, to, 0.5);
}
// The stops with another in the middle of a stretch, which doesn't change its shape.
export function withMiddle(stops, i) {
    const [from, { point: to, bend }] = [stops[i - 1].point, stops[i]];
    return [...stops.slice(0, i),
        { point: round(middleOf(stops, i)), bend: bend && round(between(from, bend, 0.5)) },
        { point: to, bend: bend && round(between(bend, to, 0.5)) },
        ...stops.slice(i + 1)];
}

// The stops up to one and from it on, as two lines, or null if it's an end.
export const splitAt = (stops, i) => i <= 0 || i >= stops.length - 1 ? null
    : [stops.slice(0, i + 1), [{ ...stops[i], bend: null }, ...stops.slice(i + 1)]];

// The same at a place so many metres along it, or at a stop that's very near there. The shape doesn't
// change: a curve there becomes two.
const AT_STOP_M = 10;
export function splitAlong(stops, metresAlong) {
    let before = 0;
    for (let i = 1; i < stops.length; i++) {
        const [{ point: from }, { point: to, bend }] = [stops[i - 1], stops[i]];
        const along = distancesAlong([from, ...(bend ? curveTo(from, bend, to) : [to])]);
        const length = along[along.length - 1];
        const at = metresAlong - before;
        if (at < AT_STOP_M) return splitAt(stops, i - 1);
        if (at < length - AT_STOP_M) {
            const k = along.findIndex(m => m >= at);
            const t = (k - 1 + (at - along[k - 1]) / (along[k] - along[k - 1])) / (along.length - 1);
            const [into, out] = bend ? [between(from, bend, t), between(bend, to, t)] : [from, to];
            const point = round(between(into, out, t));
            return [
                [...stops.slice(0, i), { point, bend: bend && round(into) }],
                [{ point, bend: null }, { point: to, bend: bend && round(out) }, ...stops.slice(i + 1)],
            ];
        }
        before += length;
    }
    return null;
}

// The stops without one. Two curves become one, leaving and arriving the way they did if it can.
export function withoutStop(stops, i) {
    const left = stops.filter((_, k) => k !== i).map(({ point, bend }) => ({ point, bend }));
    if (i === 0) left[0].bend = null;
    if (i === 0 || i === stops.length - 1) return left;
    const [from, here, next] = [stops[i - 1].point, stops[i], stops[i + 1]];
    left[i].bend = here.bend && next.bend ? meeting(from, here.bend, next.point, next.bend) : here.bend || next.bend;
    return left;
}
// Where the ways from a through b and from c through d meet, or halfway from b to d if they
// don't, or it's a long way off.
function meeting(a, b, c, d) {
    const [[ux, uy], [vx, vy], [wx, wy]] = [metres(a, b), metres(c, d), metres(a, c)];
    const cross = ux * vy - uy * vx;
    const [s, t] = [(wx * vy - wy * vx) / cross, (wx * uy - wy * ux) / cross];
    return round(s > 0 && t > 0 && s < 10 && t < 10 ? between(a, b, s) : between(b, d, 0.5));
}
