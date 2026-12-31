"""One railway line's properties for the map, from its OpenStreetMap tags (they're described in
build_railways)."""

import re

from .categories import CLASSIFIED, classify, copied_tags
from .lifecycle import line_tags

KMH_PER_MPH = 1.609344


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
