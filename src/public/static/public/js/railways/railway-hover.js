// Hover text for the railways: lines, stations and platforms.

import { escapeHtml, fmt } from "../common/util.js";

// The functions describing a line, station or platform from its properties, as HTML, given
// index.json's categories.
export function railwayDescriber(categories) {
    // category property -> value -> its entry
    const labels = Object.fromEntries(Object.entries(categories)
        .map(([prop, c]) => [prop, new Map((c.values || []).map(v => [v.value, v]))]));

    // Lines and stations added in the user's project have ids of their own ("new-...").
    const isNew = id => String(id).startsWith("new-");
    const wayName = id => isNew(id) ? null : `OSM way ${escapeHtml(id)}`;
    const describeEdited = p => p.edited ? `<div><em>${isNew(p.id) ? "Added" : "Changed"} in your project</em></div>` : "";

    // "25000;750" -> "25 kV / 750 V"
    function formatVolts(volts) {
        return String(volts).split(";").map(v => {
            const n = Number(v);
            if (!Number.isFinite(n)) return escapeHtml(v);
            return n >= 1000 ? `${fmt.format(n / 1000)} kV` : `${fmt.format(n)} V`;
        }).join(" / ");
    }

    // A category value's label, or null.
    const label = (prop, value) => (labels[prop].get(value) || {}).label || null;

    // The names in one hover row (infra or about) of the categories that say they go in
    // it, in index.json's order: each's label, or the copied tag it prefers (hover_tag),
    // after its hover_prefix.
    function hoverRow(p, row) {
        return Object.entries(categories).filter(([, c]) => c.hover === row).map(([prop, c]) => {
            const text = c.hover_tag && p[c.hover_tag] ? escapeHtml(p[c.hover_tag]) : label(prop, p[prop]);
            return text && c.hover_prefix ? `${c.hover_prefix} ${text}` : text;
        }).filter(Boolean);
    }

    // A line that isn't open: its status, then only what's recorded, as most isn't.
    function describeNotOpen(p) {
        const known = [
            p.mph ? `${fmt.format(p.mph)} mph` : null,
            p.elec && p.elec !== "none" ? label("elec", p.elec) : null,
            p.struct ? label("struct", p.struct) : null,
        ].filter(Boolean);
        const dates = [p.opened ? `Opened ${p.opened}` : null, p.closed ? `Closed ${escapeHtml(p.closed)}` : null].filter(Boolean);
        const about = [...hoverRow(p, "about"), p.elr ? `ELR ${escapeHtml(p.elr)}` : null, p.id ? wayName(p.id) : null];
        return `<strong>${p.name ? escapeHtml(p.name) : "Unnamed line"}</strong><br>${label("status", p.status)}<br>` +
            (known.length ? `${known.join(" &middot; ")}<br>` : "") +
            (dates.length ? `${dates.join(" &middot; ")}<br>` : "") +
            `<span class="text-muted">${about.filter(Boolean).join(" &middot; ")}</span>` + describeEdited(p);
    }

    function describe(p) {
        if (p.status && p.status !== "open") return describeNotOpen(p);
        // A route section's tracks can have different speeds: fast and slow lines.
        const speed = !p.mph ? "speed not recorded"
            : (p.mph_min ? `${fmt.format(p.mph_min)}–${fmt.format(p.mph)} mph` : `${fmt.format(p.mph)} mph`)
                + (p.tilt ? ` (${fmt.format(p.tilt)} tilting)` : "");
        // The voltage tagged on this line, or else the usual one. (A mixed section's
        // voltage would be just one of its tracks'.)
        const e = labels.elec.get(p.elec) || { label: "Electrification not recorded" };
        const volts = p.volts && !e.mixed ? formatVolts(p.volts) : e.typical;
        const elec = volts ? `${e.label} (${volts})` : e.label;
        // In GB each track is usually its own line, carrying the route's count: say which
        // track it is and how many the route has, rather than "1 track".
        const track = p.track ? `${escapeHtml(p.track)}, ` : "";
        const tracks = p.route_tracks
            ? (p.route_tracks === 1 ? `${track}single-track route` : `${track}${fmt.format(p.route_tracks)}-track route`)
            : `${track}${fmt.format(p.tracks)} track${p.tracks === 1 ? "" : "s"}`;
        const infra = hoverRow(p, "infra").join(" &middot; ");
        const ids = [
            p.sec ? "Route section" : null,
            p.opened ? `Opened ${p.opened}` : null,
            p.elr ? `ELR ${escapeHtml(p.elr)}` : null,
            p.lor ? `Route code ${escapeHtml(p.lor)}` : null,
            p.id ? wayName(p.id) : null,
        ];
        return `<strong>${p.name ? escapeHtml(p.name) : "Unnamed line"}</strong><br>` +
            `${tracks} &middot; ${speed}<br>` +
            `${elec}<br>` +
            (infra ? `${infra}<br>` : "") +
            `<span class="text-muted">${[...hoverRow(p, "about"), ...ids].filter(Boolean).join(" &middot; ")}</span>` + describeEdited(p);
    }

    // "OSM node 123" or "OSM way 123", for a station's id ("n123", "w123").
    const osmName = id => isNew(id) ? null : `OSM ${id[0] === "n" ? "node" : "way"} ${escapeHtml(id.slice(1))}`;
    const STATION_KINDS = {
        rail: "Station", narrow_gauge: "Narrow gauge station",
        subway: "Underground / metro station", light_rail: "Light rail station",
        tram: "Tram station", miniature: "Miniature railway station",
        monorail: "Monorail station", funicular: "Funicular station",
    };
    const PLACE_NAMES = {
        tram_stop: "Tram stop", closed: "Closed station",
        signal_box: "Signal box", depot: "Depot or workshop", turntable: "Turntable",
    };
    const STEP_FREE = { yes: "Wheelchair accessible", limited: "Limited wheelchair access", no: "Not wheelchair accessible" };

    function describeStation(p) {
        const kind = PLACE_NAMES[p.place]
            || (p.her ? "Heritage railway station" : STATION_KINDS[p.stn_kind] || "Station");
        const plats = p.plats ? ` &middot; ${fmt.format(p.plats)} platform${p.plats === 1 ? "" : "s"}` : "";
        const by = [p.operator, p.network && p.network !== p.operator ? p.network : null].filter(Boolean).map(escapeHtml);
        const about = [p.wc ? STEP_FREE[p.wc] : null, osmName(p.id)].filter(Boolean);
        return `<strong>${p.name ? escapeHtml(p.name) : PLACE_NAMES[p.place] ? "Unnamed" : "Unnamed station"}</strong>${p.crs ? ` (${escapeHtml(p.crs)})` : ""}<br>` +
            `${kind}${plats}<br>` +
            (by.length ? `${by.join(" &middot; ")}<br>` : "") +
            `<span class="text-muted">${about.join(" &middot; ")}</span>` + describeEdited(p);
    }

    // The usual lengths of Britain's main-line coaches, in metres: 20 m (most commuter
    // trains in the south), 23 m (most others) and 26 m (the newest intercity trains).
    const COACH_LENGTHS_M = [20, 23, 26];

    // How many coaches fit along a platform. Only for ordinary trains: trams', metros' and
    // narrow-gauge railways' vehicles vary too much.
    function describeCoaches(p) {
        if (!p.len || p.kind !== "rail") return null;
        const fits = COACH_LENGTHS_M.map(m => [Math.floor(p.len / m), m]).filter(([n]) => n);
        if (!fits.length) return "Shorter than one coach";
        return "Fits " + fits.map(([n, m], i) =>
            `${fmt.format(n)}${i ? "" : ` coach${n === 1 ? "" : "es"}`} of ${m} m`).join(", ");
    }

    // "About 240 m long, 4.2 m wide (2.5–6 m)": the range only where the width varies by 1 m or more.
    function describeSize(p) {
        const varies = p.wid_max - p.wid_min >= 1;
        const size = [
            p.len ? `${fmt.format(p.len)} m long` : null,
            p.wid ? `${fmt.format(p.wid)} m wide${varies ? ` (${fmt.format(p.wid_min)}&ndash;${fmt.format(p.wid_max)} m)` : ""}` : null,
        ].filter(Boolean);
        return size.length ? `About ${size.join(", ")}` : null;
    }

    function describePlatform(p) {
        const refs = (p.ref || "").split(/[;,]/).map(r => r.trim()).filter(Boolean).map(escapeHtml);
        const title = !refs.length ? "Platform"
            : refs.length === 1 ? `Platform ${refs[0]}`
                : `Platforms ${refs.slice(0, -1).join(", ")} and ${refs[refs.length - 1]}`;
        const about = [p.name ? escapeHtml(p.name) : null, p.cov ? "Covered" : null, `OSM way ${escapeHtml(p.id)}`].filter(Boolean);
        const size = [describeSize(p), describeCoaches(p)].filter(Boolean).map(line => `${line}<br>`).join("");
        return `<strong>${title}</strong>${p.stn ? `<br>${escapeHtml(p.stn)}` : ""}<br>` + size +
            `<span class="text-muted">${about.join(" &middot; ")}</span>`;
    }

    return { describe, describeStation, describePlatform };
}
