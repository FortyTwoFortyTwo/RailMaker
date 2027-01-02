// Where a line goes into a tunnel, onto a bridge and so on, and splitting it there.

import "./_page.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const js = "../../static/public/js/editing";
const { IN_ORDER, structureAt } = await import(`${js}/structures.js`);
const { fitToTerrain, smoothedTrack, structuresAlong } = await import(`${js}/terrain-route.js`);
const { lineThrough, splitAlong } = await import(`${js}/curves.js`);
const { distancesAlong, isAt, nearestOnLine } = await import(`${js}/geometry.js`);

const lengthOf = line => distancesAlong(line).pop();
const SPACING = 50;
// The structures of a track at 0 m, given the ground at places this far apart, and which are in water.
const along = (heights, water = []) => structuresAlong(
    { heights, isWater: heights.map((_, i) => water.includes(i)) }, heights.map(() => 0), SPACING)
    .map(({ struct, from, to }) => [struct, from, to]);
const times = (n, height) => new Array(n).fill(height);

test("a track is in or on the furthest from the ground that it's past", () => {
    assert.deepEqual([-16, -15, -4, -3, 0, 3, 4, 15, 16].map(height => structureAt(height, false)),
        ["tunnel", "cutting", "cutting", null, null, null, "embankment", "embankment", "viaduct"]);
    assert.deepEqual([-16, -4, 0, 16].map(height => structureAt(height, true)), ["tunnel", "bridge", "bridge", "bridge"]);
    assert.deepEqual(IN_ORDER, ["tunnel", "cutting", null, "embankment", "viaduct", "bridge"]);
});

test("structures follow each other along the whole line", () => {
    assert.deepEqual(along([...times(4, 0), ...times(4, 5), ...times(4, 20), ...times(4, 0), ...times(4, -20)]), [
        [null, 0, 175], ["cutting", 175, 375], ["tunnel", 375, 575], [null, 575, 775], ["viaduct", 775, 950],
    ]);
});

test("short ones are the same as what's beside them, but for bridges", () => {
    assert.deepEqual(along([...times(6, 0), 5, ...times(6, 0)]), [[null, 0, 600]]);
    assert.deepEqual(along(times(9, 0), [4]), [[null, 0, 175], ["bridge", 175, 225], [null, 225, 400]]);
});

test("a bridge that's part of a viaduct is the same one", () => {
    assert.deepEqual(along([...times(4, 0), ...times(6, -20), ...times(4, 0)], [6]),
        [[null, 0, 175], ["viaduct", 175, 475], [null, 475, 650]]);
});

const CURVED = [
    { point: [-2, 52], bend: null }, { point: [-1.95, 52.01], bend: [-1.975, 52.012] },
    { point: [-1.9, 52], bend: [-1.925, 52.008] },
];

test("splitting along a curve leaves it the same shape", () => {
    const whole = lineThrough(CURVED);
    for (const at of [500, 2000, 5000]) {
        const halves = splitAlong(CURVED, at);
        const [first, second] = halves.map(lineThrough);
        assert.ok(isAt(first[first.length - 1], second[0]));
        assert.ok(Math.abs(lengthOf(first) - at) < 1);
        assert.ok(Math.abs(lengthOf(first) + lengthOf(second) - lengthOf(whole)) < 1);
        for (const point of [...first, ...second]) assert.ok(nearestOnLine(point, whole).distance < 1);
    }
});

test("splitting near a stop is at it, and near an end isn't done", () => {
    const toStop = lengthOf(lineThrough(CURVED.slice(0, 2)));
    for (const off of [-5, 5]) assert.deepEqual(splitAlong(CURVED, toStop + off)[0], CURVED.slice(0, 2));
    assert.equal(splitAlong(CURVED, 5), null);
    assert.equal(splitAlong(CURVED, lengthOf(lineThrough(CURVED)) - 5), null);
});

test("a smoothed track has no corners, isn't steeper, and keeps its ends and what's fixed", () => {
    const track = Array.from({ length: 101 }, (_, i) => Math.abs(i - 30) * SPACING / 40);
    const smooth = smoothedTrack(track, SPACING, [3000]);
    const steepest = heights => Math.max(...Array.from(heights).slice(1).map((h, i) => Math.abs(h - heights[i]) / SPACING));
    const sharpest = heights => Math.max(...Array.from(heights).slice(2).map((h, i) => Math.abs(h - 2 * heights[i + 1] + heights[i])));
    assert.ok(steepest(smooth) <= steepest(track) + 1e-9);
    assert.ok(sharpest(smooth) < sharpest(track) / 5);
    for (const i of [0, 60, 100]) assert.ok(Math.abs(smooth[i] - track[i]) < 1e-9);
});

test("a fitted line's parts join up, and are all of it", async () => {
    const hill = ([lng]) => 50 + 120 * Math.exp(-(((lng + 1.965) / 0.006) ** 2));
    const survey = async places => ({ heights: places.map(hill), isWater: places.map(() => false) });
    const { stops, parts } = await fitToTerrain(CURVED, { radius: 420, grade: 0.01, stray: 300, survey });
    assert.ok(parts.some(({ struct }) => struct === "tunnel"));
    parts.slice(1).forEach((part, i) => {
        assert.ok(isAt(parts[i].stops.at(-1).point, part.stops[0].point));
        assert.notEqual(parts[i].struct, part.struct);
    });
    const total = parts.reduce((sum, part) => sum + lengthOf(lineThrough(part.stops)), 0);
    assert.ok(Math.abs(total - lengthOf(lineThrough(stops))) < 1);
});
