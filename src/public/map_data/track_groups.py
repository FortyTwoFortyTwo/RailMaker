"""Group the tracks of each railway route into route sections, each with a track count.

In GB OpenStreetMap most tracks are mapped one per way, so a four-track main line is four
lines side by side. This turns them into one centreline per route, cut into sections where
the number of tracks, the line speed or a cut category (electrification) changes.

How:
  1. Open running lines (not sidings or yards) are grouped by route: by Engineer's Line Reference
     (ELR, OSM ref) where tagged, else by name, else by area. A track without an ELR that
     runs beside tracks with one (a loop mapped without its ref) joins their group. Only tracks in one group are
     ever merged, so two different routes running side by side stay separate.
  2. Each track is resampled every SAMPLE_M. At each sample a line is drawn across the
     route, REACH_M either side, and the tracks of the group it crosses running the same way
     (within PARALLEL_DEG) are found. Neighbouring tracks up to GAP_M apart form the route
     at that point: their number is the measured track count, and the middle of them the
     centreline point.
  3. Tracks are walked longest first. A sample whose centreline point is already drawn
     (within COVER_M of an earlier centreline) is skipped, so each route is drawn once; the
     others start a new centreline, joined to a nearby one (within JOIN_M) at its ends so
     junctions and way ends stay connected.
  4. Each centreline is cut into sections where the track count, the line speed or a "cut"
     category (in railway_categories.json: electrification) changes. A stretch shorter than MIN_SECTION_M takes its neighbours'
     values, so crossovers, platform loops and speed boards a few metres apart on each track
     don't break a route into slivers.

Track count: where the tracks carry a route count (route_tracks, from OSM passenger_lines),
that wins; otherwise the measured count is used. How often the two agree is reported, as a
check on the measuring. Each running track without a tagged count is then given the count it
was measured in for most of its length, so tracks (drawn zoomed in) and sections (zoomed out)
agree.

A track's own tracks tag should be how many tracks its line stands for, but some carry the
route's count on each track. A line with that many mapped lines across its route, itself
included, at half or more of its samples is taken as one track, so it isn't drawn as wide as
all of them.

Distances are in metres on a flat projection local to each group, accurate enough over the
few tens of metres the measuring spans.
"""

import math
from collections import Counter, defaultdict

from .categories import CUT_CATEGORIES, cut_values, mode, section_values
from .lifecycle import is_open
from .parallel import parallel_map

SAMPLE_M = 25.0
REACH_M = 40.0
GAP_M = 20.0          # island platforms and wide spacings put 10-20 m between tracks
PARALLEL_DEG = 20.0
COVER_M = 6.0
JOIN_M = 35.0
MIN_SECTION_M = 300.0       # platform loops are often 200-300 m
MIN_RUN_M = 30.0
SAME_TRACK_M = 1.0          # lines closer than this are one track: the next way along, or a junction
CELL_M = 25.0
PARALLEL_MIN_GROUPS = 200   # fewer routes than this are grouped in this process: starting
                            # worker processes costs more than it saves

_PARALLEL_COS = math.cos(math.radians(PARALLEL_DEG))


def metres_per_degree(lat):
    """(metres per degree of longitude, of latitude) at a latitude: a flat projection that's
    accurate over the few kilometres it's used across."""
    return 111320.0 * math.cos(math.radians(lat)), 110540.0


def group_key(props, coords, adopted=None):
    """Which route a running line belongs to, for grouping its tracks. adopted: an ELR for a
    track without one, from the tagged tracks it runs beside (see adopted_elrs)."""
    kind = props.get("kind")
    elr = props.get("elr") or adopted
    if elr:
        return (kind, "elr", elr)
    if props.get("name"):
        return (kind, "name", props["name"])
    lon, lat = coords[0]
    return (kind, "area", math.floor(lon), math.floor(lat))


