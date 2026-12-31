// The map's colourings, from map_data/colour_maps.json, which the page holds a copy of. (The
// railways' are in railway_categories.json.)
//
// colourings are the ones to choose from, in the picker's order. Fields of each:
//   key            its name in links and saved settings (no hyphens: they come before an option)
//   type           what draws it: areas (areas.js) or elevation (elevation.js)
//   label, title   its name in the picker, and its legend's title
//   stops          its scale, lowest first. For areas, the numbers per km² it's labelled at,
//                  evenly spaced from the lightest colour to the strongest. For elevation,
//                  [[metres, colour], ...], blended between: the first is below sea level (the
//                  Fens go down to about -2.75 m), and the last is Ben Nevis.
// and for areas, where a path says where in the data a number for each zone is: zones.… in
// zones.json, or jobs.… in build_jobs's index.json:
//   count          the paths of what's counted, added up; the colour is by how many per km²
//   unit           what they are, for the hover readout
//   data           the files needed besides the zones' (see SOURCES in areas.js)
//   subtitle, note  under the legend's title, and under its scale. These and count can have
//                  {paths} filled in from the data, or {option.…} from the option chosen
//   output_areas   for one that output areas take over when zoomed in: the property in their
//                  tiles that has their number per km². Their subtitle is worked out
//   options        a choice within it: label, from (the path of the list: [{ key, label, ... }]),
//                  default (a key) and stops (key -> its own scale). Single industries have
//                  about a tenth of all jobs, so their scale is a tenth of the one for all
//   hover          the readout, below the number per km²: total (true for the count itself),
//                  name (a path), rows ([{ label, value: path, percent_of: paths, multiplied }]),
//                  and code (true for the area's code and census) or note. One with options
//                  has a row for each
//
// station_distance is how every areas colouring is coloured by distance to a station:
//   colours    the colours at some distances, nearest first, each a ramp from the least in an
//              area to the most, blended between both ways. dense_km is the distance where
//              it's densest, only for a gradient that's stricter there.
//   gradients  the ones to choose from: label (in the picker), note (under the legend), ticks
//              (the km its legend marks), strongest (how far up the ramps the densest areas
//              go: 1 for all the way to dark), and stricter, for one that turns red closer to
//              a station where there's a lot in an area: from sparse_times each km to its
//              dense_km, by equal ratios, over the from to to part of the scale up (0.3 is
//              about 200 people per km²; to is past the top, 1, so nowhere is fully strict).
//              Raise these for less red outside the densest areas.
export const COLOUR_MAPS = JSON.parse(document.getElementById("colour-maps").textContent);

// "#rrggbb" as [r, g, b].
export const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
