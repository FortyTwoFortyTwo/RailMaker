"""Build the railway lines of Great Britain, with track count, line speed and electrification.

Source: the newest Great Britain extract of OpenStreetMap from Geofabrik
(great-britain-latest.osm.pbf, ~2.2 GB, updated daily). © OpenStreetMap contributors, ODbL.

Kept: ways whose railway tag is one the kind category names (in railway_categories.json: rail,
light_rail, subway, tram and so on), and those under construction, proposed, disused or closed,
which have a status saying so (see _lifecycle). In GB each track is usually mapped as its own
way, so a way without a tracks tag counts as one track.

Each line's OSM tags are turned into these properties (see railway_properties):
  id      OSM way id
  tracks  number of tracks this way stands for (default 1)
  route_tracks
          number of running lines on the route the way is part of: OSM passenger_lines,
          which GB mappers put on each track, or else a tracks tag of 2 or more. (A tracks=1
          is no help: it's also put on each track of a double-track line.) Where neither is
          tagged, a running line gets its route sections' measured count (group_tracks).
  mph     line speed in mph, or absent if not tagged (its colours: railway_categories.json)
  tilt    the same for tilting trains, where it's higher
  opened  the year it opened, where tagged
  the copied tags in railway_tags.json (name, elr, volts, track, operator, ...), as tagged
  the categories in railway_categories.json (elec, owner, protection, lgauge, struct,
          line, dir, kind, usage, service, status, ...), each one of its values, or absent where not
          known. A way with a service is a siding, yard or the like; without, a running line.

Route sections: the open running lines' tracks are also grouped into one centreline per route,
cut into sections by track count, line speed and each "cut" category (electrification; see
_track_groups). A section has tracks, route_tracks and mph, the copied tags and categories
whose "sections" says how it gets them from its tracks (see _categories.section_values),
and also:
  sec     1, marking a section
  mph_min the lowest line speed of its tracks, where they differ (mph is the highest)
  ways    the OSM way ids of its tracks, to tie edits to the tracks they were made on
Its tracks and route_tracks are both the route's track count, so the map's width and colour
expressions work the same for sections and tracks; elec may be "mixed". Lines that aren't
open aren't grouped: each is drawn as mapped, at every zoom.

Stations and platforms: read from the same extract, and tied to each other and to the
tracks in _stations (which describes their properties).

Output, in public/static/public/data/railways/:
  index.json      The manifest: when it was built (the map adds it to the other files' URLs, so
                  browsers don't show ones cached from an earlier build), block size, the zooms detail blocks, tracks, stations, their
                  names and platforms are shown from, the blocks that exist, the source date,
                  and the categories for the map.
  stations.geojson  Every station and other place, as a point: once for each set of its lines'
                  properties. Its own kind is stn_kind, as kind is one of its lines'.
  overview.geojson  The route sections, simplified for small scales, the running lines that
                  aren't open (their status isn't "open"), and the bridges and
                  tunnels of running lines at least OVERVIEW_STRUCT_MIN_M long (features with
                  st: 1 and a struct). To keep it small, sections with the same properties
                  in the same OVERVIEW_CELL_DEG square are merged into one MultiLineString,
                  keeping only the OVERVIEW_PROPS the map shows.
  blocks/{bx}_{by}.geojson
                  The route sections and every track (sidings and yards too), at full detail,
                  and the platforms (pf: 1; outlines, or lines where mapped as one), split
                  into BLOCK_DEG squares of longitude and latitude. Block (bx, by)
                  covers longitudes bx*size.. and latitudes by*size.. A line crossing a block
                  edge is in each block it touches (whole, not cut), so the map drops repeats
                  by feature id: a track's or platform's OSM way id, or minus a section's
                  number.

Usage:
    python manage.py build_railways [--cache-dir DIR] [--refresh]

The extract is kept in RAIL_CACHE_DIR (cache/ at the top of the repository, git-ignored), or
the folder --cache-dir names, and used again on later runs, along with the railway ways,
stations and platforms read from it. Pass --refresh to download the latest extract in its place.
"""