class _Grid:
    """Items in square cells, for finding what's near a point."""

    def __init__(self, cell=CELL_M):
        self.cell = cell
        self.cells = defaultdict(list)

    def add(self, item, minx, miny, maxx, maxy):
        c = self.cell
        for gx in range(math.floor(minx / c), math.floor(maxx / c) + 1):
            for gy in range(math.floor(miny / c), math.floor(maxy / c) + 1):
                self.cells[gx, gy].append(item)

    def near(self, minx, miny, maxx, maxy):
        c = self.cell
        seen = set()
        for gx in range(math.floor(minx / c), math.floor(maxx / c) + 1):
            for gy in range(math.floor(miny / c), math.floor(maxy / c) + 1):
                for item in self.cells.get((gx, gy), ()):
                    if item not in seen:
                        seen.add(item)
                        yield item


def adopted_elrs(running):
    """{way id: ELR} for running lines without an ELR that run beside tracks with one: a loop
    or an extra running line mapped without its ref is still one of that route's tracks.

    A track adopts the ELR of the nearest tagged track (of its kind, and its name if both are
    named) within GAP_M and running the same way, at most of its points every SAMPLE_M.
    """
    untagged = [(props, coords) for props, coords in running if not props.get("elr")]
    if not untagged:
        return {}

    def project(coords):
        # x = lon * cos(lat): one projection for all of GB, true enough over GAP_M
        return [(lon * metres_per_degree(lat)[0], lat * 110540.0) for lon, lat in coords]

    # Only tagged tracks near an untagged one are indexed.
    coarse = 1000.0
    wanted = set()
    for _, coords in untagged:
        for x, y in project(coords):
            wanted.add((math.floor(x / coarse), math.floor(y / coarse)))
    tagged = []  # props of the tagged tracks indexed, by position (the grid holds positions)
    grid = _Grid()
    for props, coords in running:
        if not props.get("elr"):
            continue
        pts = project(coords)
        for (ax, ay), (bx, by) in zip(pts, pts[1:]):
            minx, miny, maxx, maxy = min(ax, bx), min(ay, by), max(ax, bx), max(ay, by)
            if any((gx, gy) in wanted
                   for gx in range(math.floor(minx / coarse), math.floor(maxx / coarse) + 1)
                   for gy in range(math.floor(miny / coarse), math.floor(maxy / coarse) + 1)):
                if not tagged or tagged[-1] is not props:
                    tagged.append(props)
                grid.add((len(tagged) - 1, ax, ay, bx, by), minx, miny, maxx, maxy)

    adopted = {}
    for props, coords in untagged:
        pts = _resample(project(coords), SAMPLE_M)
        if len(pts) < 2:
            continue
        found = Counter()
        for i, (px, py) in enumerate(pts):
            (sx, sy), (tx, ty) = pts[max(i - 1, 0)], pts[min(i + 1, len(pts) - 1)]
            length = math.hypot(tx - sx, ty - sy) or 1.0
            best = None
            for t, ax, ay, bx, by in grid.near(px - GAP_M, py - GAP_M, px + GAP_M, py + GAP_M):
                other = tagged[t]
                if other.get("kind") != props.get("kind"):
                    continue
                if props.get("name") and other.get("name") and other["name"] != props["name"]:
                    continue
                seg_len = math.hypot(bx - ax, by - ay)
                if seg_len == 0 or abs((bx - ax) * (tx - sx) + (by - ay) * (ty - sy)) / (seg_len * length) < _PARALLEL_COS:
                    continue
                d = point_segment(px, py, ax, ay, bx, by)[0]
                if d <= GAP_M and (best is None or d < best[0]):
                    best = (d, other["elr"])
            if best:
                found[best[1]] += 1
        if found:
            elr, n = found.most_common(1)[0]
            if n * 2 >= len(pts):
                adopted[props.get("id")] = elr
    return adopted


def _resample(pts, step):
    """Points every step metres along a polyline, from its start to its end."""
    out = [pts[0]]
    carry = 0.0  # distance along the current segment where the next point falls
    for (ax, ay), (bx, by) in zip(pts, pts[1:]):
        length = math.hypot(bx - ax, by - ay)
        if length == 0:
            continue
        d = step - carry
        while d < length:
            out.append((ax + (bx - ax) * d / length, ay + (by - ay) * d / length))
            d += step
        carry = length - (d - step)
    if out[-1] != pts[-1]:
        out.append(pts[-1])
    return out


