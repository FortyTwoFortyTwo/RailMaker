// The height above sea level colouring, limited to Great Britain.

import { layerGroup, map, mapEl, streetMapDrawn } from "../common/basemap.js";
import { rgb } from "./colour-maps.js";
import { gradientScale, info } from "../common/panels.js";
import { TILE, escapeHtml, fetchJson, fmt, fmtTenths, imagePixels, loadImage, once } from "../common/util.js";

const GB_OUTLINE_URL = mapEl.dataset.gbOutlineUrl;

// ---------------------------------------------------- Great Britain outline
// Used to limit the elevation colours to GB. The ultra-generalised boundaries cut corners
// on the coastline, so the mask is widened by MASK_BUFFER_M into the sea. Sea is
// transparent anyway, and the buffer is far smaller than the gap to Ireland, the Isle of
// Man or France.
const MASK_BUFFER_M = 1500;

// Every ring projected once to zoom-0 pixel space; scaling to any zoom is then a multiply.
const loadGbShapes = once(() => fetchJson(GB_OUTLINE_URL, "GB outline").then(data => {
    const shapes = [];
    for (const feature of data.features) {
        const g = feature.geometry;
        const polygons = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
        for (const polygon of polygons) {
            const shape = { rings: [], minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
            for (const ring of polygon) {
                const pts = new Float64Array(ring.length * 2);
                ring.forEach(([lng, lat], i) => {
                    const p = L.CRS.EPSG3857.latLngToPoint(L.latLng(lat, lng), 0);
                    pts[i * 2] = p.x;
                    pts[i * 2 + 1] = p.y;
                    if (p.x < shape.minX) shape.minX = p.x;
                    if (p.x > shape.maxX) shape.maxX = p.x;
                    if (p.y < shape.minY) shape.minY = p.y;
                    if (p.y > shape.maxY) shape.maxY = p.y;
                });
                shape.rings.push(pts);
            }
            shapes.push(shape);
        }
    }
    return shapes;
}));

const maskCanvas = document.createElement("canvas");
maskCanvas.width = maskCanvas.height = TILE;
const maskCtx = maskCanvas.getContext("2d", { willReadFrequently: true });

// Draws GB into the tile at coords. Returns null if the tile doesn't touch GB, otherwise
// the mask's RGBA pixels (alpha > 0 means "inside GB").
function gbMaskForTile(shapes, coords) {
    const scale = 2 ** coords.z;
    const ox = coords.x * TILE, oy = coords.y * TILE, size = TILE;
    // Metres per pixel at ~54°N, the middle of GB.
    const metresPerPixel = 156543.03 * Math.cos(54 * Math.PI / 180) / scale;
    const bufferPx = MASK_BUFFER_M / metresPerPixel;

    const path = new Path2D();
    let touches = false;
    for (const s of shapes) {
        if (s.maxX * scale < ox - bufferPx || s.minX * scale > ox + size + bufferPx ||
            s.maxY * scale < oy - bufferPx || s.minY * scale > oy + size + bufferPx) continue;
        touches = true;
        for (const r of s.rings) {
            path.moveTo(r[0] * scale - ox, r[1] * scale - oy);
            for (let i = 2; i < r.length; i += 2) path.lineTo(r[i] * scale - ox, r[i + 1] * scale - oy);
            path.closePath();
        }
    }
    if (!touches) return null;

    maskCtx.clearRect(0, 0, size, size);
    maskCtx.fillStyle = maskCtx.strokeStyle = "#000";
    maskCtx.fill(path);
    maskCtx.lineWidth = bufferPx * 2; // a stroke extends half its width each side
    maskCtx.lineJoin = "round";
    maskCtx.stroke(path);
    return maskCtx.getImageData(0, 0, size, size).data;
}

// ---------------------------------------------------------------- elevation
// Terrain Tiles (Mapzen / AWS Open Data) in "terrarium" encoding:
//   height_m = R * 256 + G + B / 256 - 32768
// Each tile is decoded in the browser and recoloured with our own ramp.
const ELEVATION_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";
const ELEVATION_MAX_NATIVE_ZOOM = 15;

// A lookup table for a scale's stops ([[metres, [r, g, b]], ...]): one RGB entry per tenth of a
// metre from the bottom stop to the top one (land below sea level spans only a few metres, so
// whole metres would band it). indexOf(height) is where its entry starts.
const LUT_STEP = 10; // entries per metre
function rampOf(stops) {
    const min = stops[0][0];
    const entries = Math.round((stops[stops.length - 1][0] - min) * LUT_STEP) + 1;
    const lut = new Uint8ClampedArray(entries * 3);
    for (let e = 0, s = 0; e < entries; e++) {
        const h = min + e / LUT_STEP;
        while (s < stops.length - 2 && h > stops[s + 1][0]) s++;
        const [h0, c0] = stops[s];
        const [h1, c1] = stops[s + 1];
        const t = (h - h0) / (h1 - h0);
        for (let k = 0; k < 3; k++) lut[e * 3 + k] = c0[k] + (c1[k] - c0[k]) * t;
    }
    return { lut, indexOf: h => Math.max(0, Math.min(Math.round((h - min) * LUT_STEP), entries - 1)) * 3 };
}

// Land below sea level (the Fens, the Somerset Levels) is coloured too. Heights
// alone can't tell it from the sea (The Wash reads about -2 m, the Fens about -0.5 m), so
// the base map's sea is drawn again over the colours while they're shown, in a pane
// between them and the roads. Without the vector map there's no sea to draw, and
// everything at or below sea level is left clear as before.
const SEA_GROUPS = new Set(["Marine area", "Bathymetry"]);
map.createPane("seaCover");
map.getPane("seaCover").style.zIndex = 210;
map.getPane("seaCover").style.pointerEvents = "none";

// Resolves with the sea's style, or null if the vector map isn't drawn.
const loadSeaStyle = once(() => streetMapDrawn.then(
    style => ({ ...style, layers: style.layers.filter(layer => SEA_GROUPS.has(layerGroup(layer))) }),
    () => null,
));
let seaCover = null;

// isShown() says whether the elevation colours are still shown once the style has loaded.
function showSeaCover(isShown) {
    loadSeaStyle().then(style => {
        if (!style || seaCover || !isShown()) return;
        seaCover = L.maplibreGL({ style, pane: "seaCover", attributionControl: false }).addTo(map);
    });
}
function hideSeaCover() {
    if (seaCover) map.removeLayer(seaCover);
    seaCover = null;
}

// Whether the base map draws sea at latlng (null if there's no sea layer to ask).
function seaAt(latlng) {
    const gl = seaCover && seaCover.getMaplibreMap();
    if (!gl || !gl.isStyleLoaded()) return null;
    return gl.queryRenderedFeatures(gl.project([latlng.lng, latlng.lat])).length > 0;
}

const tileHeights = new Map(); // "x:y:z" -> Float32Array(TILE * TILE)
const tileKey = c => `${c.x}:${c.y}:${c.z}`;

function paintElevation(tile, img, mask, coords, seaCovered, { lut, indexOf }) {
    const d = imagePixels(img); // a fresh copy, safe to recolour in place
    const heights = new Float32Array(TILE * TILE);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
        const h = d[i] * 256 + d[i + 1] + d[i + 2] / 256 - 32768;
        if (mask[i + 3] === 0) {
            heights[p] = NaN; // outside GB
            d[i + 3] = 0;
            continue;
        }
        heights[p] = h;
        if (h <= 0 && !seaCovered) {
            d[i + 3] = 0; // sea: let the base map show through
            continue;
        }
        // Below sea level is the land there, or the sea itself (which the sea cover hides).
        const idx = indexOf(h);
        d[i] = lut[idx];
        d[i + 1] = lut[idx + 1];
        d[i + 2] = lut[idx + 2];
        d[i + 3] = 255;
    }
    tile.getContext("2d").putImageData(new ImageData(d, TILE, TILE), 0, 0);
    tileHeights.set(tileKey(coords), heights);
}