import json
import math
import pickle
import re
import shutil
import time
from collections import defaultdict
from pathlib import Path

from django.core.management.base import BaseCommand, CommandError

from ._categories import CLASSIFIED, RAILWAY_TAG_VALUES, SECTION_PROPS, classify, copied_tags, map_categories
from ._lifecycle import READ_KEYS, is_open, line_tags, place_of
from ._parallel import parallel_map
from ._sources import DATA_DIR, RAIL_CACHE_DIR, download
from ._stations import is_platform, layer_of, match_stations, middle
from ._track_groups import agreement, group_tracks, metres_per_degree, point_segment

GB_EXTRACT_URL = "https://download.geofabrik.de/europe/great-britain-latest.osm.pbf"
OUTPUT_DIR = DATA_DIR / "railways"

COORD_DECIMALS = 5          # ~1 m
OVERVIEW_COORD_DECIMALS = 4 # ~10 m
OVERVIEW_CELL_DEG = 1.0
OVERVIEW_STRUCT_MIN_M = 150  # shorter bridges and tunnels only appear from detail_min_zoom
PARALLEL_MIN_LINES = 2000    # fewer lines than this are simplified without worker processes
OVERVIEW_PROPS = ("sec", "tracks", "route_tracks", "mph", "mph_min", *SECTION_PROPS)
DETAIL_TOLERANCE_M = 1.0    # simplification of the detail blocks
OVERVIEW_TOLERANCE_M = 25.0 # and of the overview (a pixel is ~90 m at zoom 10)
BLOCK_DEG = 0.25
DETAIL_MIN_ZOOM = 11        # the map uses the blocks from this zoom, the overview below it
TRACKS_MIN_ZOOM = 14        # and shows the tracks themselves, not route sections, from this one
STATIONS_MIN_ZOOM = 10      # stations from this zoom
STATION_NAMES_MIN_ZOOM = 12 # and their names from this one
PLACES_MIN_ZOOM = 12        # tram stops, signal boxes, depots and turntables
PLACE_NAMES_MIN_ZOOM = 14
PLATFORMS_MIN_ZOOM = 15
PLATFORM_COORD_DECIMALS = 6 # ~10 cm: platforms are only a few metres wide
READ_FORMAT = 3             # what read_extract keeps; a change makes it read the extract again
KMH_PER_MPH = 1.609344


# ------------------------------------------------------------------ tag parsing
def parse_speed_mph(value):
    """Line speed in mph from an OSM maxspeed value ("75 mph", "120" km/h), or None."""
    if not value:
        return None
    best = None
    for part in value.split(";"):  # occasionally several, e.g. for different trains
        match = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*(mph|km/h|kmh|kph)?\s*", part, re.IGNORECASE)
        if not match:
            continue
        number = float(match.group(1))
        mph = number if (match.group(2) or "").lower() == "mph" else number / KMH_PER_MPH
        if 0 < mph < 300 and (best is None or mph > best):
            best = mph
    return round(best) if best is not None else None


def _int_in(value, lo, hi):
    """An OSM value as a whole number from lo to hi, or None."""
    try:
        number = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    return number if lo <= number <= hi else None


def parse_tracks(value):
    """Number of tracks from an OSM tracks value; 1 if absent or unreadable."""
    return _int_in(value, 1, 20) or 1


def parse_route_tracks(passenger_lines, tracks):
    """Running lines on the route, from OSM passenger_lines or a tracks tag of 2+; or None."""
    return _int_in(passenger_lines, 1, 30) or _int_in(tracks, 2, 30)


def parse_year(value):
    """The year of an OSM date ("1848", "1863-01-10", "~1850", "C19" -> None), or None."""
    match = re.search(r"(?<!\d)(1[789]\d\d|20\d\d)(?!\d)", value or "")
    return int(match.group(1)) if match else None


