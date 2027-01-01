// Measuring on coordinates ([lng, lat]), in metres, close enough for the length of a line.
// Nothing here needs the map.

export const METRES_PER_DEG = 111320;
const DECIMALS = 6; // ~10 cm

const metresPerLng = lat => METRES_PER_DEG * Math.cos(lat * Math.PI / 180);

export const round = point => point.map(v => Number(v.toFixed(DECIMALS)));
// Whether two points are the same place, as far as they're kept.
export const isAt = (a, b) => round(a).join() === round(b).join();
// From one point to another, in metres east and north.
export const metres = ([ax, ay], [bx, by]) => [(bx - ax) * metresPerLng(ay), (by - ay) * METRES_PER_DEG];
// The angle between two directions, each in metres east and north, in radians.
export const turn = ([ax, ay], [bx, by]) => Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
export const distance = (a, b) => Math.hypot(...metres(a, b));
// How far along a line each of its points is, in metres, or as measure(a, b) says.
export function distancesAlong(line, measure = distance) {
    const along = [0];
    for (let i = 1; i < line.length; i++) along.push(along[i - 1] + measure(line[i - 1], line[i]));
    return along;
}
// The point this many metres east and north of another.
export const moved = ([x, y], [east, north]) => [x + east / metresPerLng(y), y + north / METRES_PER_DEG];
// The point a share of the way from one to another.
export const between = ([ax, ay], [bx, by], share) => [ax + share * (bx - ax), ay + share * (by - ay)];

// The nearest place on a line to a point: { point, distance, along (metres from the line's
// start), isPast (whether the point is beyond one of its ends), i (which coordinate is the next) }.
export function nearestOnLine(to, coordinates) {
    let best = { distance: Infinity };
    let before = 0;
    for (let i = 1; i < coordinates.length; i++) {
        const [a, b] = [coordinates[i - 1], coordinates[i]];
        const [dx, dy] = metres(a, b);
        const [px, py] = metres(a, to);
        const length = Math.hypot(dx, dy);
        const share = (px * dx + py * dy) / (length ** 2 || 1);
        const t = Math.min(Math.max(share, 0), 1);
        const off = Math.hypot(px - t * dx, py - t * dy);
        if (off < best.distance) {
            best = {
                point: between(a, b, t), distance: off, along: before + t * length, i,
                isPast: (i === 1 && share < 0) || (i === coordinates.length - 1 && share > 1),
            };
        }
        before += length;
    }
    return best;
}
