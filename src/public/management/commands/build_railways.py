"""Build the railway lines of Great Britain, with track count, line speed and electrification.

Source: the newest Great Britain extract of OpenStreetMap from Geofabrik
(great-britain-latest.osm.pbf, ~2.2 GB, updated daily). © OpenStreetMap contributors, ODbL.

Kept: ways tagged railway=rail, light_rail, subway or narrow_gauge (so not disused,
abandoned, construction or proposed lines, and not trams). In GB each track is usually mapped
as its own way, so a way without a tracks tag counts as one track.

Each line's OSM tags are turned into these properties (see railway_properties):
  id      OSM way id
  kind    rail, light_rail, subway or narrow_gauge
  name    line name, if tagged
  usage   main, branch, industrial, tourism, ... (OSM usage=*), if tagged
  service siding, yard, spur or crossover (OSM service=*); absent on running lines
  tracks  number of tracks this way stands for (default 1)
  route_tracks
          number of running lines on the route the way is part of: OSM passenger_lines,
          which GB mappers put on each track, or else a tracks tag of 2 or more. (A tracks=1
          is no help: it's also put on each track of a double-track line.) Where neither is
          tagged, a running line gets its route sections' measured count (group_tracks).
  elr     Network Rail's Engineer's Line Reference (OSM ref), e.g. ECM1, if tagged
  track   which track this is (OSM railway:track_ref), e.g. Up Fast, if tagged
  mph     line speed in mph, or absent if not tagged
  elec    electrification: one of ELECTRIFICATION
  volts   voltage(s), as tagged, if any

Route sections: the running lines' tracks are also grouped into one centreline per route,
cut into sections by track count, line speed and electrification (see _track_groups). A
section has the properties above, except id, service and track, and also:
  sec     1, marking a section
  mph_min the lowest line speed of its tracks, where they differ (mph is the highest)
  ways    the OSM way ids of its tracks, to tie edits to the tracks they were made on
Its tracks and route_tracks are both the route's track count, so the map's width and colour
expressions work the same for sections and tracks; elec may be "mixed".

Output, in public/static/public/data/railways/:
  index.json      The manifest: block size, the zoom detail blocks are used from, the blocks
                  that exist, and the source date.
  overview.geojson  The route sections, simplified for small scales. To keep it small,
                  sections with the same properties in the same OVERVIEW_CELL_DEG square are
                  merged into one MultiLineString, keeping only the OVERVIEW_PROPS the map
                  shows.
  blocks/{bx}_{by}.geojson
                  The route sections and every track (sidings and yards too), at full detail,
                  split into BLOCK_DEG squares of longitude and latitude. Block (bx, by)
                  covers longitudes bx*size.. and latitudes by*size.. A line crossing a block
                  edge is in each block it touches (whole, not cut), so the map drops repeats
                  by feature id: a track's OSM way id, or minus a section's number.

Usage:
    python manage.py build_railways [--cache-dir DIR]

The download goes to a temporary folder that is deleted afterwards. Pass --cache-dir to keep
it between runs instead; delete it from there to pick up newer data.
"""

import json
import math
import re
import shutil
import tempfile
from collections import defaultdict
from contextlib import nullcontext
from pathlib import Path

from django.core.management.base import BaseCommand, CommandError

from ._sources import CACHE_DIR_HELP, DATA_DIR, download
from ._track_groups import agreement, group_tracks, metres_per_degree, point_segment

GB_EXTRACT_URL = "https://download.geofabrik.de/europe/great-britain-latest.osm.pbf"
OUTPUT_DIR = DATA_DIR / "railways"

RAILWAY_KINDS = ("rail", "light_rail", "subway", "narrow_gauge")
# Electrification, as the map colours it.
ELECTRIFICATION = (
    "ac_overhead",     # overhead line, AC (25 kV 50 Hz on the main lines)
    "dc_overhead",     # overhead line, DC (1500 V on the Tyne and Wear Metro)
    "dc_third_rail",   # third rail, DC (750 V in the south east and Merseyside)
    "dc_fourth_rail",  # fourth rail, DC (630 V on the London Underground)
    "dual",            # overhead line and third rail both
    "other",           # electrified, but the system isn't tagged or is unusual
    "mixed",           # a route section whose tracks differ
    "none",            # not electrified
    "unknown",         # electrification not tagged
)

