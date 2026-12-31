"""Railway stations and their platforms, from OpenStreetMap.

Stations: nodes, or outlines (taken at their middle), tagged railway=station or
railway=halt (a request stop). Tram stops are railway=tram_stop, so they're never read; a
station is also left out if its station tag says it's for trams, funiculars or miniature
railways, if it's tagged disused, or if none of the railways the map shows (see
build_railways) passes within STATION_TRACK_M of it.

Each station's properties (see station_properties and match_stations):
  id      "n" or "w" and its OSM node or way id
  name, crs (ref:crs, its three-letter code), operator, network: as tagged
  kind    the kind of railway (railway_categories.json's kind values): from its station tag
          (subway, light_rail), or else the nearest track's
  her     1 for a heritage railway's station: tagged so, or beside a heritage line
  wc      wheelchair access as tagged: yes, limited or no
  plats   its number of platforms, where any are mapped (see platform_count)
and the line properties the map's legend filters by (FILTERED_PROPS: speed, electrification
and so on) of one of the lines through it: the tracks its platforms are beside (see
tracks_beside), so not a line that passes, or tunnels under, without stopping. A station with
no platforms mapped has the running lines (or else any tracks) within STATION_LINE_M of its
nearest instead. Either way, only those of its own sort (heritage or not) where there are any. A
station is written once for each different set of them its lines have, so the map shows it
while any of its lines is shown (see station_variants).

Platforms: ways tagged railway=platform, or public_transport=platform for trains (train,
subway or light_rail=yes); closed ways are outlines, others lines along the platform edge.
Each goes with the nearest station within PLATFORM_STATION_M, one of its own kind if there
is one; a platform with no station near it (disused, mostly) is left out. Properties:
  id      its OSM way id
  pf      1, marking a platform
  ref     its platform number(s) as tagged ("1", "2;3" for an island platform)
  name    as tagged, if it isn't just "Platform 1"
  stn     its station's name
  cov     1 if it's covered
and the filtered line properties of the track beside it (see tracks_beside; or else the
nearest within PLATFORM_TRACK_M, or its station's first line), so it's hidden with that track.
"""

import math
import re
from collections import defaultdict

from ._categories import FILTERED_PROPS
from ._track_groups import metres_per_degree, point_segment

STATION_TAG_VALUES = ("station", "halt")   # railway=* values read as stations
SKIPPED_STATION_KINDS = {"tram", "funicular", "miniature", "monorail", "bus"}
STATION_TRACK_M = 250.0       # a station is kept only with one of the map's tracks this near
PLATFORM_STATION_M = 400.0    # a platform goes with a station at most this far from it
SAME_STATION_M = 300.0        # the same name and kind this near is one station mapped twice
STATION_LINE_M = 60.0         # a station's lines: those at most this much further than its nearest
PLATFORM_TRACK_M = 30.0       # a platform's track: the nearest this near
BESIDE_M = 4.5                # a track beside a platform is at most this far from its edge
BESIDE_SHARE = 0.1            # along at least this much of the edge (all round, for an outline)
BESIDE_STEP_M = 10.0          # the edge is measured from points about this far apart
HERITAGE_USAGE = {"tourism", "heritage"}
TRAIN_KINDS = {"rail", "narrow_gauge"}
_CELL_M = 1000.0


def _xy(lon, lat):
    """Metres on one flat projection for all of GB: true enough over a few hundred metres."""
    return lon * metres_per_degree(lat)[0], lat * 110540.0


def _cells(minx, miny, maxx, maxy):
    """The _CELL_M grid cells a box of projected metres touches."""
    return [(gx, gy) for gx in range(math.floor(minx / _CELL_M), math.floor(maxx / _CELL_M) + 1)
            for gy in range(math.floor(miny / _CELL_M), math.floor(maxy / _CELL_M) + 1)]


def _yes(value):
    return value not in (None, "", "no")


