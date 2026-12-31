// How far places are from the nearest of the stations shown, and the areas' colours for it:
// green close to a station, through yellow to red far from any, light where there's little
// in the area and strong where there's a lot.

import { shownStations } from "./railways.js";

// ---------------------------------------------------------------- distances
// Places are { x, y } in Web Mercator, 0-1 across the world and down it.
export const placeAt = (lng, lat) => ({
    x: lng / 360 + 0.5,
    y: 0.5 - Math.asinh(Math.tan(lat * Math.PI / 180)) / (2 * Math.PI),
});

// The place at a British National Grid easting and northing: bng_to_mercator in
// map_data/tiles.py, which explains it.
export function placeAtGrid(easting, northing) {
    const { sin, cos, tan, sqrt, atan2, hypot } = Math;
    const rad = Math.PI / 180;
    let a = 6377563.396, b = 6356256.909;
    const f0 = 0.9996012717, lat0 = 49 * rad, lon0 = -2 * rad, e0 = 400000, n0 = -100000;
    let e2 = 1 - (b / a) ** 2;
    const n = (a - b) / (a + b);
    const meridian = lat => {
        const d = lat - lat0, s = lat + lat0;
        return b * f0 * ((1 + n + 5 / 4 * n ** 2 + 5 / 4 * n ** 3) * d
            - (3 * n + 3 * n ** 2 + 21 / 8 * n ** 3) * sin(d) * cos(s)
            + (15 / 8 * n ** 2 + 15 / 8 * n ** 3) * sin(2 * d) * cos(2 * s)
            - 35 / 24 * n ** 3 * sin(3 * d) * cos(3 * s));
    };
    let lat = lat0 + (northing - n0) / (a * f0);
    for (let i = 0; i < 6; i++) lat += (northing - n0 - meridian(lat)) / (a * f0);
    const t2 = tan(lat) ** 2;
    let nu = a * f0 / sqrt(1 - e2 * sin(lat) ** 2);
    const rho = a * f0 * (1 - e2) / (1 - e2 * sin(lat) ** 2) ** 1.5;
    const eta2 = nu / rho - 1;
    const d = easting - e0;
    const phi = lat - tan(lat) / (2 * rho * nu) * d ** 2
        + tan(lat) / (24 * rho * nu ** 3) * (5 + 3 * t2 + eta2 - 9 * t2 * eta2) * d ** 4
        - tan(lat) / (720 * rho * nu ** 5) * (61 + 90 * t2 + 45 * t2 ** 2) * d ** 6;
    const lam = lon0 + d / (cos(lat) * nu) - d ** 3 / (6 * cos(lat) * nu ** 3) * (nu / rho + 2 * t2)
        + d ** 5 / (120 * cos(lat) * nu ** 5) * (5 + 28 * t2 + 24 * t2 ** 2);

    nu = a / sqrt(1 - e2 * sin(phi) ** 2);
    const x = nu * cos(phi) * cos(lam), y = nu * cos(phi) * sin(lam), z = (1 - e2) * nu * sin(phi);
    const scale = 1 - 20.4894e-6;
    const [rx, ry, rz] = [0.1502, 0.2470, 0.8421].map(seconds => seconds / 3600 * rad);
    const x2 = 446.448 + x * scale - y * rz + z * ry;
    const y2 = -125.157 + x * rz + y * scale - z * rx;
    const z2 = 542.060 - x * ry + y * rx + z * scale;
    a = 6378137;
    b = 6356752.314245;
    e2 = 1 - (b / a) ** 2;
    const p = hypot(x2, y2);
    lat = atan2(z2, p * (1 - e2));
    for (let i = 0; i < 4; i++) lat = atan2(z2 + e2 * a / sqrt(1 - e2 * sin(lat) ** 2) * sin(lat), p);
    return placeAt(atan2(y2, x2) / rad, lat / rad);
}

let stations = []; // the places of the stations shown, from west to east

// Takes the stations the railway filters show now.
export const updateStations = () => shownStations().then(features => {
    stations = features.map(f => placeAt(...f.geometry.coordinates)).sort((a, b) => a.x - b.x);
});

// Web Mercator stretches distances away from the equator.
const EQUATOR_KM = 40075.017;
const NO_STATION_KM = 9999; // with none shown, everywhere is far from one