COORD_DECIMALS = 5          # ~1 m
OVERVIEW_COORD_DECIMALS = 4 # ~10 m
OVERVIEW_CELL_DEG = 1.0
OVERVIEW_PROPS = ("sec", "kind", "name", "usage", "elr", "tracks", "route_tracks", "elec", "mph", "mph_min", "volts")
DETAIL_TOLERANCE_M = 1.0    # simplification of the detail blocks
OVERVIEW_TOLERANCE_M = 25.0 # and of the overview (a pixel is ~90 m at zoom 10)
BLOCK_DEG = 0.25
DETAIL_MIN_ZOOM = 11        # the map uses the blocks from this zoom, the overview below it
TRACKS_MIN_ZOOM = 14        # and shows the tracks themselves, not route sections, from this one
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


def _numbers(value):
    out = []
    for part in (value or "").split(";"):
        try:
            out.append(float(part.strip()))
        except ValueError:
            out.append(None)
    return out


def classify_electrification(electrified, voltage=None, frequency=None):
    """One of ELECTRIFICATION, from OSM's electrified, voltage and frequency tags."""
    if not electrified:
        return "unknown"
    systems = [s.strip().lower() for s in electrified.split(";") if s.strip()]
    if systems == ["no"]:
        return "none"
    volts, hertz = _numbers(voltage), _numbers(frequency)

    def is_ac(i):
        f = hertz[i] if i < len(hertz) else (hertz[0] if len(hertz) == 1 else None)
        v = volts[i] if i < len(volts) else (volts[0] if len(volts) == 1 else None)
        if f is not None:
            return f > 0
        # Nearly all GB overhead line is 25 kV AC, so that's assumed when nothing is tagged.
        return v is None or v >= 6000

    kinds = set()
    for i, system in enumerate(systems):
        if system == "contact_line":
            kinds.add("ac_overhead" if is_ac(i) else "dc_overhead")
        elif system == "rail":
            kinds.add("dc_third_rail")
        elif system == "4th_rail":
            kinds.add("dc_fourth_rail")
        elif system != "no":  # "yes", or a system we don't know
            kinds.add("other")
    if not kinds:
        return "none"
    if len(kinds) == 1:
        return kinds.pop()
    if any(k.endswith("overhead") for k in kinds) and kinds & {"dc_third_rail", "dc_fourth_rail"}:
        return "dual"
    return "other"


def railway_properties(osm_id, tags):
    """The map's properties for one railway way, from its OSM tags (a dict)."""
    props = {
        "id": osm_id,
        "kind": tags.get("railway"),
        "tracks": parse_tracks(tags.get("tracks")),
        "elec": classify_electrification(tags.get("electrified"), tags.get("voltage"), tags.get("frequency")),
    }
    speed = parse_speed_mph(tags.get("maxspeed"))
    if speed is None:  # some lines tag each direction instead
        speeds = [parse_speed_mph(tags.get(k)) for k in ("maxspeed:forward", "maxspeed:backward")]
        speed = max((s for s in speeds if s is not None), default=None)
    if speed is not None:
        props["mph"] = speed
    route_tracks = parse_route_tracks(tags.get("passenger_lines"), tags.get("tracks"))
    if route_tracks is not None:
        props["route_tracks"] = route_tracks
    for key, prop in (("name", "name"), ("usage", "usage"), ("service", "service"), ("voltage", "volts"),
                      ("ref", "elr"), ("railway:track_ref", "track")):
        if tags.get(key):
            props[prop] = tags[key]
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
def read_railways(pbf_path, log):
    """[(properties, [[lon, lat], ...]), ...] for every railway way in the extract.

    Two passes, so only the railway nodes' locations are held in memory: the ways first,
    noting the nodes they use, then those nodes.
    """
    import osmium  # only needed for building, so imported here

    ways = []
    tracker = osmium.IdTracker()
    railway_filter = osmium.filter.TagFilter(*(("railway", kind) for kind in RAILWAY_KINDS))
    for way in osmium.FileProcessor(str(pbf_path), osmium.osm.WAY).with_filter(railway_filter):
        tags = {tag.k: tag.v for tag in way.tags}
        ways.append((way.id, tags, [n.ref for n in way.nodes]))
        tracker.add_references(way)
    log(f"  {len(ways):,} railway ways; reading their nodes")

    locations = {}
    for node in osmium.FileProcessor(str(pbf_path), osmium.osm.NODE).with_filter(tracker.id_filter()):
        if node.location.valid():
            locations[node.id] = (node.location.lon, node.location.lat)

    railways = []
    for osm_id, tags, refs in ways:
        coords = [locations[r] for r in refs if r in locations]
        if len(coords) >= 2:
            railways.append((railway_properties(osm_id, tags), coords))
    return railways