def is_platform(tags):
    """Whether a way's tags make it a railway platform (not a bus or tram one)."""
    if any(_yes(tags.get(k)) for k in ("disused", "abandoned")) or tags.get("disused:railway"):
        return False
    if tags.get("railway") == "platform":
        return True
    return tags.get("public_transport") == "platform" and any(
        tags.get(k) == "yes" for k in ("train", "subway", "light_rail"))


def station_properties(osm_id, tags):
    """The properties a station gets straight from its tags, or None for one the map leaves
    out (for trams and the like, or disused). Its kind, heritage and platform count come later,
    from what's around it (see match_stations)."""
    if tags.get("railway") not in STATION_TAG_VALUES:
        return None
    if tags.get("station") in SKIPPED_STATION_KINDS or _yes(tags.get("disused")) or _yes(tags.get("abandoned")):
        return None
    props = {"id": osm_id}
    for prop, tag in (("name", "name"), ("crs", "ref:crs"), ("operator", "operator"), ("network", "network")):
        if tags.get(tag):
            props[prop] = tags[tag]
    if tags.get("wheelchair") in ("yes", "limited", "no"):
        props["wc"] = tags["wheelchair"]
    if tags.get("usage") in HERITAGE_USAGE or _yes(tags.get("railway:preserved")):
        props["her"] = 1
    return props


def tagged_kind(tags):
    """The kind of railway a station's or platform's tags say it's for, or None."""
    if tags.get("station") in ("subway", "light_rail"):
        return tags["station"]
    if tags.get("train") == "yes" or tags.get("station") == "train":
        return "rail"
    for kind in ("subway", "light_rail"):
        if tags.get(kind) == "yes":
            return kind
    return None


def platform_properties(osm_id, tags):
    """The properties a platform gets straight from its tags."""
    props = {"id": osm_id, "pf": 1}
    ref = tags.get("ref") or tags.get("railway:platform:ref") or tags.get("local_ref")
    if ref:
        props["ref"] = ref
    name = tags.get("name")
    if name and not re.fullmatch(r"(?i)platforms?\s*[\w;, &/-]*", name):
        props["name"] = name
    if _yes(tags.get("covered")) or tags.get("shelter") == "yes":
        props["cov"] = 1
    return props


def platform_refs(ref):
    """The platform numbers in a ref ("2;3", "1, 2", "4a") as a set, or empty."""
    return {r.strip() for r in re.split(r"[;,]", ref or "") if r.strip()}


def platform_count(platforms):
    """A station's number of platforms, from its platforms' properties: each number tagged,
    counted once (a platform mapped as an outline and an edge carries the same one), and one
    for each platform without one."""
    numbers = set()
    unnumbered = 0
    for p in platforms:
        refs = platform_refs(p.get("ref"))
        if refs:
            numbers |= refs
        else:
            unnumbered += 1
    return len(numbers) + unnumbered


def middle(coords):
    """The middle of a way's points: the mean of a line's, or of an outline's without its
    repeated last point."""
    pts = coords[:-1] if len(coords) > 3 and coords[0] == coords[-1] else coords
    return [sum(c[0] for c in pts) / len(pts), sum(c[1] for c in pts) / len(pts)]


class _SegmentIndex:
    """The tracks' segments near some points, for finding the nearest track to each."""

    def __init__(self, railways, points, reach):
        self.reach = reach
        wanted = set()
        for lon, lat in points:
            x, y = _xy(lon, lat)
            wanted.update(_cells(x - reach, y - reach, x + reach, y + reach))
        self.cells = defaultdict(list)
        for props, coords in railways:
            pts = [_xy(lon, lat) for lon, lat in coords]
            for (ax, ay), (bx, by) in zip(pts, pts[1:]):
                for cell in _cells(min(ax, bx), min(ay, by), max(ax, bx), max(ay, by)):
                    if cell in wanted:
                        self.cells[cell].append((props, ax, ay, bx, by))

    def within(self, lon, lat):
        """[(distance in metres, properties), ...] of the tracks within reach, nearest first,
        each once (at its nearest)."""
        x, y = _xy(lon, lat)
        r = self.reach
        found = {}
        for cell in _cells(x - r, y - r, x + r, y + r):
            for props, ax, ay, bx, by in self.cells.get(cell, ()):
                d = point_segment(x, y, ax, ay, bx, by)[0]
                if d <= r and (id(props) not in found or d < found[id(props)][0]):
                    found[id(props)] = (d, props)
        return sorted(found.values(), key=lambda n: n[0])

    def nearest(self, lon, lat):
        """(distance in metres, properties) of the nearest track within reach, or None."""
        near = self.within(lon, lat)
        return near[0] if near else None


