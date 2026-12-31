// How far places are from the nearest of the stations shown, not over wide water, and the
// areas' colours for it: green close to a station, through yellow to red far from any, light
// where there's little in the area and strong where there's a lot.

import { kmAcross, placeAt } from "./places.js";
import { shownStations } from "./railways.js";
import { overWater } from "./water.js";

// ---------------------------------------------------------------- distances
let stations = []; // the places of the stations shown, from west to east

// Takes the stations the railway filters show now.
export const updateStations = () => shownStations().then(features => {
    stations = features.map(f => placeAt(...f.geometry.coordinates)).sort((a, b) => a.x - b.x);
});

const NO_STATION_KM = 9999; // with none shown, everywhere is far from one

// Straight-line km from a place to the nearest station (or tram stop) shown that isn't over
// wide water. With none within LAND_KM, it's that, or how far the nearest is if that's more.
export const LAND_KM = 50;
export function stationKm(place) {
    const { x, y } = place;
    if (!stations.length) return NO_STATION_KM;
    const km = kmAcross(y);
    const reach = LAND_KM / km;
    const nearest = nearestStation(place);
    if (nearest.distance >= reach || !overWater(place, nearest.station)) return nearest.distance * km;
    const others = [];
    for (let i = firstEastOf(x - reach); i < stations.length && stations[i].x <= x + reach; i++) {
        const distance = Math.hypot(stations[i].x - x, stations[i].y - y);
        if (distance < reach) others.push({ station: stations[i], distance });
    }
    const found = others.sort((a, b) => a.distance - b.distance).find(({ station }) => !overWater(place, station));
    return found ? found.distance * km : LAND_KM;
}

// The place in stations of the first at or east of an x.
function firstEastOf(x) {
    let lo = 0, hi = stations.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (stations[mid].x < x) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

// The nearest station to a place, over water or not: { station, distance (as places are) }.
function nearestStation({ x, y }) {
    const from = firstEastOf(x);
    // Outwards both ways from the place, until they're too far east or west to be nearer.
    let best = Infinity, station = null;
    const search = (i, step) => {
        for (; i >= 0 && i < stations.length; i += step) {
            const dx = stations[i].x - x;
            if (dx * dx >= best) return;
            const d = dx * dx + (stations[i].y - y) ** 2;
            if (d < best) { best = d; station = stations[i]; }
        }
    };
    search(from, 1);
    search(from - 1, -1);
    return { station, distance: Math.sqrt(best) };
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
