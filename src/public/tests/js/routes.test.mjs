// Lines that are parts of one route.

import "./_page.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const js = "../../static/public/js/editing";
const { asOneLine, nextOffGround } = await import(`${js}/routes.js`);
const { lineThrough, reversed, splitAlong } = await import(`${js}/curves.js`);

const at = x => [x / 100, 52];
const line = (struct, ...points) => ({ struct, stops: points.map(point => ({ point, bend: null })) });
const points = stops => stops && stops.map(({ point }) => point);

test("lines end to end are one, whichever way each goes, the way the first does", () => {
    const [a, b, c] = [line(null, at(1), at(2)), line("tunnel", at(3), at(2)), line(null, at(3), at(4))];
    assert.deepEqual(points(asOneLine([a, b, c])), [1, 2, 3, 4].map(at));
    assert.deepEqual(points(asOneLine([c, a, b])), [1, 2, 3, 4].map(at));
    assert.deepEqual(points(asOneLine([b, a, c])), [4, 3, 2, 1].map(at));
});

test("a curve that was split is the same one again", () => {
    const stops = [{ point: [-2, 52], bend: null }, { point: [-1.9, 52], bend: [-1.95, 52.02] }];
    const [first, second] = splitAlong(stops, 3000);
    const one = asOneLine([{ stops: first }, { stops: reversed(second) }]);
    assert.deepEqual(points(one), [stops[0].point, second[0].point, stops[1].point]);
    assert.deepEqual(lineThrough(one), [...lineThrough(first), ...lineThrough(second).slice(1)]);
});

test("lines that are apart, or branch, aren't one", () => {
    const a = line(null, at(1), at(2));
    assert.equal(asOneLine([a, line(null, at(3), at(4))]), null);
    assert.equal(asOneLine([a, line(null, at(2), at(3)), line(null, at(2), [0.03, 52.01])]), null);
    const loop = [line(null, at(5), at(6)), line(null, at(6), [0.055, 52.01]), line(null, [0.055, 52.01], at(5))];
    assert.equal(asOneLine([a, ...loop]), null);
});

test("a loop is one that starts on the ground", () => {
    const top = [0.015, 52.01];
    const loop = [line("tunnel", at(1), at(2)), line(null, at(2), top), line("viaduct", top, at(1))];
    assert.deepEqual(points(asOneLine(loop)), [at(2), top, at(1), at(2)]);
});

test("a route carries on from where it's off the ground", () => {
    const [a, b, c, d] = [line(null, at(1), at(2)), line("tunnel", at(2), at(3)), line(null, at(3), at(4)), line(null, at(4), at(5))];
    assert.deepEqual(nextOffGround([b], [a, c, d]), [a, c]);
    assert.deepEqual(nextOffGround([a, b, c], [d]), []); // on the ground there
    const back = line(null, at(3), [0.021, 52.0001]); // which a train can't turn back onto
    assert.deepEqual(nextOffGround([b], [back]), []);
    const branch = line(null, at(3), [0.04, 52.002]);
    assert.deepEqual(nextOffGround([b], [c, branch]), []); // it could be either
});
