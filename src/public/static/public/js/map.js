// The page's map: the colourings to choose from, and switching between them.

import {
    AREAS_ATTRIBUTION, COMMUTE_STOPS, DENSITY_STOPS, GRADIENT_STORAGE_KEY, JOBS_ATTRIBUTION,
    JOBS_STORAGE_KEY, areaAt, areasLayer, areasMap, colourZones, commuteDensity, commuteInfo, commuteLegend,
    gradientName, hideAreas, jobCategory, jobDensity, jobSelect, jobStopsFor, jobsInfo, jobsLegend, loadAreas, loadJobs,
    populationDensity, populationInfo, populationLegend, setGradient, setJobCategory, updateDistances,
} from "./areas.js";
import { map, showRoads } from "./basemap.js";
import {
    elevationLayer, elevationLegend, hideSeaCover, loadSeaStyle, onElevationMouseMove, showSeaCover,
} from "./elevation.js";
import { info, legend, radioPicker } from "./panels.js";
import * as railways from "./railways.js";
import { loadSetting, saveSetting } from "./util.js";

const STORAGE_KEY = "railmaker.mapColouring";

// A colouring of the areas: load() its data, then colour(gl) them; areaInfo(area) is the
// hover readout for one.
function areasMode(name, { label, load, colour, areaInfo, legend, attributions }) {
    const credit = change => attributions.forEach(text => map.attributionControl[change](text));
    let credited = false;
    return {
        label,
        show() {
            Promise.all([areasMap(), load(), updateDistances()])
                .then(([gl]) => {
                    if (currentMode !== name) return; // switched away while loading
                    colour(gl);
                    if (!credited) credit("addAttribution");
                    credited = true;
                    history.replaceState(null, "", modeHash()); // a link's job category may not exist
                    renderLegend(); // now with what the data says
                })
                .catch(err => {
                    console.error(err);
                    if (currentMode === name) info.show(`Couldn't load the ${label.toLowerCase()} data.`);
                });
        },
        hide() {
            if (credited) credit("removeAttribution");
            credited = false;
            if (areasLayer) areasMap().then(gl => { if (!MODES[currentMode].usesAreas) hideAreas(gl); });
        },
        onMouseMove(e) {
            const area = credited && areaAt(e.latlng);
            if (area) info.show(areaInfo(area));
            else info.hide();
        },
        legend,
        usesAreas: true,
    };
}

// Each colouring: its label in the picker, how to show and hide it, its hover readout and
// its legend.
const MODES = {
    none: {
        label: "None",
        show() {},
        hide() {},
    },
    density: areasMode("density", {
        label: "Population density",
        load: loadAreas,
        colour: gl => colourZones(gl, populationDensity, DENSITY_STOPS, true),
        areaInfo: populationInfo,
        legend: populationLegend,
        attributions: [AREAS_ATTRIBUTION, railways.RAILWAYS_ATTRIBUTION],
    }),
    jobs: areasMode("jobs", {
        label: "Jobs (where people work)",
        load: loadJobs,
        colour: gl => colourZones(gl, jobDensity, jobStopsFor(jobCategory)),
        areaInfo: jobsInfo,
        legend: jobsLegend,
        attributions: [JOBS_ATTRIBUTION, AREAS_ATTRIBUTION, railways.RAILWAYS_ATTRIBUTION],
    }),
    commute: areasMode("commute", {
        label: "Commuting (homes and jobs)",
        load: loadJobs,
        colour: gl => colourZones(gl, commuteDensity, COMMUTE_STOPS),
        areaInfo: commuteInfo,
        legend: commuteLegend,
        attributions: [JOBS_ATTRIBUTION, AREAS_ATTRIBUTION, railways.RAILWAYS_ATTRIBUTION],
    }),
    elevation: {
        label: "Height above sea level",
        show() {
            elevationLayer.addTo(map);
            showSeaCover(() => currentMode === "elevation");
            loadSeaStyle().then(() => { if (currentMode === "elevation") renderLegend(); });
        },
        hide() {
            map.removeLayer(elevationLayer);
            hideSeaCover();
        },
        onMouseMove: onElevationMouseMove,
        legend: elevationLegend,
    },
};

let currentMode = "none";

function renderLegend() {
    const mode = MODES[currentMode];
    if (mode.legend) legend.show(mode.legend());
    else legend.hide();
}

const modePicker = radioPicker("Colour map by", "colouring",
    Object.fromEntries(Object.entries(MODES).map(([name, mode]) => [name, mode.label])), name => setMode(name));
// The kinds of jobs are chosen under their own colouring, while it's on.
modePicker.getContainer().querySelector("#map-colouring-jobs").parentElement.after(jobSelect);
jobSelect.addEventListener("change", e => {
    e.stopPropagation(); // not a choice of colouring
    setJobCategory(jobSelect.value);
    saveSetting(JOBS_STORAGE_KEY, jobCategory);
    setMode("jobs");
});
// How distance from a station is coloured is chosen in the areas' legend.
L.DomEvent.disableClickPropagation(legend.div);
L.DomEvent.disableScrollPropagation(legend.div);
legend.div.addEventListener("change", e => {
    if (!e.target.matches(".gradient-select")) return;
    setGradient(e.target.value);
    saveSetting(GRADIENT_STORAGE_KEY, gradientName);
    setMode(currentMode);
    legend.div.querySelector(".gradient-select").focus(); // the legend was redrawn
});
railways.addControl();
// The areas are coloured by the stations shown. Not on every frame while a range is dragged.
let recolouring = null;
railways.onStationsChanged(() => {
    clearTimeout(recolouring);
    recolouring = setTimeout(() => {
        if (!MODES[currentMode].usesAreas) return; // brought up to date when next shown
        info.hide();
        updateDistances().catch(err => console.error(err));
    }, 100);
});

// The #part of the URL: the colouring, and for jobs their category, e.g. #jobs-shopping.
function modeHash() {
    if (currentMode === "none") return location.pathname + location.search;
    return `#${currentMode}${currentMode === "jobs" && jobCategory !== "all" ? `-${jobCategory}` : ""}`;
}

// Shows a colouring by its name, or the #part of a URL.
function setMode(choice) {
    let [name, category] = choice.split("-");
    if (!Object.hasOwn(MODES, name)) name = "none";
    const previous = MODES[currentMode];
    previous.hide();

    currentMode = name;
    const mode = MODES[name];
    saveSetting(STORAGE_KEY, name);
    if (name === "jobs" && category) {
        setJobCategory(category);
        saveSetting(JOBS_STORAGE_KEY, jobCategory);
    }
    history.replaceState(null, "", modeHash());
    jobSelect.style.display = name === "jobs" ? "" : "none";
    document.getElementById(`map-colouring-${name}`).checked = true;

    info.hide();
    showRoads(name === "none");
    mode.show();
    renderLegend();
}

// A railway under the mouse wins; otherwise the colouring's own readout, if it has one.
map.on("mousemove", e => {
    if (railways.hover(e)) return info.hide();
    const mode = MODES[currentMode];
    if (mode.onMouseMove) mode.onMouseMove(e);
    else info.hide();
});

map.on("zoomend", renderLegend);

// Follow edits to the #mode part of the URL (e.g. a pasted link while the page is open).
window.addEventListener("hashchange", () => {
    if (location.hash !== (currentMode === "none" ? "" : modeHash())) setMode(location.hash.slice(1) || "none");
});

// A link like /#density, /#jobs-shopping or /#elevation wins over the remembered choice.
setMode(location.hash.slice(1) || loadSetting(STORAGE_KEY) || "none");