def railway_properties(osm_id, tags):
    """The map's properties for one railway way, from its OSM tags (a dict)."""
    tags = line_tags(tags) or tags
    # A way naming its track (railway:track_ref, "Up Main") is that one track, whatever its
    # tracks tag says: some carry the route's count there, and would be drawn as wide as it.
    tracks = 1 if tags.get("railway:track_ref") else parse_tracks(tags.get("tracks"))
    props = {"id": osm_id, "tracks": tracks, **copied_tags(tags)}
    speed = parse_speed_mph(tags.get("maxspeed"))
    if speed is None:  # some lines tag each direction instead
        speeds = [parse_speed_mph(tags.get(k)) for k in ("maxspeed:forward", "maxspeed:backward")]
        speed = max((s for s in speeds if s is not None), default=None)
    if speed is not None:
        props["mph"] = speed
    tilt = parse_speed_mph(tags.get("maxspeed:tilting"))
    if tilt is not None and tilt > (speed or 0):
        props["tilt"] = tilt
    opened = parse_year(tags.get("start_date"))
    if opened is not None:
        props["opened"] = opened
    route_tracks = parse_route_tracks(tags.get("passenger_lines"), tags.get("tracks"))
    if route_tracks is not None:
        props["route_tracks"] = route_tracks
    for prop in CLASSIFIED:
        found = classify(prop, tags)
        if found:
            props[prop] = found
    return props


# -------------------------------------------------------------------- geometry
def simplify(coords, tolerance_m):
    """Douglas-Peucker simplification of a [lon, lat] line, with the tolerance in metres."""
    if len(coords) < 3 or tolerance_m <= 0:
        return list(coords)
    kx, ky = metres_per_degree(sum(c[1] for c in coords) / len(coords))
    pts = [(c[0] * kx, c[1] * ky) for c in coords]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        worst, worst_d = None, tolerance_m
        for i in range(a + 1, b):
            d = point_segment(*pts[i], *pts[a], *pts[b])[0]
            if d > worst_d:
                worst, worst_d = i, d
        if worst is not None:
            keep[worst] = True
            stack.append((a, worst))
            stack.append((worst, b))
    return [c for c, k in zip(coords, keep) if k]


def rounded(coords, decimals=COORD_DECIMALS):
    out = []
    for lon, lat in coords:
        point = [round(lon, decimals), round(lat, decimals)]
        if not out or out[-1] != point:
            out.append(point)
    return out


def blocks_touched(coords):
    """Keys "bx_by" of the BLOCK_DEG blocks a line's bounding box touches."""
    lons = [c[0] for c in coords]
    lats = [c[1] for c in coords]
    return [
        f"{bx}_{by}"
        for bx in range(math.floor(min(lons) / BLOCK_DEG), math.floor(max(lons) / BLOCK_DEG) + 1)
        for by in range(math.floor(min(lats) / BLOCK_DEG), math.floor(max(lats) / BLOCK_DEG) + 1)
    ]


def feature(props, coords, geometry="LineString", fid=None):
    out = {"type": "Feature", "properties": props, "geometry": {"type": geometry, "coordinates": coords}}
    if fid is not None:
        out["id"] = fid
    return out


