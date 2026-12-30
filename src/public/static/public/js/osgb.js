/*
 * WGS84 latitude/longitude -> Ordnance Survey National Grid (OSGB36, EPSG:27700) easting/northing.
 *
 * Helmert datum shift followed by the OS Transverse Mercator projection, as in
 * "A Guide to Coordinate Systems in Great Britain" (Ordnance Survey). Accurate to a few
 * metres, which is plenty for 25 m output-area cells.
 */
(function (root) {
    "use strict";

    const RAD = Math.PI / 180;

    // WGS84 ellipsoid
    const WGS_A = 6378137, WGS_B = 6356752.314245;
    const WGS_E2 = 1 - (WGS_B * WGS_B) / (WGS_A * WGS_A);

    // Airy 1830 ellipsoid (OSGB36)
    const AIRY_A = 6377563.396, AIRY_B = 6356256.909;
    const AIRY_E2 = 1 - (AIRY_B * AIRY_B) / (AIRY_A * AIRY_A);

    // Helmert WGS84 -> OSGB36
    const TX = -446.448, TY = 125.157, TZ = -542.060;
    const S1 = 1 + 20.4894e-6;
    const RX = (-0.1502 / 3600) * RAD, RY = (-0.2470 / 3600) * RAD, RZ = (-0.8421 / 3600) * RAD;

    // National Grid projection
    const F0 = 0.9996012717;
    const LAT0 = 49 * RAD, LON0 = -2 * RAD;
    const N0 = -100000, E0 = 400000;
    const N = (AIRY_A - AIRY_B) / (AIRY_A + AIRY_B), N2 = N * N, N3 = N * N * N;

    function fromLatLng(lat, lng) {
        // 1. WGS84 geodetic -> cartesian (height 0)
        let phi = lat * RAD, lambda = lng * RAD;
        let sinPhi = Math.sin(phi), cosPhi = Math.cos(phi);
        const nuW = WGS_A / Math.sqrt(1 - WGS_E2 * sinPhi * sinPhi);
        const x1 = nuW * cosPhi * Math.cos(lambda);
        const y1 = nuW * cosPhi * Math.sin(lambda);
        const z1 = (1 - WGS_E2) * nuW * sinPhi;

        // 2. Helmert transform to OSGB36 cartesian
        const x2 = TX + x1 * S1 - y1 * RZ + z1 * RY;
        const y2 = TY + x1 * RZ + y1 * S1 - z1 * RX;
        const z2 = TZ - x1 * RY + y1 * RX + z1 * S1;

        // 3. Cartesian -> Airy 1830 geodetic
        const p = Math.sqrt(x2 * x2 + y2 * y2);
        phi = Math.atan2(z2, p * (1 - AIRY_E2));
        for (let i = 0; i < 4; i++) {
            const s = Math.sin(phi);
            const nu = AIRY_A / Math.sqrt(1 - AIRY_E2 * s * s);
            phi = Math.atan2(z2 + AIRY_E2 * nu * s, p);
        }
        lambda = Math.atan2(y2, x2);

        // 4. Transverse Mercator projection
        sinPhi = Math.sin(phi);
        cosPhi = Math.cos(phi);
        const tanPhi = sinPhi / cosPhi;
        const tan2 = tanPhi * tanPhi, tan4 = tan2 * tan2;
        const k = 1 - AIRY_E2 * sinPhi * sinPhi;
        const nu = AIRY_A * F0 / Math.sqrt(k);
        const rho = AIRY_A * F0 * (1 - AIRY_E2) / Math.pow(k, 1.5);
        const eta2 = nu / rho - 1;

        const dPhi = phi - LAT0, sPhi = phi + LAT0;
        const M = AIRY_B * F0 * (
            (1 + N + 1.25 * N2 + 1.25 * N3) * dPhi
            - (3 * N + 3 * N2 + (21 / 8) * N3) * Math.sin(dPhi) * Math.cos(sPhi)
            + ((15 / 8) * N2 + (15 / 8) * N3) * Math.sin(2 * dPhi) * Math.cos(2 * sPhi)
            - (35 / 24) * N3 * Math.sin(3 * dPhi) * Math.cos(3 * sPhi)
        );

        const cos3 = cosPhi * cosPhi * cosPhi, cos5 = cos3 * cosPhi * cosPhi;
        const I = M + N0;
        const II = (nu / 2) * sinPhi * cosPhi;
        const III = (nu / 24) * sinPhi * cos3 * (5 - tan2 + 9 * eta2);
        const IIIA = (nu / 720) * sinPhi * cos5 * (61 - 58 * tan2 + tan4);
        const IV = nu * cosPhi;
        const V = (nu / 6) * cos3 * (nu / rho - tan2);
        const VI = (nu / 120) * cos5 * (5 - 18 * tan2 + tan4 + 14 * eta2 - 58 * tan2 * eta2);

        const dL = lambda - LON0, dL2 = dL * dL, dL3 = dL2 * dL, dL4 = dL3 * dL, dL5 = dL4 * dL, dL6 = dL5 * dL;
        const northing = I + II * dL2 + III * dL4 + IIIA * dL6;
        const easting = E0 + IV * dL + V * dL3 + VI * dL5;
        return [easting, northing];
    }

    root.OSGB = { fromLatLng };
    if (typeof module !== "undefined" && module.exports) module.exports = root.OSGB;
})(typeof window !== "undefined" ? window : globalThis);
