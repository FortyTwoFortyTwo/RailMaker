// What the map's scripts read from the page, for the tests: import this before them.

import { readFileSync } from "node:fs";

const read = name => JSON.parse(readFileSync(new URL(`../../map_data/${name}.json`, import.meta.url), "utf8"));

// Its own numbers, so that the tests don't depend on what the map's are set to.
const STRUCTURES = {
    from_ground_m: { tunnel: -15, cutting: -3, embankment: 3, viaduct: 15 }, over_water: "bridge", shortest_m: 150,
};
globalThis.document = { getElementById: () => ({ textContent: JSON.stringify(STRUCTURES) }) };

export const categories = read("railway_categories");
