// Finds an easier way for a line through the terrain: nearby, in curves trains can take at its
// speed, and that needs the least digging, building and tunnelling to keep to a gradient. Nothing
// here needs the map: surveying the ground is passed in, as survey(places ([lng, lat])), which
// resolves with { heights (in metres), isWater (whether each is in water) }.
//
// It looks at the ground on a grid along the line, some way to each side, and picks the cheapest
// way through it for a track at some height. Then the best height for a track along that way,
// then the best way for that height, and so on until it gets no better.

import { isCorner, isLoop, isSmoothAngle, lineThrough, loopAngle, splitAlong } from "./curves.js";
import { METRES_PER_DEG, distancesAlong, metres, nearestOnLine, round } from "./geometry.js";
import { placesAlong } from "./profile.js";
import { HIGHEST, IN_ORDER, LOWEST, OVER_WATER, SHORTEST_M, structureAt } from "./structures.js";

// What a metre of railway costs, where one on flat ground is 1. Very rough, for weighing them up:
// what's dug or built up gets wider as it gets deeper, until a tunnel or viaduct is cheaper.
const earthworks = depth => 0.036 * depth + 0.006 * depth ** 2;
const TUNNEL = 5;
const VIADUCT = 4;
const VIADUCT_PER_M = 0.05; // for each metre it's high
const WATER = 8;
// For the ground being steeper than the track can be, before its height is known. Each is tried.
const TOO_STEEP = [5, 20, 60];
// For each metre the track's ends are off the ground, or it is at a station or junction: all but
// never, if a track that way can help it, and worth going a longer way for.
const OFF_GROUND_END = 1e5;
const OFF_GROUND_WAY = 200;
const TOO_TIGHT = 300;
const BENDING = 0.05;       // so it's no wigglier than it's worth

// Why there's no other way for a line, to tell the user.
export class NoWayError extends Error {}

const MAX_LENGTH_M = 100000;
const MAX_CELLS = 400000;
const MAX_STEP_M = 150;     // along the line
const BENDS = 3;            // how many directions it can turn by at once, each way
const MAX_TRIES = 8;
const NEARER = [0.25, 0.5, 1]; // the shares of how far it can go that are tried in turn
const ASTRAY_RAD = 0.35;     // how far off the way they have to go its ends can start, before easing into it
const EASE_STEPS = 8;
const SHORTEST = 0.6;       // how short a step can be inside a bend, for there to be room to turn
const MIN_STEPS = 4;        // a stretch shorter than this stays as it is
const NUDGE_STEPS = 4;      // how near a station what's moved for it to go exactly through is
const NUDGES = 20;          // each leaves it nearer
const ASSESS_M = 50;
const MERGE_TURN_RAD = 0.6; // the most one curve turns, for it to be nearly part of a circle
const MERGE_OFF_M = 3;      // how far curves can be from the way found, to be fewer
const STRAIGHT_RAD = 0.004;

// The tightest curve for a speed, in metres, with the usual cant and as much again as is
// comfortable without. Lines without a speed are taken to have one.
export const USUAL_MPH = 60;
export const radiusFor = mph => Math.max(Math.round(0.118 * (mph || USUAL_MPH) ** 2 / 10) * 10, 150);

const offGround = depth => depth > 0 ? Math.min(earthworks(depth), TUNNEL) // the track's below it
    : Math.min(earthworks(-depth), VIADUCT - VIADUCT_PER_M * depth);
const costOff = (ground, isWater, track) => isWater ? WATER : offGround(ground - track);

// How far off the ground a track is where it should be on it, at the most, in metres: its ends, and
// any other places in pins.
const offAtPins = (ground, track, pins = []) => Math.max(...[0, ground.length - 1, ...pins].map(i => Math.abs(ground[i] - track[i])));

