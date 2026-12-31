// Places on the map, for measuring between them: { x, y } in Web Mercator, 0-1 across the
// world and down it.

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

// How many km across the whole width of the world is at a place's y: Web Mercator stretches
// distances away from the equator.
const EQUATOR_KM = 40075.017;
export const kmAcross = y => EQUATOR_KM / Math.cosh(Math.PI * (1 - 2 * y));
