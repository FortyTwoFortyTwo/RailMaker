// The page's map: the colourings to choose from, and switching between them.

import { GRADIENT_STORAGE_KEY, areasColouring, gradientName, setGradient, updateDistances } from "./areas.js";
import { map, showRoads } from "./basemap.js";
import { COLOUR_MAPS } from "./colour-maps.js";
import { elevationColouring } from "./elevation.js";
import { info, legend, radioPicker } from "./panels.js";
import * as railways from "./railways.js";
import { loadSetting, saveSetting } from "./util.js";

const STORAGE_KEY = "railmaker.mapColouring";

// What draws each type of colouring in colour_maps.json, given its entry there and the page.
const TYPES = { areas: areasColouring, elevation: elevationColouring };
const page = {
    shown: () => current,
    changed() {
        history.replaceState(null, "", modeHash()); // a link's option may not exist
        renderLegend();
    },
};

// Each colouring: its key (in links) and label (in the picker), how to show() and hide() it, and
// optionally its hover readout (onMouseMove), its legend() and the options within it (select,
// setOption, linkOption).
const NONE = { key: "none", label: "None", show() {}, hide() {} };
const COLOURINGS = [NONE, ...COLOUR_MAPS.colourings.map(c => TYPES[c.type](c, page))];

let current = NONE;

function renderLegend() {
    if (current.legend) legend.show(current.legend());
    else legend.hide();
}

const modePicker = radioPicker("Colour map by", "colouring",
    Object.fromEntries(COLOURINGS.map(({ key, label }) => [key, label])), key => setMode(key));
// A colouring's options are chosen under it, while it's on.
for (const { key, select, setOption } of COLOURINGS) {
    if (!select) continue;
    modePicker.getContainer().querySelector(`#map-colouring-${key}`).parentElement.after(select);
    select.addEventListener("change", e => {
        e.stopPropagation(); // not a choice of colouring
        setOption(select.value);
        setMode(key);
    });
}
// How distance from a station is coloured is chosen in the areas' legend.
L.DomEvent.disableClickPropagation(legend.div);
L.DomEvent.disableScrollPropagation(legend.div);
legend.div.addEventListener("change", e => {
    if (!e.target.matches(".gradient-select")) return;
    setGradient(e.target.value);
    saveSetting(GRADIENT_STORAGE_KEY, gradientName);
    setMode(current.key);
    legend.div.querySelector(".gradient-select").focus(); // the legend was redrawn
});
railways.addControl();
// The areas are coloured by the stations shown. Not on every frame while a range is dragged.
let recolouring = null;
railways.onStationsChanged(() => {
    clearTimeout(recolouring);
    recolouring = setTimeout(() => {
        if (!current.usesAreas) return; // brought up to date when next shown
        info.hide();
        updateDistances().catch(err => console.error(err));
    }, 100);
});

// The #part of the URL: the colouring, and its option if not the usual, e.g. #jobs-shopping.
function modeHash() {
    if (current === NONE) return location.pathname + location.search;
    const option = current.linkOption && current.linkOption();
    return `#${current.key}${option ? `-${option}` : ""}`;
}

// Shows a colouring by its key, or the #part of a URL.
function setMode(choice) {
    const [key, option] = choice.split("-");
    current.hide();

    current = COLOURINGS.find(c => c.key === key) || NONE;
    saveSetting(STORAGE_KEY, current.key);
    if (option && current.setOption) current.setOption(option);
    history.replaceState(null, "", modeHash());
    for (const c of COLOURINGS) if (c.select) c.select.style.display = c === current ? "" : "none";
    document.getElementById(`map-colouring-${current.key}`).checked = true;

    info.hide();
    showRoads(current === NONE);
    current.show();
    renderLegend();
}

// A railway under the mouse wins; otherwise the colouring's own readout, if it has one.
map.on("mousemove", e => {
    if (railways.hover(e)) return info.hide();
    if (current.onMouseMove) current.onMouseMove(e);
    else info.hide();
});

map.on("zoomend", renderLegend);

// Follow edits to the #mode part of the URL (e.g. a pasted link while the page is open).
window.addEventListener("hashchange", () => {
    if (location.hash !== (current === NONE ? "" : modeHash())) setMode(location.hash.slice(1) || "none");
});

// A link like /#density, /#jobs-shopping or /#elevation wins over the remembered choice.
setMode(location.hash.slice(1) || loadSetting(STORAGE_KEY) || "none");