// The best height for a track at each place along some ground, never steeper than grade.
// lengths has the metres from each to the next. It's on the ground at its ends and the places in pins,
// if it can be.
function trackHeights(heights, isWater, lengths, grade, pins = []) {
    const [low, high] = [heights.reduce((a, b) => Math.min(a, b)), heights.reduce((a, b) => Math.max(a, b))];
    const shortest = lengths.reduce((a, b) => Math.min(a, b));
    // A whole number of steps is as much as it can climb between the two nearest: fewer, to be quicker,
    // where there's a lot of height to look through.
    const climb = grade * shortest;
    const step = climb / Math.min(Math.max(Math.floor(climb * 1000 / (high - low || 1)), 1), 5);
    const levels = Math.ceil((high - low) / step) + 1;
    const last = heights.length - 1;
    const isPinned = new Set([0, last, ...pins]);
    const costAt = (i, level) => {
        const track = low + level * step;
        const end = isPinned.has(i) ? OFF_GROUND_END * Math.abs(heights[i] - track) : 0;
        return end + costOff(heights[i], isWater[i], track) * ((lengths[i - 1] || 0) + (lengths[i] || 0)) / 2;
    };
    let costs = Float64Array.from({ length: levels }, (_, level) => costAt(0, level));
    const from = [];
    for (let i = 1; i <= last; i++) {
        const most = Math.max(Math.floor(grade * lengths[i - 1] / step + 1e-6), 1);
        const now = new Float64Array(levels);
        const best = new Int32Array(levels);
        // The cheapest of the levels in reach, as a window moving up them.
        const window = new Int32Array(levels);
        let [head, tail, next] = [0, 0, 0];
        for (let level = 0; level < levels; level++) {
            for (; next <= Math.min(level + most, levels - 1); next++) {
                while (tail > head && costs[window[tail - 1]] >= costs[next]) tail--;
                window[tail++] = next;
            }
            while (window[head] < level - most) head++;
            best[level] = window[head];
            now[level] = costs[window[head]] + costAt(i, level);
        }
        costs = now;
        from.push(best);
    }
    let level = costs.reduce((best, cost, at) => cost < costs[best] ? at : best, 0);
    const out = new Float64Array(last + 1);
    for (let i = last; i >= 0; i--) {
        out[i] = low + level * step;
        if (i) level = from[i - 1][level];
    }
    return out;
}

// The best track along places evenly spaced along a line, given the ground there: { track (its height
// at each), off (how far off the ground it has to be, at the most, where it should be on it: its
// ends and what's fixed, as metres along) }.
export function trackAlong({ heights, isWater }, spacing, grade, fixed = []) {
    const last = heights.length - 1;
    const pins = fixed.map(at => Math.min(Math.round(at / spacing), last));
    const track = trackHeights(heights, isWater, new Array(last).fill(spacing), grade, pins);
    return { track, off: offAtPins(heights, track, pins) };
}

// ------------------------------------------------------------ bridges, tunnels and so on
// A track (see trackAlong) without its corners, such as in a tunnel or on a bridge, where it needn't
// follow the ground: each height is the average of those within reach, mostly the nearest. Its ends and
// what's fixed stay as they are. Averaging can't make it steeper, and hardly moves it: by a few metres at
// a sharp corner, and not at all where the gradient's steady.
const EASE_M = 400;
export function smoothedTrack(track, spacing, fixed = []) {
    const last = track.length - 1;
    const pins = [...new Set([0, ...fixed.map(at => Math.min(Math.round(at / spacing), last)), last])].sort((a, b) => a - b);
    const out = Float64Array.from(track);
    for (let p = 1; p < pins.length; p++) {
        const [from, to] = [pins[p - 1], pins[p]];
        const reach = Math.min(Math.round(EASE_M / spacing), to - from);
        // Beyond either, it carries on as it would turned round, so that it still goes through them.
        const at = i => i < from ? 2 * track[from] - track[2 * from - i] : i > to ? 2 * track[to] - track[2 * to - i] : track[i];
        for (let i = from + 1; i < to; i++) {
            let [sum, total] = [0, 0];
            for (let k = -reach; k <= reach; k++) {
                const weight = 1 + Math.cos(Math.PI * k / (reach + 1));
                sum += weight * at(i + k);
                total += weight;
            }
            out[i] = sum / total;
        }
    }
    return out;
}
// What a track has to be on or in along a line, given the ground and the track's height at places evenly
// spaced along it: [{ struct, from, to (metres along) }, ...], in order, each different from the next.
export function structuresAlong({ heights, isWater }, track, spacing) {
    const length = (heights.length - 1) * spacing;
    const isOver = struct => struct === HIGHEST.struct || struct === OVER_WATER;
    // Those next to each other that are the same as one. A bridge that's part of a viaduct is too.
    const joined = runs => runs.reduce((out, run) => {
        const last = out[out.length - 1];
        if (!last || (last.struct !== run.struct && !(isOver(last.struct) && isOver(run.struct)))) return [...out, run];
        const struct = last.struct === run.struct ? run.struct : HIGHEST.struct;
        return [...out.slice(0, -1), { struct, from: last.from, to: run.to, isKept: last.isKept || run.isKept }];
    }, []);
    let runs = joined(Array.from(heights, (height, i) => {
        const struct = structureAt(track[i] - height, isWater[i]);
        return { struct, from: Math.max(i - 0.5, 0) * spacing, to: Math.min((i + 0.5) * spacing, length), isKept: struct === OVER_WATER };
    }));
    const long = ({ from, to }) => to - from;
    while (runs.length > 1) {
        const short = runs.filter(run => !run.isKept && long(run) < SHORTEST_M).sort((a, b) => long(a) - long(b))[0];
        if (!short) break;
        const i = runs.indexOf(short);
        const unlike = run => Math.abs(IN_ORDER.indexOf(run.struct) - IN_ORDER.indexOf(short.struct));
        const [beside] = [runs[i - 1], runs[i + 1]].filter(Boolean).sort((a, b) => unlike(a) - unlike(b) || long(b) - long(a));
        runs = joined(runs.map(run => run === short ? { ...short, struct: beside.struct } : run));
    }
    return runs.map(({ struct, from, to }) => ({ struct, from, to }));
}
// A line's stops in parts, one for each of its structures: [{ struct, length, stops }, ...].
function partsOf(stops, structures) {
    const parts = [];
    let [left, end] = [stops, structures[structures.length - 1].to];
    for (const { struct, from } of structures.slice(1).reverse()) {
        const halves = splitAlong(left, from);
        if (!halves) continue; // too near an end to be a part of its own
        parts.unshift({ struct, length: end - from, stops: halves[1] });
        [left, end] = [halves[0], from];
    }
    return [{ struct: structures[0].struct, length: end, stops: left }, ...parts];
}

