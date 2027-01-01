// Drawing as many tracks as a route is given: new ones alongside those it has, or only some of
// those. In metres, on coordinates ([[lng, lat], ...]). Nothing here needs the map.

const METRES_PER_DEG = 111320;
const SPACING_M = 4;     // between the middles of two tracks: a little over Britain's usual 3.4 m
const MAX_MITRE = 2;     // how far out a sharp corner can go, in spacings
const MIN_STRETCH_M = 1; // anything shorter isn't worth drawing

const scaleAt = lat => METRES_PER_DEG * Math.cos(lat * Math.PI / 180);
// From one point to another, in metres east and north.
const between = ([ax, ay], [bx, by]) => [(bx - ax) * scaleAt(ay), (by - ay) * METRES_PER_DEG];

// The nearest place on a line to a point: { at (metres along the line), point, past (whether the
// point is beyond its end) }.
function project(point, coordinates) {
    let best = null;
    let before = 0;
    for (let i = 1; i < coordinates.length; i++) {
        const a = coordinates[i - 1];
        const b = coordinates[i];
        const [dx, dy] = between(a, b);
        const length = Math.hypot(dx, dy);
        if (!length) continue;
        const [px, py] = between(a, point);
        const along = (px * dx + py * dy) / length ** 2;
        const t = Math.min(Math.max(along, 0), 1);
        const distance = Math.hypot(px - t * dx, py - t * dy);
        if (!best || distance < best.distance) {
            best = {
                distance, at: before + t * length, past: (i === 1 && along < 0) || (i === coordinates.length - 1 && along > 1),
                point: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])],
            };
        }
        before += length;
    }
    return best;
}

// The part of a line from one distance along it to another, or null if there's next to none.
function part(coordinates, from, to) {
    if (to - from < MIN_STRETCH_M) return null;
    const out = [];
    let before = 0;
    for (let i = 1; i < coordinates.length; i++) {
        const [a, b] = [coordinates[i - 1], coordinates[i]];
        const length = Math.hypot(...between(a, b));
        if (!length) continue;
        const at = metres => {
            const t = (metres - before) / length;
            return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
        };
        const end = before + length;
        if (end > from && before < to) {
            if (!out.length) out.push(from > before ? at(from) : a);
            out.push(to < end ? at(to) : b);
        }
        before = end;
    }
    return out.length >= 2 ? out : null;
}

// A line this many metres to the right of another, going along it (or the left, if negative).
function beside(coordinates, metres) {
    const points = coordinates.filter((c, i) => i === 0 || Math.hypot(...between(coordinates[i - 1], c)) > 0.01);
    if (points.length < 2) return null;
    const normals = points.slice(1).map((b, i) => {
        const [dx, dy] = between(points[i], b);
        const length = Math.hypot(dx, dy);
        return [dy / length, -dx / length];
    });
    return points.map((p, i) => {
        const [a, b] = [normals[Math.max(i - 1, 0)], normals[Math.min(i, normals.length - 1)]];
        const sum = [a[0] + b[0], a[1] + b[1]];
        // Further out at a corner, so the lines either side of it stay as far apart.
        const along = (sum[0] * a[0] + sum[1] * a[1]) || 1;
        const out = metres * Math.min(1 / along, MAX_MITRE / (Math.hypot(...sum) || 1));
        return [p[0] + sum[0] * out / scaleAt(p[1]), p[1] + sum[1] * out / METRES_PER_DEG];
    });
}

// The sides that tracks go on, one at a time: right, left, right... ("how many" of each).
const sides = n => ({ right: Math.ceil(n / 2), left: Math.floor(n / 2) });

// The lines to add beside one that stands for a whole route, for it to have count tracks.
export function tracksBeside(coordinates, count) {
    const { right, left } = sides(Math.max(0, count - 1));
    const out = [];
    for (let k = 1; k <= right; k++) out.push(beside(coordinates, k * SPACING_M));
    for (let k = 1; k <= left; k++) out.push(beside(coordinates, -k * SPACING_M));
    return out.filter(Boolean);
}

