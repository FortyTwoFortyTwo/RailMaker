// What a track is on or in, by how far it is from the ground, from map_data/structures.json, which the
// page holds a copy of. Each is a value of "struct" in railway_categories.json.
//   from_ground_m   { value: metres, ... }: a track lower than one below the ground (negative), or higher
//                   than one above it, is that: of several, the furthest from the ground. Nearer the
//                   ground than them all, it's none
//   over_water      what it is over water, unless it's lower than the lowest of them
//   shortest_m      a stretch shorter than this is taken to be the same as what's beside it, unless it's
//                   over water

const { from_ground_m: fromGround, over_water: overWater, shortest_m: shortest } =
    JSON.parse(document.getElementById("structures").textContent);

const byHeight = Object.entries(fromGround).map(([struct, height]) => ({ struct, height })).sort((a, b) => a.height - b.height);
const below = byHeight.filter(({ height }) => height < 0);
const above = byHeight.filter(({ height }) => height >= 0).reverse();
const NONE = { struct: null, height: 0 };

// The lowest and the highest, { struct, height }.
export const LOWEST = below[0] || NONE;
export const HIGHEST = above[0] || NONE;
// Those below the ground, and those above it, the nearest to it first.
export const BELOW = below.map(({ struct }) => struct).reverse();
export const ABOVE = above.map(({ struct }) => struct).reverse();
export const OVER_WATER = overWater;
export const SHORTEST_M = shortest;
// All of them from the lowest to the highest, with null for on the ground, then what it is over water.
export const IN_ORDER = [...BELOW.slice().reverse(), null, ...ABOVE, overWater];

// What a track this high from the ground is on or in, or null.
export function structureAt(height, isWater) {
    const isLowest = below.length > 0 && height < LOWEST.height;
    if (isWater && !isLowest) return overWater;
    const found = below.find(one => height < one.height) || above.find(one => height > one.height);
    return found ? found.struct : null;
}