// --------------------------------------------------------------- on a flat plane
// [x, y] in metres east and north of somewhere near.
const add = ([ax, ay], [bx, by], times = 1) => [ax + times * bx, ay + times * by];
const minus = (a, b) => add(a, b, -1);
const cross = ([ax, ay], [bx, by]) => ax * by - ay * bx;
const dot = ([ax, ay], [bx, by]) => ax * bx + ay * by;
const unit = v => v.map(n => n / (Math.hypot(...v) || 1));
const apart = (a, b) => Math.hypot(...minus(b, a));
const middle = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

// Places evenly spaced along a line, with its ends. Or nearly, for some of them to be as far along it
// as marks, in metres.
function spaced(line, steps, marks = []) {
    const along = distancesAlong(line, apart);
    const length = along[along.length - 1];
    const set = [[0, 0], ...marks.map(at => [Math.round(at / length * steps), at]), [steps, length]];
    return Array.from({ length: steps + 1 }, (_, k) => {
        const next = Math.max(set.findIndex(([step]) => step >= k), 1);
        const [[before, from], [after, to]] = [set[next - 1], set[next]];
        const at = from + (to - from) * (k - before) / (after - before || 1);
        let i = 1;
        while (i < line.length - 1 && along[i] < at) i++;
        return add(line[i - 1], minus(line[i], line[i - 1]), Math.min((at - along[i - 1]) / (along[i] - along[i - 1] || 1), 1));
    });
}
// The same places without bends shorter than about so many of them, and the same ends.
function smoothed(places, reach) {
    const last = places.length - 1;
    // Beyond an end, it carries on as it would turned round.
    const at = i => i < 0 ? minus(add(places[0], places[0]), places[Math.min(-i, last)])
        : i > last ? minus(add(places[last], places[last]), places[Math.max(2 * last - i, 0)]) : places[i];
    const weights = Array.from({ length: 2 * reach + 1 }, (_, k) => Math.exp(-2 * ((k - reach) / reach) ** 2));
    const total = weights.reduce((a, b) => a + b);
    return places.map((_, i) => weights.reduce((sum, weight, k) => add(sum, at(i + k - reach), weight / total), [0, 0]));
}

// The tightest a curve from a to c, bent towards b, gets: its radius.
function tightest(a, b, c) {
    const [out, back] = [minus(b, a), minus(c, b)];
    const bend = 4 * Math.abs(cross(out, back));
    let least = Infinity;
    for (let k = 0; bend && k <= 8; k++) {
        least = Math.min(least, (2 * Math.hypot(...add([out[0] * (1 - k / 8), out[1] * (1 - k / 8)], back, k / 8))) ** 3 / bend);
    }
    return least;
}

// The middle of a curve from a to c, bent towards b.
const middleOfCurve = (a, b, c) => middle(middle(a, b), middle(b, c));

