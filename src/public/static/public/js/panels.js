// The map's floating panels: hover info, legends and pickers.

import { map } from "./basemap.js";

// Floating panel (hover info, legend) with show(html) and hide().
export function panel(position, className) {
    const control = L.control({ position });
    control.onAdd = () => {
        control.div = L.DomUtil.create("div", `map-panel ${className}`);
        control.div.style.display = "none";
        return control.div;
    };
    let shown = null; // skip rewriting the same html, e.g. on every mousemove over one line
    control.show = html => {
        if (html !== shown) control.div.innerHTML = shown = html;
        control.div.style.display = "";
    };
    control.hide = () => {
        control.div.style.display = "none";
    };
    return control.addTo(map);
}

// A panel of radio buttons, one per option ({value: label}), with ids map-{name}-{value}.
export function radioPicker(title, name, options, onChange) {
    const control = L.control({ position: "topright" });
    control.onAdd = () => {
        const div = L.DomUtil.create("div", "map-panel map-picker");
        div.innerHTML = `<div class="legend-title">${title}</div>` + Object.entries(options).map(([value, label]) => `
            <div class="form-check">
                <input class="form-check-input" type="radio" name="map-${name}" id="map-${name}-${value}" value="${value}">
                <label class="form-check-label" for="map-${name}-${value}">${label}</label>
            </div>`).join("");
        L.DomEvent.disableClickPropagation(div);
        L.DomEvent.disableScrollPropagation(div);
        div.addEventListener("change", e => onChange(e.target.value));
        return div;
    };
    return control.addTo(map);
}

// A colour bar, highest at the top, with its stops ([label, CSS colour], lowest first)
// labelled at even spacing. height (CSS) overrides the default for scales with many stops.
// bar is HTML drawn over the bar, and attrs attributes for the whole scale.
export function gradientScale(stops, height, { bar = "", attrs = "" } = {}) {
    const top = stops.slice().reverse();
    const gradient = top.map(([, colour], i) => `${colour} ${(i / (top.length - 1)) * 100}%`).join(",");
    const labels = top.map(([label]) => `<div>${label}</div>`).join("");
    return `<div class="gradient-scale"${attrs}${height ? ` style="height:${height}"` : ""}><div class="gradient-bar" style="background:linear-gradient(${gradient})">${bar}</div>` +
        `<div class="gradient-labels">${labels}</div></div>`;
}

// Bottom-corner controls stack upwards in the order they're added, so the hover info,
// added second, sits right on top of the legend.
export const legend = panel("bottomright", "map-legend");
export const info = panel("bottomright", "map-info");
map.on("mouseout", info.hide);