def point_segment(px, py, ax, ay, bx, by):
    """(distance, x, y) from a point to the nearest point of a segment."""
    dx, dy = bx - ax, by - ay
    length2 = dx * dx + dy * dy
    t = 0.0 if length2 == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / length2))
    x, y = ax + t * dx, ay + t * dy
    return math.hypot(px - x, py - y), x, y


def _key_fields(members, tagged):
    """The values a section is cut on, for the tracks at one point of a route, given their
    tagged route count (or None)."""
    speeds = [m["mph"] for m in members if m.get("mph")]
    return (
        tagged or len(members),
        max(speeds) if speeds else None,
        min(speeds) if speeds else None,
        *cut_values(members),
    )


def _smooth(keys, min_samples):
    """Keys with stretches shorter than min_samples given their neighbours' values.

    The shortest short stretch goes first: it takes the value both its neighbours share, or
    else its longer neighbour's.
    """
    runs = []  # [key, length], in order
    for k in keys:
        if runs and runs[-1][0] == k:
            runs[-1][1] += 1
        else:
            runs.append([k, 1])
    while len(runs) > 1:
        i = min(range(len(runs)), key=lambda j: runs[j][1])
        if runs[i][1] >= min_samples:
            break
        prev = runs[i - 1] if i > 0 else None
        nxt = runs[i + 1] if i + 1 < len(runs) else None
        if prev and (not nxt or prev[0] == nxt[0] or prev[1] >= nxt[1]):
            prev[1] += runs.pop(i)[1]
            if nxt and nxt[0] == prev[0]:
                prev[1] += runs.pop(i)[1]
        else:
            nxt[1] += runs.pop(i)[1]
    return [k for k, n in runs for _ in range(n)]