// Straight-line km from a place to the nearest station (or tram stop) shown.
export function stationKm({ x, y }) {
    if (!stations.length) return NO_STATION_KM;
    let lo = 0, hi = stations.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (stations[mid].x < x) lo = mid + 1;
        else hi = mid;
    }
    // Outwards both ways from the place, until they're too far east or west to be nearer.
    let best = Infinity;
    const search = (i, step) => {
        for (; i >= 0 && i < stations.length; i += step) {
            const dx = stations[i].x - x;
            if (dx * dx >= best) return;
            best = Math.min(best, dx * dx + (stations[i].y - y) ** 2);
        }
    };
    search(lo, 1);
    search(lo - 1, -1);
    return Math.sqrt(best) * EQUATOR_KM / Math.cosh(Math.PI * (1 - 2 * y));
}
export const isNoStation = km => km === NO_STATION_KM;

// ------------------------------------------------------------------ colours
// The colours at some distances, each from the least in an area to the most, blended between
// both ways: [km, km where it's densest, [light, middle, dark]]. The second distance is only
// for the gradient that's stricter where it's dense.
const DISTANCE_COLOURS = [
    [0, 0, [[232, 245, 230], [49, 163, 84], [0, 60, 25]]],
    [1, 0.25, [[241, 247, 222], [140, 184, 40], [58, 82, 0]]],
    [2.5, 0.5, [[253, 248, 218], [235, 190, 20], [112, 78, 0]]],
    [5, 0.75, [[254, 239, 222], [240, 125, 30], [118, 45, 0]]],
    [10, 1, [[253, 230, 225], [222, 45, 38], [95, 0, 12]]],
    [20, 1.6, [[246, 210, 206], [165, 15, 21], [62, 0, 8]]],
    [40, 3, [[234, 188, 186], [103, 0, 13], [30, 0, 4]]],
];

// For the stricter gradient: raise these for less red outside the densest areas.
const SPARSE_TIMES = 5;
const DENSE_FROM = 0.3; // of the way up the scale: about 200 people per km²
const DENSE_TO = 1.35;  // past the top (1), so nowhere is fully strict

// The gradients to choose from: the label in the picker, the distances its legend marks, and
// how far up the colours above the densest areas go (1 for all the way to dark).
export const GRADIENTS = {
    even: {
        label: "Same distances everywhere",
        ticks: DISTANCE_COLOURS.map(([km]) => km),
        strongest: 1,
        km: ([km]) => km,
    },
    // Red much closer to a station where there's a lot in an area: from SPARSE_TIMES the first
    // distances to the second ones, by equal ratios, over the DENSE_FROM to DENSE_TO part of
    // the scale up. It stops short of the darkest colours, so red in a dense area is a
    // bright one.
    dense: {
        label: "Stricter where it's dense",
        note: "Denser areas turn red closer to a station",
        ticks: [0, 0.5, 1, 2.5, 5, 10, 40],
        strongest: 0.7,
        km: ([km, denseKm], strength) => {
            const dense = Math.min(Math.max((strength - DENSE_FROM) / (DENSE_TO - DENSE_FROM), 0), 1);
            return (km * SPARSE_TIMES) ** (1 - dense) * denseKm ** dense;
        },
    },
};

const blend = (from, to, t) => from.map((c, k) => c + (to[k] - c) * t);

// A gradient's colours for a strength from 0 (light) to 1: [[km, [r, g, b]], ...].
export function distanceColours(gradient, strength) {
    return DISTANCE_COLOURS.map(row => {
        const ramp = row[2];
        const at = strength * gradient.strongest * (ramp.length - 1);
        const i = Math.min(Math.floor(at), ramp.length - 2);
        return [gradient.km(row, strength), blend(ramp[i], ramp[i + 1], at - i)];
    });
}

// The same colours along the legend, whose ticks are evenly spaced: [[0 to 1, [r, g, b]], ...].
export function legendColours(gradient, strength) {
    const { ticks } = gradient;
    const colours = distanceColours(gradient, strength);
    // The value at x among [[x, value], ...], blended, and held beyond the ends.
    const along = (points, x, mix) => {
        const i = points.findIndex(([at]) => at >= x);
        if (i === -1) return points[points.length - 1][1];
        if (i === 0) return points[0][1];
        const [[x0, a], [x1, b]] = [points[i - 1], points[i]];
        return mix(a, b, (x - x0) / (x1 - x0));
    };
    const places = ticks.map((km, i) => [km, i / (ticks.length - 1)]);
    return [...new Set([...ticks, ...colours.map(([km]) => km)])]
        .filter(km => km <= ticks[ticks.length - 1])
        .sort((a, b) => a - b)
        .map(km => [along(places, km, (a, b, t) => a + (b - a) * t), along(colours, km, blend)]);
}
export const cssColour = colour => `rgb(${colour.map(Math.round).join(",")})`;
