// The colours and names lines have outside the map, and the order of the legend.

import { categories } from "./_page.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

const js = "../../static/public/js";
const { colourOfValue, railwayColourings } = await import(`${js}/railways/railway-style.js`);
const { stretchesAlong } = await import(`${js}/editing/profile.js`);

test("the colour of a value, a band, a number between two, and none", () => {
    const missing = ["Not recorded", "#a0a0a0"];
    const values = { missing, values: [{ value: "a", label: "A", colour: "#111111" }] };
    assert.equal(colourOfValue(values, "a").colour, "#111111");
    for (const none of [null, undefined, "b"]) assert.deepEqual(colourOfValue(values, none), { label: missing[0], colour: missing[1] });
    const steps = { missing, steps: [{ from: 1, label: "1", colour: "#111111" }, { from: 3, label: "3+", colour: "#333333" }] };
    assert.deepEqual([0, 1, 2, 3, 9].map(n => colourOfValue(steps, n).label), ["1", "1", "1", "3+", "3+"]);
    const stops = { missing, unit: "mph", stops: [[0, "#000000"], [100, "#6400c8"]] };
    assert.deepEqual(colourOfValue(stops, 50), { colour: "rgb(50, 0, 100)", label: "50 mph" });
    assert.equal(colourOfValue(stops, 0).colour, "#000000");
    assert.equal(colourOfValue(stops, 250).colour, "#6400c8");
});

test("lines without a value are last in the legend, or after the value they're put after", () => {
    const rows = c => railwayColourings({ c: { missing: ["None", "#a0a0a0"], ...c } }).c.rows.map(({ key }) => key);
    const values = ["a", "b"].map(value => ({ value, label: value, colour: "#111111" }));
    assert.deepEqual(rows({ values }), ["a", "b", ""]);
    assert.deepEqual(rows({ values, missing_after: "a" }), ["a", "", "b"]);
    const { values: structs, missing, missing_after: after } = categories.struct;
    const names = structs.map(({ value }) => value);
    assert.equal(rows({ values: structs, missing, missing_after: after }).indexOf(""), names.indexOf(after) + 1);
});

test("what each stretch of the way along some lines is", () => {
    const [a, b, c] = [[-2, 52], [-1.99, 52], [-1.98, 52]];
    const [one, two] = [{ name: "one" }, { name: "two" }];
    const names = stretches => stretches.map(({ properties }) => properties.name);
    const kinds = [[{ properties: one }], [{ properties: two }]];
    assert.deepEqual(names(stretchesAlong([a, b, c], [[a, b], [c, b]], kinds)), ["one", "two"]);
    assert.deepEqual(names(stretchesAlong([c, b, a], [[a, b], [c, b]], kinds)), ["two", "one"]);
    // One line in parts, which can be shown the other way round.
    const line = [a, c];
    const parts = [{ length: 400, properties: one }, { length: 970, properties: two }];
    assert.deepEqual(stretchesAlong(line, [line], [parts]).map(({ to }) => to), [400, Infinity]);
    assert.deepEqual(stretchesAlong([c, a], [line], [parts]).map(({ to }) => to), [970, Infinity]);
});
