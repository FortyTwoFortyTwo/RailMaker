"""Railway stations, their platforms and other railway places, from OpenStreetMap.

Stations: nodes, or outlines (taken at their middle), tagged railway=station or
railway=halt (a request stop), tram stops, closed stations, signal boxes, depots and
turntables: whatever lifecycle.place_of gives a place. An open one is left out if none
of the open railways the map shows (see build_railways) passes within STATION_TRACK_M of it,
and a closed one if an open station of its name is within REOPENED_M.

A station takes its lines from the main railways (KEPT_APART's kinds aside), unless its tags
say it's for one of those or there's nothing else there; a tram stop, from trams and light rail.
A station of only the Underground, a metro or light rail is a "metro" place; one it shares with
National Rail (Wimbledon, Sunderland) is a "station" (see is_metro_only).

Each station's properties (see station_properties and match_stations):
  id      "n" or "w" and its OSM node or way id
  place   what it is, one of the place category's values: station, metro, tram_stop, signal_box...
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
while any of its lines is shown (see station_variants). A closed station has only
its own status (and kind, if tagged), so it's shown and hidden with lines of that status.

Platforms: ways tagged railway=platform, or public_transport=platform for trains (train,
subway or light_rail=yes); closed ways are outlines, others lines along the platform edge.
Each goes with the nearest station within PLATFORM_STATION_M, one of its own kind if there
is one; a platform with no station near it (disused, mostly) is left out. Properties:
  id      its OSM way id
  pf      1, marking a platform
  ref     its platform number(s) as tagged ("1", "2;3" for an island platform)
  name    as tagged, if it isn't just "Platform 1"
  stn     its station's name
  place   and its station's place, so it's hidden with it
  cov     1 if it's covered
  len, wid, wid_min, wid_max   its length and width in metres, where known (see platform_size)
and the filtered line properties of the track beside it (see tracks_beside; or else the
nearest within PLATFORM_TRACK_M, or its station's first line), so it's hidden with that track.
"""

import math
import re
from collections import defaultdict

from .categories import FILTERED_PROPS, classify
from .lifecycle import STATUS_TAG, is_open, is_yes, place_of
from .platform_size import platform_size
from .track_groups import metres_per_degree, point_segment

KEPT_APART = {"tram", "miniature", "monorail", "funicular"}  # kinds a main-line station isn't on
TRAM_STOP_KINDS = {"tram", "light_rail"}
METRO_KINDS = {"subway", "light_rail"}
STOPS = ("station", "metro", "tram_stop")   # the places trains and trams stop, which have platforms
REOPENED_M = 500.0            # a closed station this near an open one of its name is the same one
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


def is_platform(tags):
    """Whether a way's tags make it a railway or tram platform (not a bus one)."""
    if any(is_yes(tags.get(k)) for k in ("disused", "abandoned")) or tags.get("disused:railway"):
        return False
    if tags.get("railway") == "platform":
        return True
    return tags.get("public_transport") == "platform" and any(
        tags.get(k) == "yes" for k in ("train", "subway", "light_rail", "tram"))


def station_properties(osm_id, tags):
    """The properties a station or other place gets straight from its tags, or None for one
    the map leaves out. Its kind, heritage and platform count come later, from what's around
    it (see match_stations)."""
    place = place_of(tags)
    if place is None or tags.get("station") == "bus":
        return None
    props = {"id": osm_id, "place": place[0]}
    for prop, tag in (("name", "name"), ("crs", "ref:crs"), ("operator", "operator"), ("network", "network")):
        if tags.get(tag):
            props[prop] = tags[tag]
    if tags.get("wheelchair") in ("yes", "limited", "no"):
        props["wc"] = tags["wheelchair"]
    if tags.get("usage") in HERITAGE_USAGE or is_yes(tags.get("railway:preserved")):
        props["her"] = 1
    return props


def tagged_kind(tags):
    """The kind of railway a station's or platform's tags say it's for, or None."""
    if tags.get("station") in ("subway", "light_rail", *KEPT_APART):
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
    if is_yes(tags.get("covered")) or tags.get("shelter") == "yes":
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
    """The tracks a platform is beside, and all those along it: ([(distance in metres,
    properties), ...], nearest first, [properties, ...]).

    Those beside it are within BESIDE_M of BESIDE_SHARE of its edge_points, on its level. The
    level is the layer nearest the platform's own, give or take one, as the two aren't always
    tagged alike; a tunnel far below is on another. Those along it are on that level and near
    any of its edge: a track may be mapped in short lengths, each beside too little of it.
    edges: the tracks' _SegmentIndex; layers: each track's layer by id, where it isn't 0."""
    found = {}
    for point in points:
        for d, props in edges.within(*point):
            count, closest, _ = found.get(id(props), (0, d, props))
            found[id(props)] = (count + 1, min(closest, d), props)
    near = [(count, d, props, abs(layers.get(props["id"], 0) - layer)) for count, d, props in found.values()]
    enough = BESIDE_SHARE * len(points)
    level = min((apart for count, _, _, apart in near if count >= enough), default=0)
    near = [n for n in near if n[3] <= level + 1]
    beside = sorted(((d, props) for count, d, props, _ in near if count >= enough), key=lambda n: n[0])
    return beside, [props for _, _, props, _ in near]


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


def near_own_kind(near, props, tags):
    """The tracks near a place (within(), nearest first) that may be its own: see the module's
    description. Any of them for a signal box, depot or turntable."""
    if props["place"] == "tram_stop":
        return [n for n in near if n[1].get("kind") in TRAM_STOP_KINDS]
    if props["place"] != "station":
        return near
    kind = tagged_kind(tags)
    if kind in KEPT_APART:
        return [n for n in near if n[1].get("kind") == kind] or near
    return [n for n in near if n[1].get("kind") not in KEPT_APART] or near