def line_values(props):
    """A track's properties the map's legend filters by, as a dict."""
    return {k: props[k] for k in FILTERED_PROPS if k in props}


def is_heritage_line(props):
    """Whether a track is a heritage railway's (its usage category: tourism or heritage)."""
    return props.get("usage") == "tourism"


def layer_of(tags):
    """A way's OSM layer (0 is the ground, below it negative), or 0 if it has none."""
    try:
        return int(tags.get("layer", 0))
    except ValueError:
        return 0


def edge_points(coords):
    """Points about BESIDE_STEP_M apart along a platform's line or outline."""
    points = []
    for (alon, alat), (blon, blat) in zip(coords, coords[1:]):
        (ax, ay), (bx, by) = _xy(alon, alat), _xy(blon, blat)
        n = max(1, round(math.hypot(bx - ax, by - ay) / BESIDE_STEP_M))
        points += [(alon + (blon - alon) * (i + 0.5) / n, alat + (blat - alat) * (i + 0.5) / n) for i in range(n)]
    return points


def tracks_beside(points, layer, edges, layers):
    """The tracks a platform is beside, as [(distance in metres, properties), ...], nearest
    first: those within BESIDE_M of BESIDE_SHARE of its edge_points, on its level. The level
    is the layer nearest the platform's own, give or take one, as the two aren't always tagged
    alike; a tunnel far below is on another. edges: the tracks' _SegmentIndex; layers: each
    track's layer by id, where it isn't 0."""
    found = {}
    for point in points:
        for d, props in edges.within(*point):
            count, closest, _ = found.get(id(props), (0, d, props))
            found[id(props)] = (count + 1, min(closest, d), props)
    beside = [(d, props, abs(layers.get(props["id"], 0) - layer))
              for count, d, props in found.values() if count >= BESIDE_SHARE * len(points)]
    level = min((apart for _, _, apart in beside), default=0)
    return sorted(((d, props) for d, props, apart in beside if apart <= level + 1), key=lambda n: n[0])


def station_variants(near, heritage=False, reach=STATION_LINE_M):
    """The different sets of filtered line properties of a station's lines, from the tracks
    near it (within(), nearest first): the running lines (or else, where there are none, the
    sidings and the like) up to reach metres further than the nearest of them. Only lines of
    its own sort, where there are any: a heritage railway's station isn't shown by the main
    line it's beside, nor a main-line station by a heritage line."""
    own = [n for n in near if is_heritage_line(n[1]) == heritage] or near
    running = [n for n in own if "service" not in n[1]] or own
    closest = running[0][0]
    variants = []
    for d, props in running:
        values = line_values(props)
        if d <= closest + reach and values not in variants:
            variants.append(values)
    return variants


def _same_group(a, b):
    """Whether two kinds of railway are served by the same platforms: trains of either gauge,
    or each of the others alone."""
    return a == b or (a in TRAIN_KINDS and b in TRAIN_KINDS)