def write_geojson(path, features, metadata=None):
    data = {"type": "FeatureCollection", "features": features}
    if metadata:
        data["metadata"] = metadata
    path.write_text(json.dumps(data, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")


# ----------------------------------------------------------------- OSM reading
def read_extract(pbf_path, log, cache=False):
    """What the map needs from the extract: {"railways": [(properties, [[lon, lat], ...]),
    ...] for every railway way, "stations": [(id, tags, [lon, lat]), ...], "platforms":
    [(way id, tags, [[lon, lat], ...]), ...], "layers": {way id: OSM layer} for the railway
    ways not on layer 0}.

    With cache, what's read (ids, tags and coordinates, before they're turned into
    properties) is kept beside the extract, and used again while it's the same file: reading
    it takes a minute or two, the rest a few seconds.
    """
    cache_path = pbf_path.with_name(pbf_path.name + ".railways.pickle")
    stat = pbf_path.stat()
    key = (stat.st_size, stat.st_mtime_ns, RAILWAY_TAG_VALUES, READ_FORMAT)
    read = None
    if cache and cache_path.exists():
        with cache_path.open("rb") as f:
            cached_key, cached = pickle.load(f)
        if cached_key == key:
            read = cached
            log(f"  {len(read['ways']):,} railway ways, {len(read['stations']):,} stations and "
                f"{len(read['platforms']):,} platforms, as read before ({cache_path.name})")
    if read is None:
        read = _read(pbf_path, log)
        if cache:
            with cache_path.open("wb") as f:
                pickle.dump((key, read), f, protocol=pickle.HIGHEST_PROTOCOL)
    return {
        "railways": [(railway_properties(osm_id, tags), coords) for osm_id, tags, coords in read["ways"]],
        "stations": read["stations"],
        "platforms": read["platforms"],
        "layers": {osm_id: layer_of(tags) for osm_id, tags, _ in read["ways"] if layer_of(tags)},
    }


def _read(pbf_path, log):
    """{"ways", "platforms": [(id, tags, [[lon, lat], ...]), ...] for every railway way and
    platform with two or more located nodes, "stations": [(id, tags, [lon, lat]), ...] for
    every station or other place, node or outline}. Ways first, noting the nodes they use, then
    those nodes, so only theirs are held in memory; then the station nodes."""
    import osmium  # only needed for building, so imported here

    ways, platforms, areas = [], [], []
    tracker = osmium.IdTracker()
    way_filter = osmium.filter.KeyFilter("public_transport", *READ_KEYS)
    for way in osmium.FileProcessor(str(pbf_path), osmium.osm.WAY).with_filter(way_filter):
        tags = {tag.k: tag.v for tag in way.tags}
        if line_tags(tags) is not None:
            found = ways
        elif is_platform(tags):
            found = platforms
        elif place_of(tags) is not None:
            found = areas
        else:
            continue
        found.append((way.id, tags, [n.ref for n in way.nodes]))
        tracker.add_references(way)
    log(f"  {len(ways):,} railway ways and {len(platforms):,} platforms; reading their nodes")

    locations = {}
    for node in osmium.FileProcessor(str(pbf_path), osmium.osm.NODE).with_filter(tracker.id_filter()):
        if node.location.valid():
            locations[node.id] = (node.location.lon, node.location.lat)

    def located(found):
        out = []
        for osm_id, tags, refs in found:
            coords = [locations[r] for r in refs if r in locations]
            if len(coords) >= 2:
                out.append((osm_id, tags, coords))
        return out

    stations = [(f"w{osm_id}", tags, middle(coords)) for osm_id, tags, coords in located(areas)]
    station_filter = osmium.filter.KeyFilter(*READ_KEYS)
    for node in osmium.FileProcessor(str(pbf_path), osmium.osm.NODE).with_filter(station_filter):
        tags = {tag.k: tag.v for tag in node.tags}
        if node.location.valid() and place_of(tags) is not None:
            stations.append((f"n{node.id}", tags, [node.location.lon, node.location.lat]))
    log(f"  {len(stations):,} stations and other places")
    return {"ways": located(ways), "platforms": located(platforms), "stations": stations}


def osm_timestamp(pbf_path):
    import osmium

    header = osmium.FileProcessor(str(pbf_path), osmium.osm.NOTHING).header
    return header.get("osmosis_replication_timestamp") or None


# --------------------------------------------------------------------- output
def line_length_m(coords):
    """Length of a line of (lng, lat) points, in metres."""
    total = 0.0
    for (ax, ay), (bx, by) in zip(coords, coords[1:]):
        kx, ky = metres_per_degree((ay + by) / 2)
        total += math.hypot((bx - ax) * kx, (by - ay) * ky)
    return total


def _simplified(job):
    """(detail, coarse) for one line: its shape in the blocks, and in the overview, or None if
    it isn't in the overview. job: (coords, "line" for a section or a line that isn't
    open, "struct" for a bridge or tunnel of a running line (in the overview if at least
    OVERVIEW_STRUCT_MIN_M long), or None). A worker process's job (see parallel_map)."""
    coords, overview = job
    detail = rounded(simplify(coords, DETAIL_TOLERANCE_M))
    if len(detail) < 2 or not overview or (overview == "struct" and line_length_m(detail) < OVERVIEW_STRUCT_MIN_M):
        return detail, None
    return detail, rounded(simplify(detail, OVERVIEW_TOLERANCE_M), OVERVIEW_COORD_DECIMALS)


def platform_feature(props, coords):
    """A platform as a feature: an outline if its way is closed, else a line."""
    coords = rounded(coords, PLATFORM_COORD_DECIMALS)
    if len(coords) >= 4 and coords[0] == coords[-1]:
        return feature(props, [coords], "Polygon", fid=props["id"])
    return feature(props, coords, fid=props["id"])


def write_railways(railways, sections, stations, platforms, output_dir, source):
    """Write the overview, the blocks, the stations and index.json.

    railways, sections and platforms are [(properties, coords), ...]: the tracks, the route
    sections and the platforms; stations [(properties, [lon, lat], [filtered line properties,
    ...]), ...] (see _stations.match_stations).
    """
    tmp_dir = output_dir.with_name(output_dir.name + ".tmp")
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    (tmp_dir / "blocks").mkdir(parents=True)

    overview = defaultdict(list)  # (cell, OVERVIEW_PROPS) -> lines
    blocks = defaultdict(list)
    lines = [(props, coords, props["id"]) for props, coords in railways]
    lines += [(props, coords, -n) for n, (props, coords) in enumerate(sections, 1)]

    # Sections go in the overview, with running lines that aren't open (which have none), and
    # running lines' bridges and tunnels may.
    def in_overview(props):
        if "service" in props:
            return None
        if props.get("sec") or not is_open(props):
            return "line"
        return "struct" if props.get("struct") else None

    jobs = [(coords, in_overview(props)) for props, coords, _ in lines]
    shapes = parallel_map(_simplified, jobs, PARALLEL_MIN_LINES)
    for (props, _, fid), (detail, coarse) in zip(lines, shapes):
        if len(detail) < 2:
            continue
        for key in blocks_touched(detail):
            blocks[key].append(feature(props, detail, fid=fid))
        if coarse is None:
            continue
        if props.get("sec") or not is_open(props):
            shared = tuple((k, props[k]) for k in OVERVIEW_PROPS if k in props)
        else:
            shared = (("st", 1), ("struct", props["struct"]))
        if len(coarse) >= 2:
            cell = (math.floor(coarse[0][0] / OVERVIEW_CELL_DEG), math.floor(coarse[0][1] / OVERVIEW_CELL_DEG))
            overview[cell, shared].append(coarse)

    for props, coords in platforms:
        f = platform_feature(props, coords)
        for key in blocks_touched(coords):
            blocks[key].append(f)

    overview_features = [feature(dict(shared), parts, "MultiLineString") for (_, shared), parts in overview.items()]
    write_geojson(tmp_dir / "overview.geojson", overview_features, {"source": source})
    for key, features in blocks.items():
        write_geojson(tmp_dir / "blocks" / f"{key}.geojson", features)
    # Each station once for each different set of its lines' filtered properties (the same
    # id), so the map shows it while any of its lines is shown. Its own kind is renamed, as
    # its lines' take the name.
    def station_feature(n, props, point, values):
        own = {"stn_kind" if k == "kind" else k: v for k, v in props.items()}
        return feature({**own, **values}, rounded([point])[0], "Point", fid=n)

    write_geojson(tmp_dir / "stations.geojson", [
        station_feature(n, props, point, values)
        for n, (props, point, variants) in enumerate(stations, 1) for values in variants])
    (tmp_dir / "index.json").write_text(json.dumps({
        "source": source,
        "built": int(time.time()),
        "block_deg": BLOCK_DEG,
        "detail_min_zoom": DETAIL_MIN_ZOOM,
        "tracks_min_zoom": TRACKS_MIN_ZOOM,
        "stations_min_zoom": STATIONS_MIN_ZOOM,
        "station_names_min_zoom": STATION_NAMES_MIN_ZOOM,
        "places_min_zoom": PLACES_MIN_ZOOM,
        "place_names_min_zoom": PLACE_NAMES_MIN_ZOOM,
        "platforms_min_zoom": PLATFORMS_MIN_ZOOM,
        "blocks": sorted(blocks),
        "categories": map_categories(),
    }, separators=(",", ":")), encoding="utf-8")

    if output_dir.exists():
        shutil.rmtree(output_dir)
    tmp_dir.replace(output_dir)
    return sum(len(lines) for lines in overview.values()), len(blocks)


def folder_size_mb(folder):
    return sum(p.stat().st_size for p in Path(folder).rglob("*") if p.is_file()) / 1024 / 1024


class Command(BaseCommand):
    help = "Download the latest GB OpenStreetMap extract and write the railway lines for the map."

    def add_arguments(self, parser):
        parser.add_argument("--cache-dir", help=f"Keep the downloaded extract here between runs (default: {RAIL_CACHE_DIR}).")
        parser.add_argument("--refresh", action="store_true",
                            help="Download the latest extract, replacing the one kept from an earlier run.")

    def handle(self, *args, **options):
        try:
            import osmium  # noqa: F401
        except ImportError:
            raise CommandError("The railway build needs pyosmium: py -m pip install -r requirements.txt")

        pbf = Path(options["cache_dir"] or RAIL_CACHE_DIR) / GB_EXTRACT_URL.rsplit("/", 1)[-1]
        if options["refresh"] and pbf.exists():
            pbf.unlink()
        if pbf.exists():
            self.stdout.write(f"Using the extract kept in {pbf.parent} (--refresh for the latest)")
        else:
            self.stdout.write(f"Downloading {GB_EXTRACT_URL} (about 2 GB) to {pbf.parent}")
        download(GB_EXTRACT_URL, pbf)

        timestamp = osm_timestamp(pbf)
        self.stdout.write(f"Reading railways from the OpenStreetMap extract{f' of {timestamp}' if timestamp else ''}")
        read = read_extract(pbf, self.stdout.write, cache=True)
        railways = read["railways"]

        source = "© OpenStreetMap contributors (ODbL), Geofabrik Great Britain extract"
        if timestamp:
            source += f" of {timestamp[:10]}"
        self.stdout.write("Grouping tracks into route sections")
        sections, pairs = group_tracks(railways, self.stdout.write)
        points, agree, fewer, more = agreement(pairs)
        if points:
            self.stdout.write(
                f"  measured track counts match the tagged ones at {agree:.1%} of {points:,} points; "
                f"fewer at {fewer:.1%} (tracks far apart), more at {more:.1%} (mostly loops and "
                f"freight lines, which passenger_lines doesn't count)"
            )
        self.stdout.write("Tying platforms to stations")
        stations, platforms = match_stations(read["stations"], read["platforms"], railways, read["layers"])
        overview_count, block_count = write_railways(railways, sections, stations, platforms, OUTPUT_DIR, source)
        self.stdout.write(self.style.SUCCESS(
            f"Wrote {len(railways):,} railway lines, {len(sections):,} route sections, "
            f"{len(stations):,} stations and {len(platforms):,} platforms "
            f"({overview_count:,} in the overview, {block_count:,} blocks) to {OUTPUT_DIR} "
            f"({folder_size_mb(OUTPUT_DIR):.0f} MB)"
        ))