// The tracks running along a short piece of a route ({ from, to, tracks }), from the left to the
// right of it: [{ track, at (metres along it) }, ...]. Where one ends and another starts, only the one that's there.
function acrossPiece({ from, to, tracks }) {
    const middle = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
    const [dx, dy] = between(from, to);
    const placed = tracks.map(track => {
        const { at, point, past } = project(middle, track.geometry.coordinates);
        const [x, y] = between(middle, point);
        return { track, at, past, right: x * dy - y * dx };
    });
    const there = placed.filter(({ past }) => !past);
    return (there.length ? there : placed).sort((a, b) => a.right - b.right);
}

// Draws a stretch of route with count tracks. pieces are it in short pieces,
// [{ from, to, tracks: the features along it }, ...]. Returns the tracks to add: [{ track: the one
// it's beside, coordinates }, ...]. Those not to draw go in dropped, a Map of track id ->
// { track, stretches: [[from, to], ...] }, which has those of the stretches done before it: they
// can overlap this one, and its tracks are the first to go, so it's the same ones all along.
export function withTrackCount(pieces, count, dropped) {
    const across = pieces.map(acrossPiece);
    const added = [];
    // How many there are along most of it: a loop here and there makes no difference.
    const seen = new Map();
    for (const { length } of across) if (length) seen.set(length, (seen.get(length) || 0) + 1);
    if (!seen.size) return added;
    const now = [...seen].reduce((best, entry) => entry[1] > best[1] ? entry : best)[0];

    // Calls use(track, from, to, whether the track goes the same way as the route) for each
    // stretch along which has(piece's number) is the same track, skipping those with none.
    const eachStretch = (has, use) => {
        for (let i = 0; i < pieces.length;) {
            const track = has(i);
            let j = i + 1;
            while (j < pieces.length && has(j) === track) j++;
            if (track) {
                const { coordinates } = track.geometry;
                const a = project(pieces[i].from, coordinates).at;
                const b = project(pieces[j - 1].to, coordinates).at;
                use(track, Math.min(a, b), Math.max(a, b), a <= b);
            }
            i = j;
        }
    };
    if (count > now) {
        const { right, left } = sides(count - now);
        for (const [side, n] of [[1, right], [-1, left]]) {
            eachStretch(i => (side > 0 ? across[i][across[i].length - 1] : across[i][0])?.track, (track, from, to, same) => {
                const stretch = part(track.geometry.coordinates, from, to);
                for (let k = 1; stretch && k <= n; k++) {
                    const coordinates = beside(stretch, k * SPACING_M * side * (same ? 1 : -1));
                    if (coordinates) added.push({ track, coordinates });
                }
            });
        }
    } else if (count < now) {
        // Which go from each piece: from the outside in, always leaving as many as there should be.
        const chosen = new Set();
        const going = across.map(tracks => {
            const isOut = ({ track, at }) => dropped.has(track.id)
                && dropped.get(track.id).stretches.some(([from, to]) => at >= from && at <= to);
            const left = tracks.filter(t => !isOut(t));
            const out = new Set();
            for (let k = Math.min(now - (tracks.length - left.length), left.length) - count; k > 0; k--) {
                const before = left.findIndex(({ track }) => dropped.has(track.id) || chosen.has(track.id));
                const [{ track }] = left.splice(before >= 0 ? before : out.size % 2 ? 0 : left.length - 1, 1);
                out.add(track);
                chosen.add(track.id);
            }
            return out;
        });
        for (const track of new Set(going.flatMap(out => [...out]))) {
            if (!dropped.has(track.id)) dropped.set(track.id, { track, stretches: [] });
            eachStretch(i => going[i].has(track) ? track : null, (_, from, to) => dropped.get(track.id).stretches.push([from, to]));
        }
    }
    return added;
}

// What's left of a line without some stretches of it, as a list of lines.
export function without(coordinates, stretches) {
    const out = [];
    let at = 0;
    for (const [from, to] of [...stretches].sort((a, b) => a[0] - b[0])) {
        out.push(part(coordinates, at, from));
        at = Math.max(at, to);
    }
    out.push(part(coordinates, at, Infinity));
    return out.filter(Boolean);
}