// A smooth line towards some places in turn, from one end to the other, in as few curves as will
// do: its stops (see lineThrough). It's straight for half the way to the first and from the last.
// through has which of the places it has a stop at the middle of the curve for: see middleOfCurve.
function curvesTowards(start, between, end, radius, through = []) {
    const ends = [middle(start, between[0]), middle(between[between.length - 1], end)];
    const knots = [start, ends[0]];
    const places = [middle(start, ends[0])]; // what each stretch bends towards
    const kept = new Set(); // the knots that have to be stops
    between.forEach((place, i) => {
        const [here, next] = [knots[knots.length - 1], i < between.length - 1 ? middle(place, between[i + 1]) : ends[1]];
        if (through.includes(i)) {
            kept.add(knots.length);
            knots.push(middleOfCurve(here, place, next));
            places.push(middle(here, place), middle(place, next));
        } else {
            places.push(place);
        }
        knots.push(next);
    });
    knots.push(end);
    places.push(middle(ends[1], end));
    const onCurve = (a, b, c, t) => add(add([a[0] * (1 - t) ** 2, a[1] * (1 - t) ** 2], b, 2 * t * (1 - t)), c, t ** 2);
    // One curve, or a straight, for the stretches from one knot to another, or null.
    const asOne = (i, j) => {
        const [a, c] = [knots[i], knots[j]];
        const [u, v] = [unit(minus(places[i], a)), unit(minus(c, places[j - 1]))];
        const turned = Math.atan2(cross(u, v), dot(u, v));
        const inner = knots.slice(i + 1, j);
        const chord = unit(minus(c, a));
        if (Math.abs(turned) < STRAIGHT_RAD && Math.abs(cross(u, chord)) < STRAIGHT_RAD
            && inner.every(p => Math.abs(cross(chord, minus(p, a))) < 1)) return { point: c, bend: null };
        if (j === i + 1) return { point: c, bend: places[i] };
        const far = cross(minus(c, a), v) / cross(u, v);
        const back = cross(u, minus(c, a)) / cross(u, v);
        if (Math.abs(turned) > MERGE_TURN_RAD || !(far > 0 && back > 0)) return null;
        const b = add(a, u, far);
        const least = Math.min(...inner.map((_, k) => tightest(knots[i + k], places[i + k], knots[i + k + 1])), radius);
        if (tightest(a, b, c) < 0.97 * least) return null;
        const curve = Array.from({ length: 33 }, (_, k) => onCurve(a, b, c, k / 32));
        const off = p => curve.slice(1).reduce((best, q, k) => {
            const along = minus(q, curve[k]);
            const t = Math.min(Math.max(dot(minus(p, curve[k]), along) / (dot(along, along) || 1), 0), 1);
            return Math.min(best, Math.hypot(...minus(p, add(curve[k], along, t))));
        }, Infinity);
        return inner.every(p => off(p) < MERGE_OFF_M) ? { point: c, bend: b } : null;
    };
    const stops = [{ point: start, bend: null }];
    for (let i = 0; i < knots.length - 1;) {
        let [j, best] = [i + 1, asOne(i, i + 1)];
        for (let k = i + 2, missed = 0; k < knots.length && missed < 3 && !kept.has(k - 1); k++) {
            const one = asOne(i, k);
            if (one) [j, best, missed] = [k, one, 0];
            else missed++;
        }
        stops.push(best);
        i = j;
    }
    return stops;
}

// How far along a line the nearest place on it to another is, in metres, looking at its stretches
// within reach of one of them.
function alongNear(line, place, about, reach) {
    const along = distancesAlong(line, apart);
    let best = { off: Infinity };
    for (let i = Math.max(about - reach, 1); i <= Math.min(about + reach, line.length - 1); i++) {
        const way = minus(line[i], line[i - 1]);
        const share = Math.min(Math.max(dot(minus(place, line[i - 1]), way) / (dot(way, way) || 1), 0), 1);
        const off = apart(place, add(line[i - 1], way, share));
        if (off < best.off) best = { off, at: along[i - 1] + share * (along[i] - along[i - 1]) };
    }
    return best.at;
}
// Moves points so that the curves towards them go exactly through stations, each { i: which point
// it's the middle of the curve for, station }, with the points nearby moving too.
function nudge(points, stations) {
    for (let tries = 0; tries < NUDGES; tries++) {
        for (const { i, station } of stations) {
            const [before, here, after] = points.slice(i - 1, i + 2);
            const off = minus(station, middleOfCurve(middle(before, here), here, middle(here, after)));
            for (let k = 1 - NUDGE_STEPS; k < NUDGE_STEPS; k++) {
                const share = Math.abs(k) / NUDGE_STEPS;
                points[i + k] = add(points[i + k], off, (1 - share) ** 2 * (1 + 2 * share));
            }
        }
    }
}

// ---------------------------------------------------------------- finding the way
// How many metres a step along a line is. It and a place to the side are such that turning by one is
// a curve of twice the radius.
const stepFor = (radius, stray) =>
    Math.max(Math.min(MAX_STEP_M, Math.sqrt(radius * stray / 20)), Math.sqrt(radius * stray / 50));