def _group_sections(tracks, pairs, measured_counts, mapped_counts):
    """Sections for one group: [(props, [[lon, lat], ...]), ...]. tracks: [(props, coords)].

    Adds to pairs, a Counter of (tagged, measured) track counts at points with a tagged one,
    to measured_counts, {way id: Counter of the section counts it was sampled in}, and to
    mapped_counts, {way id: Counter of the lines mapped across the route at its samples}.
    """
    lat0 = sum(c[1] for _, coords in tracks for c in coords) / sum(len(coords) for _, coords in tracks)
    kx, ky = metres_per_degree(lat0)

    # Every track resampled, its segments indexed.
    lines = []  # per track: list of (x, y)
    segment_grid = _Grid()
    for tid, (_, coords) in enumerate(tracks):
        pts = _resample([(lon * kx, lat * ky) for lon, lat in coords], SAMPLE_M / 2)
        lines.append(pts)
        for i, ((ax, ay), (bx, by)) in enumerate(zip(pts, pts[1:])):
            segment_grid.add((tid, i), min(ax, bx), min(ay, by), max(ax, bx), max(ay, by))

    def measure(tid, i):
        """(members, lines side by side, centre x, y) of the route across track tid's point i.
        Lines meeting end to end or at a junction there are all members, but side by side
        they count once."""
        pts = lines[tid]
        px, py = pts[i]
        ax, ay = pts[max(i - 1, 0)]
        bx, by = pts[min(i + 1, len(pts) - 1)]
        length = math.hypot(bx - ax, by - ay) or 1.0
        dx, dy = (bx - ax) / length, (by - ay) / length
        nx, ny = -dy, dx
        ex, ey = px + nx * REACH_M, py + ny * REACH_M
        fx, fy = px - nx * REACH_M, py - ny * REACH_M
        offsets = {tid: 0.0}
        for other, j in segment_grid.near(min(ex, fx), min(ey, fy), max(ex, fx), max(ey, fy)):
            if other == tid:
                continue
            (sx, sy), (tx, ty) = lines[other][j], lines[other][j + 1]
            ux, uy = tx - sx, ty - sy
            seg_len = math.hypot(ux, uy)
            if seg_len == 0 or abs(ux * dx + uy * dy) / seg_len < _PARALLEL_COS:
                continue
            denom = nx * uy - ny * ux
            if abs(denom) < 1e-9:
                continue
            t = ((sx - px) * uy - (sy - py) * ux) / denom
            s = ((sx - px) * ny - (sy - py) * nx) / denom
            if 0.0 <= s <= 1.0 and abs(t) <= REACH_M:
                if other not in offsets or abs(t) < abs(offsets[other]):
                    offsets[other] = t
        # The route: tracks reachable from this one in steps of at most GAP_M.
        ordered = sorted(offsets.items(), key=lambda kv: kv[1])
        here = next(k for k, (t_id, _) in enumerate(ordered) if t_id == tid)
        lo = hi = here
        while lo > 0 and ordered[lo][1] - ordered[lo - 1][1] <= GAP_M:
            lo -= 1
        while hi + 1 < len(ordered) and ordered[hi + 1][1] - ordered[hi][1] <= GAP_M:
            hi += 1
        members = [t_id for t_id, _ in ordered[lo:hi + 1]]
        mid = (ordered[lo][1] + ordered[hi][1]) / 2
        beside, last = 0, None
        for _, t in ordered[lo:hi + 1]:
            if last is None or t - last > SAME_TRACK_M:
                beside, last = beside + 1, t
        return members, beside, px + nx * mid, py + ny * mid

    drawn = _Grid()  # centreline segments drawn so far

    def nearest_drawn(x, y, radius):
        best = None
        for ax, ay, bx, by in drawn.near(x - radius, y - radius, x + radius, y + radius):
            d, cx, cy = point_segment(x, y, ax, ay, bx, by)
            if d <= radius and (best is None or d < best[0]):
                best = (d, cx, cy)
        return best

    def draw(a, b):
        drawn.add((a[0], a[1], b[0], b[1]), min(a[0], b[0]), min(a[1], b[1]), max(a[0], b[0]), max(a[1], b[1]))

    runs = []  # each: list of (x, y, members or None for a join point)

    def finish(run):
        if len(run) >= 2:
            runs.append(run)

    order = sorted(range(len(tracks)), key=lambda t: -len(lines[t]))
    for tid in order:
        run = []
        # Samples every SAMPLE_M: every other resampled point, and the last one.
        indices = list(range(0, len(lines[tid]), 2))
        if indices[-1] != len(lines[tid]) - 1:
            indices.append(len(lines[tid]) - 1)
        for i in indices:
            members, beside, cx, cy = measure(tid, i)
            mapped_counts[tracks[tid][0]["id"]][beside] += 1
            # Starting a centreline looks further, for one to join; one query does for both.
            near = nearest_drawn(cx, cy, COVER_M if run else JOIN_M)
            if near and near[0] <= COVER_M:
                if run:  # close the gap to the centreline this one runs into
                    run.append((near[1], near[2], None))
                    draw(run[-2], run[-1])
                    finish(run)
                    run = []
                continue
            if near:
                run.append((near[1], near[2], None))
            run.append((cx, cy, members))
            if len(run) >= 2:
                draw(run[-2], run[-1])
            else:
                drawn.add((cx, cy, cx, cy), cx, cy, cx, cy)
        finish(run)

    # Cut each centreline into sections.
    sections = []
    min_samples = max(1, round(MIN_SECTION_M / SAMPLE_M))
    for run in runs:
        length = sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(run, run[1:]))
        sampled = [p for p in run if p[2] is not None]
        if length < MIN_RUN_M or not sampled:
            continue
        keys = []
        for p in sampled:
            members = [tracks[m][0] for m in p[2]]
            tagged = mode([m["route_tracks"] for m in members if m.get("route_tracks")])
            if tagged:
                pairs[tagged, len(members)] += 1
            keys.append(_key_fields(members, tagged))
        keys = _smooth(keys, min_samples)
        for p, key in zip(sampled, keys):
            for m in p[2]:
                measured_counts[tracks[m][0]["id"]][key[0]] += 1
        # Join points take the key of the sample next to them.
        full_keys, members_at, k = [], [], 0
        for p in run:
            if p[2] is None:
                full_keys.append(keys[min(k, len(keys) - 1)])
                members_at.append(())
            else:
                full_keys.append(keys[k])
                members_at.append(p[2])
                k += 1
        start = 0
        for i in range(1, len(run) + 1):
            if i == len(run) or full_keys[i] != full_keys[start]:
                end = min(i, len(run) - 1)  # share the boundary point with the next section
                pts = run[start:end + 1]
                if len(pts) >= 2:
                    ids = set()
                    for m in members_at[start:end + 1]:
                        ids.update(m)
                    if not ids:
                        ids = set(members_at[max(start - 1, 0)])
                    sections.append((full_keys[start], sorted(ids), [(x / kx, y / ky) for x, y, _ in pts]))
                start = i
    return [(_section_props(key, [tracks[t][0] for t in ids]), coords) for key, ids, coords in sections]