def osm_timestamp(pbf_path):
    import osmium

    header = osmium.FileProcessor(str(pbf_path), osmium.osm.NOTHING).header
    return header.get("osmosis_replication_timestamp") or None


# --------------------------------------------------------------------- output
def write_railways(railways, sections, output_dir, source):
    """Write the overview, the blocks and index.json.

    railways and sections are [(properties, coords), ...]: the tracks, and the route sections.
    """
    tmp_dir = output_dir.with_name(output_dir.name + ".tmp")
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    (tmp_dir / "blocks").mkdir(parents=True)

    overview = defaultdict(list)  # (cell, OVERVIEW_PROPS) -> lines
    blocks = defaultdict(list)
    lines = [(props, coords, props["id"]) for props, coords in railways]
    lines += [(props, coords, -n) for n, (props, coords) in enumerate(sections, 1)]
    for props, coords, fid in lines:
        detail = rounded(simplify(coords, DETAIL_TOLERANCE_M))
        if len(detail) < 2:
            continue
        for key in blocks_touched(detail):
            blocks[key].append(feature(props, detail, fid=fid))
        if props.get("sec"):
            coarse = rounded(simplify(detail, OVERVIEW_TOLERANCE_M), OVERVIEW_COORD_DECIMALS)
            if len(coarse) >= 2:
                cell = (math.floor(coarse[0][0] / OVERVIEW_CELL_DEG), math.floor(coarse[0][1] / OVERVIEW_CELL_DEG))
                shared = tuple((k, props[k]) for k in OVERVIEW_PROPS if k in props)
                overview[cell, shared].append(coarse)

    overview_features = [feature(dict(shared), parts, "MultiLineString") for (_, shared), parts in overview.items()]
    write_geojson(tmp_dir / "overview.geojson", overview_features, {"source": source})
    for key, features in blocks.items():
        write_geojson(tmp_dir / "blocks" / f"{key}.geojson", features)
    (tmp_dir / "index.json").write_text(json.dumps({
        "source": source,
        "block_deg": BLOCK_DEG,
        "detail_min_zoom": DETAIL_MIN_ZOOM,
        "tracks_min_zoom": TRACKS_MIN_ZOOM,
        "blocks": sorted(blocks),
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
        parser.add_argument("--cache-dir", help=CACHE_DIR_HELP)

    def handle(self, *args, **options):
        try:
            import osmium  # noqa: F401
        except ImportError:
            raise CommandError("The railway build needs pyosmium: py -m pip install -r requirements.txt")

        cache_dir = options["cache_dir"]
        if cache_dir:
            self.stdout.write(f"Caching downloads in {cache_dir}")
        with nullcontext(cache_dir) if cache_dir else tempfile.TemporaryDirectory(prefix="railmaker-rail-") as folder:
            pbf = Path(folder) / GB_EXTRACT_URL.rsplit("/", 1)[-1]
            if not pbf.exists():
                self.stdout.write(f"Downloading {GB_EXTRACT_URL} (about 2 GB)")
            download(GB_EXTRACT_URL, pbf)

            timestamp = osm_timestamp(pbf)
            self.stdout.write(f"Reading railways from the OpenStreetMap extract{f' of {timestamp}' if timestamp else ''}")
            railways = read_railways(pbf, self.stdout.write)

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
        overview_count, block_count = write_railways(railways, sections, OUTPUT_DIR, source)
        self.stdout.write(self.style.SUCCESS(
            f"Wrote {len(railways):,} railway lines and {len(sections):,} route sections "
            f"({overview_count:,} in the overview, {block_count:,} blocks) to {OUTPUT_DIR} "
            f"({folder_size_mb(OUTPUT_DIR):.0f} MB)"
        ))
