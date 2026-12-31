"""How long and wide a platform is, measured from its outline and the tracks beside it.

Hardly any platforms have a length or width tagged, but most are mapped as outlines:

Length: the longest side a train can stand along: the longest run of the outline's edge that's
within TRACKSIDE_M of a track outside it going the same way. An island's two sides are apart, as the
outline goes along them in opposite directions; so are the ends, which cross the tracks. A
break of up to RUN_GAP_M (a track drawn a little far off, a step in the edge) doesn't end a
run. With no such side, it's the length of a rectangle of the outline's area and perimeter.
Width: straight across the outline from points along its trackside edges (or, without any,
from all its edges), taking the median, and the 10th and 90th percentiles for its range.

A platform mapped as a line has that line's length, and no width. A length or width tagged in
metres is used in place of a measured one.
"""

import math
import re
from typing import NamedTuple

from .track_groups import metres_per_degree, point_segment

TRACKSIDE_M = 4.5        # a track is at most this far from the edge trains stand along
TRACKSIDE_COS = 0.87     # and within 30 degrees of its direction
OVERLAP_M = 1.0          # and outside the platform, or drawn at most this far into it
STEP_M = 4.0             # the edge is measured in pieces about this long
RUN_GAP_M = 20.0         # a longer break than this ends a run
MIN_SIDE_SHARE = 0.5     # a run under this share of the platform's length is a track drawn wrongly, not its side


def tagged_metres(value):
    """A length tag in metres ("136", "3.5 m") as a number, or None."""
    match = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*(?:m|metres)?\s*", value or "")
    return float(match[1]) or None if match else None


def _flat(coords, origin):
    """Coordinates in metres from origin."""
    kx, ky = metres_per_degree(origin[1])[0], 110540.0
    return [((lon - origin[0]) * kx, (lat - origin[1]) * ky) for lon, lat in coords]


def _segments(points):
    return [(a, b) for a, b in zip(points, points[1:]) if a != b]


class _Piece(NamedTuple):
    """A short piece of an outline's edge: its middle, the way it goes (a unit vector) and its length."""
    x: float
    y: float
    dx: float
    dy: float
    length: float


def _pieces(points):
    """An outline's edge cut into _Pieces about STEP_M long."""
    pieces = []
    for (ax, ay), (bx, by) in _segments(points):
        length = math.hypot(bx - ax, by - ay)
        n = max(1, round(length / STEP_M))
        for i in range(n):
            t = (i + 0.5) / n
            pieces.append(_Piece(ax + (bx - ax) * t, ay + (by - ay) * t,
                                 (bx - ax) / length, (by - ay) / length, length / n))
    return pieces


def _is_trackside(piece, side, tracks):
    """Whether a train can stand along a piece of an outline's edge: one of the tracks' segments
    is near it, going its way, and outside the outline (a narrow platform's far edge is near
    the track too). side: as for _across."""
    for (ax, ay), (bx, by) in tracks:
        ex, ey = bx - ax, by - ay
        if abs(piece.dx * ex + piece.dy * ey) < TRACKSIDE_COS * math.hypot(ex, ey):
            continue
        distance, x, y = point_segment(piece.x, piece.y, ax, ay, bx, by)
        inside = (piece.dx * (y - piece.y) - piece.dy * (x - piece.x)) * side
        if distance <= TRACKSIDE_M and inside <= OVERLAP_M:
            return True
    return False


def _longest_run(pieces, trackside):
    """The length of the longest run of trackside pieces round a closed outline."""
    if not any(trackside):
        return 0.0
    # Twice round, for a run over the outline's first point; no run is longer than once round.
    longest = run = gap = 0.0
    last = None  # the run's last trackside piece
    for piece, beside in list(zip(pieces, trackside)) * 2:
        if not beside:
            gap += piece.length
            continue
        if last is None or gap > RUN_GAP_M or piece.dx * last.dx + piece.dy * last.dy <= 0:
            run = 0.0
        else:
            run += gap
        run += piece.length
        gap, last = 0.0, piece
        longest = max(longest, run)
    return min(longest, sum(p.length for p in pieces))


def _across(piece, side, segments):
    """The distance straight across an outline from a piece of its edge, or None. side: 1 if
    the inside is to the left of the way the outline goes, else -1."""
    x, y = piece.x, piece.y
    nx, ny = -piece.dy * side, piece.dx * side
    nearest = None
    for (ax, ay), (bx, by) in segments:
        ex, ey = bx - ax, by - ay
        cross = nx * ey - ny * ex
        if abs(cross) < 1e-9:
            continue
        along = ((ax - x) * ey - (ay - y) * ex) / cross
        t = ((ax - x) * ny - (ay - y) * nx) / cross
        if along > 0.05 and 0 <= t <= 1 and (nearest is None or along < nearest):
            nearest = along
    return nearest


def platform_size(tags, coords, tracks):
    """A platform's size in metres: {"len", "wid", "wid_min", "wid_max"}, those that are known.
    tracks: the coordinates of the tracks that may be beside it."""
    origin = coords[0]
    points = _flat(coords, origin)
    if len(coords) >= 4 and coords[0] == coords[-1]:
        size = _outline_size(points, [_flat(track, origin) for track in tracks])
    else:
        size = {"len": sum(math.dist(a, b) for a, b in _segments(points))}
    length, width = tagged_metres(tags.get("length")), tagged_metres(tags.get("width"))
    if length:
        size["len"] = length
    if width:
        size["wid"] = width
        size.pop("wid_min", None)
        size.pop("wid_max", None)
    return {k: round(v) if k == "len" else round(v, 1) for k, v in size.items()}


def _outline_size(points, tracks):
    """An outline's size, as for platform_size but not rounded. All in _flat metres."""
    area = sum(ax * by - bx * ay for (ax, ay), (bx, by) in _segments(points)) / 2
    if not area:
        return {}
    xs, ys = [p[0] for p in points], [p[1] for p in points]
    box = (min(xs) - TRACKSIDE_M, min(ys) - TRACKSIDE_M, max(xs) + TRACKSIDE_M, max(ys) + TRACKSIDE_M)
    near = [(a, b) for track in tracks for a, b in _segments(track)
            if max(a[0], b[0]) >= box[0] and min(a[0], b[0]) <= box[2]
            and max(a[1], b[1]) >= box[1] and min(a[1], b[1]) <= box[3]]
    pieces = _pieces(points)
    side = 1 if area > 0 else -1
    trackside = [_is_trackside(p, side, near) for p in pieces]

    # A rectangle's length, from half its perimeter and its area.
    half = sum(p.length for p in pieces) / 2
    whole = (half + math.sqrt(max(0.0, half * half - 4 * abs(area)))) / 2
    longest = _longest_run(pieces, trackside)
    size = {"len": longest if longest >= MIN_SIDE_SHARE * whole else whole}

    segments = _segments(points)
    edge = [p for p, beside in zip(pieces, trackside) if beside] or pieces
    widths = sorted(w for w in (_across(p, side, segments) for p in edge) if w is not None)
    if widths:
        size["wid"], size["wid_min"], size["wid_max"] = (
            widths[int(share * (len(widths) - 1))] for share in (0.5, 0.1, 0.9))
    return size