def is_metro_only(props):
    """Whether an open station is only for the Underground, a metro or light rail, going by its
    kind and as tagged: one shared with National Rail says so in its network, and has a
    National Rail code. (Codes starting with Z are the Underground's and DLR's own.)"""
    if props["place"] != "station" or props["kind"] not in METRO_KINDS:
        return False
    network = props.get("network", "")
    shared = "National Rail" in network or "London Overground" in network
    return not shared or props.get("crs", "Z").startswith("Z")


def closed_values(tags):
    """What the legend filters a closed station by: its status and kind."""
    status = place_of(tags)[1]
    values = {"status": status, "owner": classify("owner", {STATUS_TAG: status})}
    kind = tagged_kind(tags)
    return {**values, "kind": kind} if kind else values


def _same_group(a, b):
    """Whether two kinds of railway are served by the same platforms: trains of either gauge,
    or each of the others alone."""
    return a == b or (a in TRAIN_KINDS and b in TRAIN_KINDS)


def match_stations(stations, platforms, railways, layers=None):
    """The stations and platforms for the map, from what was read from the extract.

    stations: [(id, tags, [lon, lat]), ...]; platforms: [(way id, tags, coords), ...];
    railways: the map's tracks, [(properties, coords), ...]; layers: {way id: OSM layer} of
    those not on layer 0. Only open tracks count.
    Returns ([(properties, [lon, lat], [filtered line properties, ...]), ...], [(properties,
    coords), ...]).
    """
    railways = [line for line in railways if is_open(line[0])]
    kept, closed = [], []
    for osm_id, tags, point in stations:
        props = station_properties(osm_id, tags)
        if props is not None:
            (closed if props["place"] == "closed" else kept).append((props, tags, point))
    tracks = _SegmentIndex(railways, [p for _, _, p in kept], STATION_TRACK_M)

    found = []
    for props, tags, point in kept:
        near = near_own_kind(tracks.within(*point), props, tags)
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
    for props, _, _ in found:
        if is_metro_only(props):
            props["place"] = "metro"
    places = [s for s in found if s[0]["place"] not in STOPS]
    found = [s for s in found if s[0]["place"] in STOPS]
    closed = _closed_stations(closed, found)

    # Each platform goes with the nearest station within reach, preferring one of its kind.
    grid = defaultdict(list)
    for station in found:
        x, y = _xy(*station[1])
        grid[math.floor(x / _CELL_M), math.floor(y / _CELL_M)].append((station, x, y))
    matched = []                       # (platform's id, tags, coords, station, tracks beside, size)
    by_station = defaultdict(list)     # station id -> its platforms' properties
    lines = defaultdict(list)          # and the tracks beside them
    edges = _SegmentIndex(railways, [p for _, _, coords in platforms for p in edge_points(coords)], BESIDE_M)
    nearby = _SegmentIndex(railways, [middle(coords) for _, _, coords in platforms], PLATFORM_TRACK_M)
    track_coords = {id(props): coords for props, coords in railways}
    for way_id, tags, coords in platforms:
        x, y = _xy(*middle(coords))
        want = tagged_kind(tags) or ("tram" if tags.get("tram") == "yes" else None)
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
        beside, along = tracks_beside(edge_points(coords), layer_of(tags), edges, layers or {})
        # A tram stop's platform may go with the station it's outside, but not its trams.
        if station["place"] == "tram_stop" or tags.get("tram") != "yes" or tagged_kind(tags):
            lines[station["id"]] += [n for n in beside
                                     if n[1].get("kind") not in KEPT_APART or station["kind"] in KEPT_APART]
        size = platform_size(tags, coords, [track_coords[id(props)] for props in along])
        matched.append((way_id, tags, coords, station, beside, size))

    found = [(props, point, station_variants(lines[props["id"]], bool(props.get("her")), BESIDE_M)
              if lines[props["id"]] else station_variants(near, bool(props.get("her"))))
             for props, point, near in found]
    variants = {props["id"]: v for props, _, v in found}

    out_platforms = []
    for way_id, tags, coords, station, beside, size in matched:
        props = {**platform_properties(way_id, tags), **size, "place": station["place"]}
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
    found += [(props, point, station_variants(near, is_heritage_line(near[0][1]))) for props, point, near in places]
    return found + closed, out_platforms


def _closed_stations(closed, stations):
    """The closed stations for match_stations, from [(properties, tags, point), ...], without
    those that are one of the open stations (reopened, or only their old building mapped
    apart)."""
    open_by_name = defaultdict(list)
    for props, point, _ in stations:
        if props.get("name"):
            open_by_name[props["name"].lower()].append(_xy(*point))
    out = []
    for props, tags, point in closed:
        x, y = _xy(*point)
        if any(math.hypot(ox - x, oy - y) <= REOPENED_M for ox, oy in open_by_name.get(props.get("name", "").lower(), ())):
            continue
        values = closed_values(tags)
        if "kind" in values:
            props["kind"] = values["kind"]
        out.append((props, point, [values]))
    return _without_repeats(out)


def _without_repeats(stations):
    """The stations, without a second one of the same name, place and kind within
    SAME_STATION_M (a station mapped as both a node and an outline, say, or a tram stop as one
    for each way). The one with most tags is kept."""
    groups = defaultdict(list)
    for station in stations:
        props = station[0]
        if props.get("name"):
            groups[props["name"], props["place"], props.get("kind")].append(station)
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