const ElevationLayer = L.GridLayer.extend({
    createTile(coords, done) {
        const tile = document.createElement("canvas");
        tile.width = tile.height = TILE;
        Promise.all([loadGbShapes(), loadSeaStyle()])
            .then(([shapes, seaStyle]) => {
                const mask = gbMaskForTile(shapes, coords);
                if (!mask) return done(null, tile); // outside GB: leave the tile empty, skip the download
                return loadImage(L.Util.template(ELEVATION_URL, coords), { crossOrigin: true }).then(img => {
                    paintElevation(tile, img, mask, coords, seaStyle !== null, this.options.ramp);
                    done(null, tile);
                });
            })
            .catch(err => done(err, tile));
        return tile;
    },
});

function heightAt(latlng) {
    const z = Math.min(Math.round(map.getZoom()), ELEVATION_MAX_NATIVE_ZOOM);
    const p = map.project(latlng, z);
    const x = Math.floor(p.x / TILE);
    const y = Math.floor(p.y / TILE);
    const heights = tileHeights.get(tileKey({ x, y, z }));
    if (!heights) return null;
    return heights[Math.floor(p.y - y * TILE) * TILE + Math.floor(p.x - x * TILE)];
}

function onElevationMouseMove(e) {
    const h = heightAt(e.latlng);
    if (h === null || Number.isNaN(h)) return info.hide();
    if (h >= 0.5) return info.show(`<strong>${fmt.format(Math.round(h))} m</strong> above sea level`);
    const sea = seaAt(e.latlng);
    if (sea === null) return info.show("Sea level or below");
    if (sea) return info.hide();
    if (h > -0.05) return info.show("Sea level");
    info.show(`<strong>${fmtTenths.format(-h)} m</strong> below sea level`);
}

// A colouring by height, from its entry in colour_maps.json. page has the colouring shown
// (shown()), and changed(), for when its legend needs bringing up to date.
export function elevationColouring(c, page) {
    const stops = c.stops.map(([h, colour]) => [h, rgb(colour)]);
    const layer = new ElevationLayer({
        ramp: rampOf(stops),
        maxNativeZoom: ELEVATION_MAX_NATIVE_ZOOM,
        opacity: 0.75,
        attribution: 'Elevation: <a href="https://registry.opendata.aws/terrain-tiles/">Terrain Tiles</a> (Mapzen, AWS Open Data)',
    });
    layer.on("tileunload", e => tileHeights.delete(tileKey(e.coords)));
    const colouring = {
        key: c.key,
        label: c.label,
        show() {
            layer.addTo(map);
            const isShown = () => page.shown() === colouring;
            showSeaCover(isShown);
            loadSeaStyle().then(() => { if (isShown()) page.changed(); });
        },
        hide() {
            map.removeLayer(layer);
            hideSeaCover();
        },
        onMouseMove: onElevationMouseMove,
        legend() {
            // Without the sea cover, heights below sea level aren't drawn.
            const drawn = seaCover ? stops : stops.filter(([h]) => h >= 0);
            return `<div class="legend-title">${escapeHtml(c.title)}</div>` +
                gradientScale(drawn.map(([h, rgbs]) => [`${fmt.format(h)} m`, `rgb(${rgbs.join(",")})`]));
        },
    };
    return colouring;
}
