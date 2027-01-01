// The page's map: the colourings to choose from, and switching between them.

import { GRADIENT_STORAGE_KEY, areasColouring, gradientName, setGradient, updateDistances } from "./colouring/areas.js";
import { map, showRoads } from "./common/basemap.js";
import { COLOUR_MAPS } from "./colouring/colour-maps.js";
import { addEditPanel } from "./editing/edit-panel.js";
import { elevationColouring } from "./colouring/elevation.js";
import { keepLink, readLink } from "./common/link.js";
import { info, legend, radioPicker } from "./common/panels.js";
import * as railways from "./railways/railways.js";
import { loadSetting, saveSetting } from "./common/util.js";

const STORAGE_KEY = "railmaker.mapColouring";

// What draws each type of colouring in colour_maps.json, given its entry there and the page.
const TYPES = { areas: areasColouring, elevation: elevationColouring };
const page = {
    shown: () => current,
    changed: renderLegend,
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
    Object.fromEntries(COLOURINGS.map(({ key, label }) => [key, label])), key => {
        setMode(key);
        linkChanged("colouring");
    });
// A colouring's options are chosen under it, while it's on.
for (const { key, select, setOption } of COLOURINGS) {
    if (!select) continue;
    modePicker.getContainer().querySelector(`#map-colouring-${key}`).parentElement.after(select);
    select.addEventListener("change", e => {
        e.stopPropagation(); // not a choice of colouring
        setOption(select.value);
        setMode(key);
        linkChanged("colouring");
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
    linkChanged("distance");
    legend.div.querySelector(".gradient-select").focus(); // the legend was redrawn
});
railways.addControl();
addEditPanel();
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

// The middle of the map and its zoom, for a link (see link.js), and moving there from one.
function viewPart() {
    const { lat, lng } = map.getCenter();
    return [map.getZoom(), lat.toFixed(5), lng.toFixed(5)].join("/");
}
let followingView = false; // moved by a link, not the user
function goToView(view) {
    const [zoom, lat, lng] = view.split("/").map(parseFloat);
    if (![zoom, lat, lng].every(Number.isFinite) || view === viewPart()) return;
    followingView = true;
    map.setView([lat, lng], zoom, { reset: true }); // straight there, exactly
    followingView = false;
}

// The page as it is now, for its link: each thing that can be in one, and its parts.
const LINK_PARTS = {
    colouring() {
        const option = current.linkOption && current.linkOption();
        return [["colouring", option ? `${current.key}-${option}` : current.key]];
    },
    distance: () => current.usesAreas ? [["distance", gradientName]] : [],
    map: () => [["map", viewPart()]],
    railways: railways.linkParts,
};
// Shows what the page's link says, leaving the rest as it is; choice is the colouring if the
// link has none.
function followLink(choice) {
    const parts = readLink();
    if (parts.has("map")) goToView(parts.get("map"));
    if (parts.has("distance")) {
        setGradient(parts.get("distance"));
        saveSetting(GRADIENT_STORAGE_KEY, gradientName);
    }
    railways.followLink(parts);
    setMode(parts.get("colouring") || choice);
}
const linkChanged = keepLink(LINK_PARTS, () => followLink(location.hash ? current.key : "none"));

// Shows a colouring by its key, or with its option as in a link, e.g. jobs-shopping.
function setMode(choice) {
    const [key, option] = choice.split("-");
    current.hide();

    current = COLOURINGS.find(c => c.key === key) || NONE;
    saveSetting(STORAGE_KEY, current.key);
    if (option && current.setOption) current.setOption(option);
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
// Moving or zooming the map. Resizing the window ends a move too, but doesn't start one.
let moving = false;
map.on("movestart", () => { moving = !followingView; });
map.on("moveend", () => {
    if (moving) linkChanged("map");
    moving = false;
});
railways.onChanged(() => linkChanged("railways"));

// A link like /#colouring=density or /#colouring=jobs-shopping wins over the remembered choices.
followLink(loadSetting(STORAGE_KEY) || "none");