// The best way for a stretch of a line, as stops, or null if it's too short to change. line is its
// points, ways the directions it has to go at each end, or null for any, and through where it has to
// go on the way, going any way there, as { at: how far along it is, place }. They're all on the plane.
async function bestWay(line, ways, through, { radius, grade, stray, survey, pause }) {
    const long = distancesAlong(line, apart).pop();
    const wanted = stepFor(radius, stray);
    const steps = Math.round(long / wanted);
    if (steps < MIN_STEPS) return null;
    const was = spaced(line, steps);
    // The line it's measured from: smooth enough for places to the side not to cross inside its bends,
    // or nearly.
    const turns = (places, i) => {
        if (!i || i === steps) return 0;
        const [a, b] = [minus(places[i], places[i - 1]), minus(places[i + 1], places[i])];
        return Math.atan2(cross(a, b), dot(a, b)) / Math.hypot(...a);
    };
    const driftOf = places => Math.max(...places.map((p, i) => apart(p, was[i])));
    // Smoothing a loop can turn its ends too far from the way they have to go to get back to it.
    const isAstray = places => [[0, 1], [steps - 1, steps]].some(([a, b], k) =>
        ways[k] && dot(ways[k], unit(minus(places[b], places[a]))) < Math.cos(ASTRAY_RAD));
    let base = was;
    let drift = 0;
    for (let reach = Math.max(stray, radius) / wanted; Math.max(...base.map((_, i) => Math.abs(turns(base, i)))) * stray > 0.6; reach *= 1.3) {
        let smoother = smoothed(was, Math.max(Math.round(Math.min(reach, steps / 2)), 1));
        const isTooSmooth = isAstray(smoother);
        if (isTooSmooth && base !== was) break;
        for (let less = Math.min(reach, steps / 2) / 1.3; less >= 1 && isAstray(smoother); less /= 1.3) smoother = smoothed(was, Math.round(less));
        const further = driftOf(smoother);
        if (base !== was && further > 0.7 * stray) break;
        [base, drift] = [smoother, further];
        if (isTooSmooth || reach > steps / 2) break;
    }
    if (through.length) {
        // So that there are places straight out to the side to each it has to go through.
        const reach = Math.ceil((stray + drift) / wanted);
        base = spaced(base, steps, through.map(({ at, place: station }) => alongNear(base, station, Math.round(at / long * steps), reach)));
    }
    const step = distancesAlong(base, apart).pop() / steps;
    const aside = step ** 2 / (2 * radius);
    const sides = Math.ceil((stray + drift) / aside);
    const across = 2 * sides + 1;
    if (across * (steps + 1) > MAX_CELLS) throw new NoWayError("That's too much ground to look at. Try staying closer to the line, or splitting it.");
    const steepest = Math.max(Math.floor(step / aside), 1); // 45 degrees from the way it was going
    const slopes = 2 * steepest + 1;
    const along = base.map((_, i) => unit(minus(base[Math.min(i + 1, steps)], base[Math.max(i - 1, 0)])));
    const left = along.map(([x, y]) => [-y, x]);
    // How much the line it's measured from turns to the left at each step, per metre.
    const turning = base.map((_, i) => turns(base, i));
    const place = (i, j) => add(base[i], left[i], (j - sides) * aside);
    const cell = (i, j) => i * across + j;
    const places = base.flatMap((_, i) => Array.from({ length: across }, (__, j) => place(i, j)));
    // And halfway to each next step, which could be in a gully.
    const half = base.slice(1).flatMap((_, i) => Array.from({ length: across }, (__, j) => middle(place(i, j), place(i + 1, j))));
    const count = places.length;
    const { heights, isWater } = await survey([...places, ...half]);
    const halfway = (i, j, slope) => count + cell(i, j + (slope >> 1));

    // Where it can't go: too far away, or where the ways to the side cross, inside a bend.
    const window = Math.ceil(2 * stray / step);
    const reach = Math.hypot(stray, step / 2); // from the nearest of the places along it, for stray from the line
    const tooFar = Uint8Array.from(places, (p, at) => {
        const [i, j] = [Math.floor(at / across), at % across];
        if (!i || i === steps) return j === sides ? 0 : 1;
        if (1 - (j - sides) * aside * turning[i] < SHORTEST) return 1;
        for (let k = Math.max(i - window, 0); k <= Math.min(i + window, steps); k++) {
            if (Math.hypot(p[0] - was[k][0], p[1] - was[k][1]) <= reach) return 0;
        }
        return 1;
    });
    // The places on the grid nearest where it has to go through, as the steps they're at and how far
    // to the side: it can't go anywhere else at those.
    const stations = through.map(({ at, place: station }) => {
        let best = { off: Infinity };
        const about = Math.round(at / long * steps);
        for (let i = Math.max(about - window, NUDGE_STEPS); i <= Math.min(about + window, steps - NUDGE_STEPS); i++) {
            for (let j = 0; j < across; j++) {
                const off = apart(place(i, j), station);
                if (off < best.off) best = { off, i, j, station };
            }
        }
        return best;
    });
    if (stations.some(({ off, i }, k) => off > step || (k && i - stations[k - 1].i < NUDGE_STEPS))) return null;
    for (const { i, j } of stations) {
        for (let other = 0; other < across; other++) tooFar[cell(i, other)] = other === j ? 0 : 1;
    }
    const pins = stations.map(({ i }) => 2 * i); // with the heights halfway too
    const furthest = Math.max(0, ...stations.map(({ j }) => Math.abs(j - sides))) + steepest;
    // Inside a bend, steps are shorter than along the middle.
    const shorter = (i, j) => Math.max(1 - (j - sides) * aside * turning[i], SHORTEST);
    const metresOf = (i, j, slope) => step * Math.sqrt(shorter(i, j) ** 2 + (slope * aside / step) ** 2);
    const bendCost = (i, j, change) => {
        const scale = shorter(i, j);
        const tight = Math.abs(turning[i] / scale + change * aside / (step * scale) ** 2) * radius;
        return step * (BENDING * tight ** 2 + TOO_TIGHT * Math.max(tight - 1.05, 0) ** 2);
    };
    // Each of those, as they're wanted over and over: for each place, by how much it turns.
    const turnings = 2 * BENDS + 1;
    const bendCosts = new Float64Array(count * turnings);
    for (let at = 0; at < bendCosts.length; at++) {
        const on = Math.floor(at / turnings);
        bendCosts[at] = bendCost(Math.floor(on / across), on % across, at % turnings - BENDS);
    }
    // At an end that has to go a way, it goes the nearest to that there is.
    const endCost = change => Math.abs(change) <= 0.5 ? 0 : 1e6 * Math.abs(change);
    // The slopes it starts and ends with, if it has to go a way.
    const slopeOf = (way, i) => way && Math.min(Math.max(
        dot(way, along[i]) > 0 ? cross(along[i], way) / dot(way, along[i]) * step / aside : 0, -steepest), steepest);
    const [firstSlope, lastSlope] = [slopeOf(ways[0], 0), slopeOf(ways[1], steps)];

    // The cheapest way across the grid, for a track at some height at each step, or just for the
    // ground not to be steep: where it is at each step. within is how many places to the side it can go.
    const cheapest = (track, within, tooSteep = 0) => {
        const isOut = tooFar.map((out, at) => out || (Math.abs(at % across - sides) > within ? 1 : 0));
        const states = across * slopes;
        let costs = new Float64Array(states).fill(Infinity);
        const from = [];
        // track has the heights halfway too.
        const off = Float64Array.from(heights, (h, at) => !track ? (isWater[at] ? WATER : 0)
            : costOff(h, isWater[at], track[at < count ? 2 * Math.floor(at / across) : 2 * Math.floor((at - count) / across) + 1]));
        const edge = (i, j, slope) => {
            const a = cell(i, j), b = cell(i + 1, j + slope), between = halfway(i, j, slope);
            const length = metresOf(i, j, slope);
            const steep = track ? 0 : tooSteep * Math.max((Math.abs(heights[between] - heights[a]) + Math.abs(heights[b] - heights[between])) / length - grade, 0);
            return length * (1 + steep + (off[a] + 2 * off[between] + off[b]) / 4);
        };
        for (let s = -steepest; s <= steepest; s++) {
            const j = sides + s;
            if (j < 0 || j >= across || isOut[cell(1, j)]) continue;
            costs[j * slopes + s + steepest] = edge(0, sides, s) + (firstSlope === null ? 0 : endCost(s - firstSlope));
        }
        for (let i = 1; i < steps; i++) {
            const now = new Float64Array(states).fill(Infinity);
            const before = new Int8Array(states);
            for (let j = 0; j < across; j++) {
                if (isOut[cell(i, j)]) continue;
                const bends = cell(i, j) * turnings + BENDS; // where it is for none
                for (let s = -steepest; s <= steepest; s++) {
                    const to = j + s;
                    if (to < 0 || to >= across || isOut[cell(i + 1, to)]) continue;
                    let best = Infinity;
                    let change = 0;
                    for (let c = -BENDS; c <= BENDS; c++) {
                        const old = s - c + steepest;
                        if (old < 0 || old >= slopes) continue;
                        const cost = costs[j * slopes + old] + bendCosts[bends + c];
                        if (cost < best) [best, change] = [cost, c];
                    }
                    if (best === Infinity) continue;
                    now[to * slopes + s + steepest] = best + edge(i, j, s);
                    before[to * slopes + s + steepest] = change;
                }
            }
            costs = now;
            from.push(before);
        }
        let end = 0;
        let least = Infinity;
        for (let s = 0; s < slopes; s++) {
            const at = sides * slopes + s;
            const cost = costs[at] + (lastSlope === null ? 0 : endCost(lastSlope - (s - steepest)));
            if (cost < least) [least, end] = [cost, s - steepest];
        }
        if (least === Infinity) return null;
        const way = [sides];
        for (let i = steps, j = sides, s = end; i > 0; i--) {
            const change = i > 1 ? from[i - 2][j * slopes + s + steepest] : 0;
            j -= s;
            s -= change;
            way.push(j);
        }
        return way.reverse();
    };
    // The best height for a track along a way, and what it costs in all.
    const withTrack = way => {
        const lengths = way.slice(1).flatMap((j, i) => new Array(2).fill(metresOf(i, way[i], j - way[i]) / 2));
        const cells = way.flatMap((j, i) => i ? [halfway(i - 1, way[i - 1], j - way[i - 1]), cell(i, j)] : [cell(i, j)]);
        const [ground, water] = [cells.map(at => heights[at]), cells.map(at => isWater[at])];
        const track = trackHeights(ground, water, lengths, grade, pins);
        const off = ground.map((h, i) => costOff(h, water[i], track[i]));
        const cost = lengths.reduce((sum, length, i) => sum + length * (1 + (off[i] + off[i + 1]) / 2), 0)
            + way.slice(1, -1).reduce((sum, j, i) => sum + bendCost(i + 1, j, way[i + 2] - 2 * j + way[i]), 0)
            + OFF_GROUND_WAY * offAtPins(ground, track, pins);
        return { way, track, cost };
    };
    const improved = async (start, within) => {
        let now = start;
        for (let tries = 0; tries < MAX_TRIES; tries++) {
            await pause();
            const way = cheapest(now.track, within);
            const next = way && withTrack(way);
            if (!next || next.cost >= now.cost * 0.999) break;
            now = next;
        }
        return now;
    };
    // From several ways to start with, as each can lead somewhere different: straight along, for a
    // track straight from one end's height to the other's, and over the gentlest ground. First
    // staying near, then further away, as what's best near the line is a good start for that.
    const [first, last] = [heights[cell(0, sides)], heights[cell(steps, sides)]];
    const ramp = Array.from({ length: 2 * steps + 1 }, (_, i) => first + (last - first) * i / (2 * steps));
    let best = withTrack(base.map(() => sides));
    if (ways.some(Boolean) || stations.length) best.cost = Infinity; // it may not go the way it has to
    for (const share of NEARER) {
        const within = Math.max(Math.ceil(sides * share), stations.length ? furthest : 0);
        const starts = [() => best, () => cheapest(ramp, within), ...TOO_STEEP.map(tooSteep => () => cheapest(null, within, tooSteep))];
        for (const start of starts) {
            await pause();
            const from = start();
            if (!from) continue;
            const found = await improved(from.way ? from : withTrack(from), within);
            if (found.cost < best.cost) best = found;
        }
    }
    if (best.cost === Infinity) return null;
    // Its ends go exactly the way they have to, easing into that.
    const ease = (slope, k) => (k < EASE_STEPS ? slope * k * (1 - k / EASE_STEPS) ** 2 : 0);
    const { way } = best;
    const firstOff = firstSlope === null ? 0 : firstSlope - (way[1] - way[0]);
    const lastOff = lastSlope === null ? 0 : lastSlope - (way[steps] - way[steps - 1]);
    const points = way.map((j, i) => place(i, j + ease(firstOff, i) - ease(lastOff, steps - i)));
    points[0] = line[0];
    points[steps] = line[line.length - 1];
    nudge(points, stations);
    if (ways[0]) points[1] = add(points[0], ways[0], apart(points[0], points[1]));
    if (ways[1]) points[steps - 1] = add(points[steps], ways[1], -apart(points[steps - 1], points[steps]));
    return curvesTowards(points[0], points.slice(1, -1), points[steps], radius, stations.map(({ i }) => i - 1));
}