def match_stations(stations, platforms, railways, layers=None):
    """The stations and platforms for the map, from what was read from the extract.

    stations: [(id, tags, [lon, lat]), ...]; platforms: [(way id, tags, coords), ...];
    railways: the map's tracks, [(properties, coords), ...]; layers: {way id: OSM layer} of
    those not on layer 0.
    Returns ([(properties, [lon, lat], [filtered line properties, ...]), ...], [(properties,
    coords), ...]).
    """
    kept = []
    for osm_id, tags, point in stations:
        props = station_properties(osm_id, tags)
        if props is not None:
            kept.append((props, tags, point))
    tracks = _SegmentIndex(railways, [p for _, _, p in kept], STATION_TRACK_M)

    found = []
    for props, tags, point in kept:
        near = tracks.within(*point)
        if not near:
            continue
        track = near[0][1]
        # As tagged, or else the nearest track's; a main-line station takes its gauge from
        # the track, but not a metro line's kind from one passing it.
        kind = tagged_kind(tags)
        nearest = track.get("kind", "rail")
        if kind is None or (kind == "rail" and nearest in TRAIN_KINDS):
            kind = nearest
        props["kind"] = kind
        if is_heritage_line(track):
            props["her"] = 1
        found.append((props, point, near))
    found = _without_repeats(found)

    # Each platform goes with the nearest station within reach, preferring one of its kind.
    grid = defaultdict(list)
    for station in found:
        x, y = _xy(*station[1])
        grid[math.floor(x / _CELL_M), math.floor(y / _CELL_M)].append((station, x, y))
    matched = []                       # (platform's id, tags, coords, station, tracks beside)
    by_station = defaultdict(list)     # station id -> its platforms' properties
    lines = defaultdict(list)          # and the tracks beside them
    edges = _SegmentIndex(railways, [p for _, _, coords in platforms for p in edge_points(coords)], BESIDE_M)
    nearby = _SegmentIndex(railways, [middle(coords) for _, _, coords in platforms], PLATFORM_TRACK_M)
    for way_id, tags, coords in platforms:
        x, y = _xy(*middle(coords))
        want = tagged_kind(tags)
        best = None
        r = PLATFORM_STATION_M
        for cell in _cells(x - r, y - r, x + r, y + r):
            for station, sx, sy in grid.get(cell, ()):
                d = math.hypot(sx - x, sy - y)
                if d > r:
                    continue
                # Rank: of the platform's kind (where it says) first, then nearest.
                rank = (0 if want is None or _same_group(want, station[0]["kind"]) else 1, d)
                if best is None or rank < best[0]:
                    best = (rank, station)
        if best is None:
            continue
        station = best[1][0]
        beside = tracks_beside(edge_points(coords), layer_of(tags), edges, layers or {})
        # A tram stop's platform may go with the station it's outside, but not its trams.
        if tags.get("tram") != "yes" or tagged_kind(tags):
            lines[station["id"]] += beside
        matched.append((way_id, tags, coords, station, beside))

    found = [(props, point, station_variants(lines[props["id"]], bool(props.get("her")), BESIDE_M)
              if lines[props["id"]] else station_variants(near, bool(props.get("her"))))
             for props, point, near in found]
    variants = {props["id"]: v for props, _, v in found}

    out_platforms = []
    for way_id, tags, coords, station, beside in matched:
        props = platform_properties(way_id, tags)
        if station.get("name"):
            props["stn"] = station["name"]
        track = beside[0] if beside else nearby.nearest(*middle(coords))
        props.update(line_values(track[1]) if track else variants[station["id"]][0])
        by_station[station["id"]].append(props)
        out_platforms.append((props, coords))

    for props, _, _ in found:
        count = platform_count(by_station.get(props["id"], ()))
        if count:
            props["plats"] = count
    return found, out_platforms


def _without_repeats(stations):
    """The stations, without a second one of the same name and kind within SAME_STATION_M (a
    station mapped as both a node and an outline, say). The one with most tags is kept."""
    groups = defaultdict(list)
    for station in stations:
        props = station[0]
        if props.get("name"):
            groups[props["name"], props["kind"]].append(station)
    dropped = set()
    for group in groups.values():
        group.sort(key=lambda s: (-len(s[0]), s[0]["id"]))
        for i, (a, pa, _) in enumerate(group):
            if id(a) in dropped:
                continue
            ax, ay = _xy(*pa)
            for b, pb, _ in group[i + 1:]:
                bx, by = _xy(*pb)
                if math.hypot(ax - bx, ay - by) <= SAME_STATION_M:
                    dropped.add(id(b))
    return [s for s in stations if id(s[0]) not in dropped]