def _section_props(key, members):
    tracks_count, mph_max, mph_min, *cut = key
    props = {
        "sec": 1,
        "tracks": tracks_count,
        "route_tracks": tracks_count,
        **{prop: value for prop, value in zip(CUT_CATEGORIES, cut) if value},
        **section_values(members, tracks_count),
    }
    if mph_max is not None:
        props["mph"] = mph_max
        if mph_min is not None and mph_min != mph_max:
            props["mph_min"] = mph_min
    props["ways"] = sorted(m["id"] for m in members)
    return props


def _group_one(tracks):
    """_group_sections for one group, returning what it adds to: (sections, pairs,
    measured_counts, mapped_counts). A worker process's job, so it shares nothing with the others."""
    pairs, measured_counts, mapped_counts = Counter(), defaultdict(Counter), defaultdict(Counter)
    sections = _group_sections(tracks, pairs, measured_counts, mapped_counts)
    return sections, pairs, measured_counts, mapped_counts


def _is_one_track(tracks, counts):
    """Whether a line tagged with this many tracks is just one of them: that many lines are
    mapped side by side at half or more of its samples (counts: {lines: samples})."""
    return tracks > 1 and 2 * sum(n for lines, n in counts.items() if lines >= tracks) >= sum(counts.values()) > 0


def group_tracks(railways, log=None):
    """Route sections for the open running lines among [(props, coords), ...].

    Also gives each running track without a tagged route_tracks the count of the sections it
    runs along most, and sets tracks to 1 on those tagged with their route's count (see
    _is_one_track). Returns ([(props, [[lon, lat], ...]), ...], pairs), where pairs counts
    (tagged, measured) track counts at the points that have a tagged one.

    Routes are grouped independently, so with PARALLEL_MIN_GROUPS or more they're shared out
    between worker processes (see parallel_map). The results come back in the routes' order,
    so they're the same either way.
    """
    running = [(props, coords) for props, coords in railways if "service" not in props and is_open(props)]
    adopted = adopted_elrs(running)
    groups = defaultdict(list)
    for props, coords in running:
        groups[group_key(props, coords, adopted.get(props.get("id")))].append((props, coords))
    pairs = Counter()
    measured_counts = defaultdict(Counter)
    mapped_counts = {}  # each way is in one group
    sections = []
    for group_sections, group_pairs, group_counts, group_mapped in parallel_map(
            _group_one, groups.values(), PARALLEL_MIN_GROUPS, chunksize=16):
        sections.extend(group_sections)
        pairs.update(group_pairs)
        for way_id, counts in group_counts.items():
            measured_counts[way_id].update(counts)
        mapped_counts.update(group_mapped)
    single = 0
    for props, _ in running:
        if _is_one_track(props.get("tracks", 1), mapped_counts.get(props.get("id"), {})):
            props["tracks"] = 1
            single += 1
    filled = 0
    for props, _ in railways:
        counts = measured_counts.get(props.get("id"))
        if counts and not props.get("route_tracks") and "service" not in props:
            props["route_tracks"] = counts.most_common(1)[0][0]
            filled += 1
    if log:
        log(f"  {len(adopted):,} tracks without an ELR grouped with the tracks they run beside")
        log(f"  {filled:,} tracks without a tagged route count given their sections'")
        log(f"  {single:,} tracks tagged with their route's count taken as one track each")
    return sections, pairs


def agreement(pairs):
    """(points, share agreeing, share measured fewer, share measured more) for (tagged,
    measured) pairs from group_tracks."""
    total = sum(pairs.values())
    if not total:
        return 0, 0.0, 0.0, 0.0

    def share(test):
        return sum(n for (tagged, measured), n in pairs.items() if test(tagged, measured)) / total

    return total, share(lambda t, m: m == t), share(lambda t, m: m < t), share(lambda t, m: m > t)