// ------------------------------------------------------------------ for a whole line
// What a line (its coordinates) would take to build: { cost, length, off: how far off the ground it
// has to be at its ends or fixed places, the metres of it that are deep, high and water, and structures:
// see structuresAlong }.
async function assess(line, grade, survey, fixed = []) {
    const { places, spacing, length } = placesAlong(line, ASSESS_M);
    const ground = await survey(places);
    const { heights, isWater } = ground;
    const { track, off } = trackAlong(ground, spacing, grade, fixed);
    const metresWhere = test => heights.reduce((sum, h, i) => sum + (test(h, i) ? (i && i < heights.length - 1 ? spacing : spacing / 2) : 0), 0);
    return {
        length,
        off,
        cost: metresWhere(() => true) + heights.reduce((sum, h, i) => sum + spacing * costOff(h, isWater[i], track[i]), 0),
        deep: metresWhere((h, i) => !isWater[i] && track[i] - h < LOWEST.height),
        high: metresWhere((h, i) => !isWater[i] && track[i] - h > HIGHEST.height),
        water: metresWhere((_, i) => isWater[i]),
        structures: structuresAlong(ground, track, spacing),
    };
}

// The line with an easier way found for it: { stops, before, after: see assess, parts: its stops split
// where it goes into a tunnel, onto a bridge and so on (see partsOf), partsNow: the same for the line as
// it was, tightest: the radius of its tightest curve }. stops are the line's own, and fixed the places on it that can't
// move, as metres along it. It goes the way it did through those, but for the ones in stations, which
// it can go through any way, without a corner, if there's room. joins says whether each end meets
// another line, so has to go the way it did. A loop has no corner where its ends meet. pause() is
// waited for every so often, for the page to keep up. Throws a NoWayError if it can't.
export async function fitToTerrain(stops, { fixed = [], stations = [], joins = [false, false], radius, grade, stray, survey, pause = async () => {} }) {
    const line = lineThrough(stops);
    const lats = line.map(([, lat]) => lat);
    const origin = [line[0][0], (Math.min(...lats) + Math.max(...lats)) / 2];
    const eastScale = metres(origin, [origin[0] + 1, origin[1]])[0];
    const flat = ([lng, lat]) => [(lng - origin[0]) * eastScale, (lat - origin[1]) * METRES_PER_DEG];
    const back = ([x, y]) => [origin[0] + x / eastScale, origin[1] + y / METRES_PER_DEG];
    const along = distancesAlong(line);
    const length = along[along.length - 1];
    if (length > MAX_LENGTH_M) throw new NoWayError("This line is too long to do at once. Split it first.");

    // Each stretch between places it has to go the same way at, and the others along it. Those too near
    // one of them to turn are the same.
    const between = fixed.filter(at => at > 1 && at < length - 1).sort((a, b) => a - b);
    const cuts = [0, ...between.filter(at => !stations.includes(at)), length];
    const room = (NUDGE_STEPS + 1) * stepFor(radius, stray);
    const free = [];
    for (const at of between.filter(one => stations.includes(one))) {
        if ([...cuts, ...free].every(other => Math.abs(other - at) >= room)) free.push(at);
        else cuts.push(at);
    }
    cuts.sort((a, b) => a - b);
    const pointAt = at => {
        const i = Math.max(along.findIndex((m, k) => k && m >= at), 1);
        const on = line.find((_, k) => Math.abs(along[k] - at) < 0.5); // exactly, for what's joined to it
        return on || round(line[i - 1].map((v, axis) => v + (line[i][axis] - v) * (at - along[i - 1]) / (along[i] - along[i - 1])));
    };
    // The way it goes at a place: what's between those a little before and after.
    const wayAt = at => unit(minus(flat(pointAt(Math.min(at + 10, length))), flat(pointAt(Math.max(at - 10, 0)))));
    // Where a loop starts and ends, it goes one way through both, unless it doubles back there, or has
    // a corner where it meets another line.
    const angle = isLoop(stops) ? loopAngle(stops) : Infinity;
    const closing = isSmoothAngle(angle) || (isCorner(angle) && !joins.some(Boolean)) ? unit(add(wayAt(0), wayAt(length))) : null;
    const out = [{ point: line[0], bend: null }];
    let changed = false;
    // Adds the best way from one place along it to another, through others.
    const fit = async (from, to, through) => {
        const points = [pointAt(from), ...line.filter((_, i) => along[i] > from + 0.5 && along[i] < to - 0.5), pointAt(to)];
        const ways = [[from, from > 0 || joins[0]], [to, to < length || joins[1]]]
            .map(([at, isSet]) => (at === 0 || at === length) && closing ? closing : isSet ? wayAt(at) : null);
        let found = null;
        try {
            found = await bestWay(points.map(flat), ways, through.map(at => ({ at: at - from, place: flat(pointAt(at)) })),
                { radius, grade, stray, pause, survey: places => survey(places.map(back)) });
        } catch (err) {
            if (!(err instanceof NoWayError) || !through.length) throw err;
        }
        if (!found && through.length) {
            // Too much at once, or no way through them all: in two, going the way it did at one of them.
            const half = through.length >> 1;
            await fit(from, through[half], through.slice(0, half));
            await fit(through[half], to, through.slice(half + 1));
            return;
        }
        changed ||= Boolean(found);
        // It stays as it is if there's none.
        if (!found) out.push(...points.slice(1).map(point => ({ point, bend: null })));
        else out.push(...found.slice(1).map(({ point, bend }, i, all) => ({
            point: i === all.length - 1 ? points[points.length - 1] : round(back(point)), bend: bend && round(back(bend)),
        })));
    };
    for (let k = 1; k < cuts.length; k++) {
        const [from, to] = [cuts[k - 1], cuts[k]];
        await fit(from, to, free.filter(at => at > from && at < to));
    }
    if (!changed) throw new NoWayError("This line is too short to find another way for, or has too many places on it that can't move.");
    const fitted = lineThrough(out);
    const stillAt = fixed.map(at => nearestOnLine(pointAt(at), fitted).along);
    const [before, after] = [await assess(line, grade, survey, fixed), await assess(fitted, grade, survey, stillAt)];
    const bends = out.flatMap(({ point, bend }, i) => i && bend ? [tightest(flat(out[i - 1].point), flat(bend), flat(point))] : []);
    return {
        stops: out, before, after, tightest: Math.min(...bends, Infinity),
        parts: partsOf(out, after.structures), partsNow: partsOf(stops, before.structures),
    };
}
