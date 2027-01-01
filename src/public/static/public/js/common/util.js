// Helpers that don't need the map: formatting, loading, caches and remembered settings.

export const TILE = 256;
// MapLibre zooms run one below Leaflet's here (512 px tiles against 256 px).
export const glZoom = leafletZoom => leafletZoom - 1;

export function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = String(text);
    return div.innerHTML;
}

export const fmt = new Intl.NumberFormat("en-GB");
export const fmtTenths = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

// Wraps a promise-returning loader so it runs once; a failure is forgotten, so the next
// call retries.
export function once(load) {
    let promise = null;
    return () => promise || (promise = load().catch(err => {
        promise = null;
        throw err;
    }));
}

export function fetchJson(url, what, options) {
    return fetch(url, options).then(r => {
        if (!r.ok) throw new Error(`${what} failed to load (${r.status})`);
        return r.json();
    });
}

// Resolves with the image; rejects if it fails to load.
export function loadImage(url, { crossOrigin = false } = {}) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        if (crossOrigin) img.crossOrigin = "anonymous";
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error(`${url} failed to load`));
        img.src = url;
    });
}

// RGBA pixels of an image, via a reusable scratch canvas per image size.
const scratchContexts = new Map(); // "w x h" -> 2D context
export function imagePixels(img) {
    const size = `${img.width}x${img.height}`;
    let ctx = scratchContexts.get(size);
    if (!ctx) {
        const canvas = document.createElement("canvas");
        canvas.width = img.width;
        canvas.height = img.height;
        ctx = canvas.getContext("2d", { willReadFrequently: true });
        scratchContexts.set(size, ctx);
    } else {
        ctx.clearRect(0, 0, img.width, img.height);
    }
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, img.width, img.height).data;
}

// Least-recently-used cache: get() refreshes an entry; set() drops the oldest past limit.
export class LruCache {
    constructor(limit) {
        this.limit = limit;
        this.entries = new Map();
    }
    get(key) {
        if (!this.entries.has(key)) return undefined;
        const value = this.entries.get(key);
        this.entries.delete(key);
        this.entries.set(key, value);
        return value;
    }
    set(key, value) {
        this.entries.delete(key);
        this.entries.set(key, value);
        while (this.entries.size > this.limit) this.delete(this.entries.keys().next().value);
    }
    has(key) {
        return this.entries.has(key);
    }
    delete(key) {
        this.entries.delete(key);
    }
}

// Remembered choices, where the browser allows storage.
export function loadSetting(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
}
export function saveSetting(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* storage unavailable */ }
}

// cache.get(key), or else load() stored in the cache; a failed load is dropped from it, so
// the next call retries.
export function cachedLoad(cache, key, load) {
    const cached = cache.get(key);
    if (cached) return cached;
    const promise = load().catch(err => {
        cache.delete(key);
        throw err;
    });
    cache.set(key, promise);
    return promise;
}
