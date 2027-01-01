// What the ground is like, for the height profile and for fitting lines to the terrain.

import { inWater, loadWater } from "../colouring/water.js";
import { placeAt } from "../colouring/places.js";
import { groundAt } from "../common/terrain.js";

const SPACING_M = 20;

// The ground at some places ([lng, lat]), in the detail wanted of places so many metres apart:
// { heights (in metres, and of the sea 0), isWater (whether each is in the sea or a lake) }.
export async function survey(places, spacing = SPACING_M) {
    const [{ heights, isLake }] = await Promise.all([groundAt(places, spacing), loadWater()]);
    const isSea = places.map(([lng, lat]) => inWater(placeAt(lng, lat)));
    return {
        heights: heights.map((height, i) => isSea[i] ? Math.max(height, 0) : height),
        isWater: isLake.map((lake, i) => lake || isSea[i]),
    };
}
