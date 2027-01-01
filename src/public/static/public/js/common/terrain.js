// The height of the ground, from Terrain Tiles (Mapzen / AWS Open Data) in "terrarium" encoding:
//   height_m = R * 256 + G + B / 256 - 32768
// In GB it's from 2 m LIDAR over much of England, without buildings or trees, and a survey of
// about 25 m elsewhere. Nothing here needs the map.

import { LruCache, TILE, cachedLoad, imagePixels, loadImage } from "./util.js";

export const ELEVATION_MAX_NATIVE_ZOOM = 15;
export const ELEVATION_ATTRIBUTION = 'Elevation: <a href="https://registry.opendata.aws/terrain-tiles/">Terrain Tiles</a> (Mapzen, AWS Open Data)';
export const elevationUrl = ({ x, y, z }) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
// The height a pixel stands for, given where it starts in a tile's RGBA.
export const heightOf = (rgba, i) => rgba[i] * 256 + rgba[i + 1] + rgba[i + 2] / 256 - 32768;

const PROFILE_MAX_ZOOM = 14; // ~6 m a pixel in GB: finer only adds noise
const METRES_PER_PIXEL = 156543.03; // at zoom 0, on the equator
const cache = new LruCache(100); // "z/x/y" -> promise of a Float32Array(TILE * TILE)

const loadHeights = (x, y, z) => cachedLoad(cache, `${z}/${x}/${y}`, async () => {
    const rgba = imagePixels(await loadImage(elevationUrl({ x, y, z }), { crossOrigin: true }));
    return Float32Array.from({ length: TILE * TILE }, (_, p) => heightOf(rgba, p * 4));
});

// Still water is drawn flat, and land never quite is, even in the Fens: if it's all this near the
// same height, this far each way, it's a lake.
const FLAT_M = 0.05;
const FLAT_FOR_M = 45;

// Resolves with the heights in metres of places ([lng, lat]) that are about spacing metres apart,
// in only as much detail as that needs, and whether each is in a lake: { heights, isLake }.
export async function groundAt(places, spacing) {
    const across = METRES_PER_PIXEL * Math.cos(places[0][1] * Math.PI / 180);
    const z = Math.min(Math.max(Math.ceil(Math.log2(across / spacing)), 0), PROFILE_MAX_ZOOM);
    const size = TILE * 2 ** z;
    // In pixels, from the middle of the first.
    const pixels = places.map(([lng, lat]) => {
        const sin = Math.sin(lat * Math.PI / 180);
        return [(lng / 360 + 0.5) * size - 0.5, (0.5 - Math.atanh(sin) / (2 * Math.PI)) * size - 0.5];
    });
    const tiles = new Map();
    const tileOf = (x, y) => `${Math.floor(x / TILE)},${Math.floor(y / TILE)}`;
    const corners = ([x, y]) => [0, 1].flatMap(dy => [0, 1].map(dx => [Math.floor(x) + dx, Math.floor(y) + dy]));
    for (const [x, y] of pixels.flatMap(corners)) tiles.set(tileOf(x, y), null);
    await Promise.all([...tiles.keys()].map(async key => tiles.set(key, await loadHeights(...key.split(",").map(Number), z))));
    const at = ([x, y]) => tiles.get(tileOf(x, y))[(y % TILE) * TILE + x % TILE];
    const reach = Math.max(Math.round(FLAT_FOR_M / (across / 2 ** z)), 1);
    const isFlat = ([x, y]) => {
        const tile = tiles.get(tileOf(x, y));
        const [px, py] = [x % TILE, y % TILE];
        const height = tile[py * TILE + px];
        const isSame = (dx, dy) => Math.abs(tile[Math.min(Math.max(py + dy, 0), TILE - 1) * TILE
            + Math.min(Math.max(px + dx, 0), TILE - 1)] - height) < FLAT_M;
        return isSame(reach, 0) && isSame(-reach, 0) && isSame(0, reach) && isSame(0, -reach) && isSame(1, 1) && isSame(-1, -1);
    };
    const isLake = pixels.map(pixel => isFlat(pixel.map(Math.round)));
    const heights = pixels.map(pixel => {
        const [a, b, c, d] = corners(pixel).map(at);
        const [fx, fy] = pixel.map(v => v - Math.floor(v));
        return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
    });
    return { heights, isLake };
}
