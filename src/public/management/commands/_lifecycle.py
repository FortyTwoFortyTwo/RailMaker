"""Which railways and places in OpenStreetMap the map shows, and whether each is open.

OSM marks a railway that isn't in use in one of two ways: railway=<state>, with what it is
(rail, tram, ...) in a tag named after the state (construction=rail) or prefixed with it
(abandoned:railway=rail); or only the prefixed tag, on a way that's now something else (a
cycleway with abandoned:railway=rail). line_tags turns both into the tags the line would have
if it were open, plus STATUS_TAG, so the categories' rules read every line alike.

Statuses (the status category's values, in railway_categories.json):
  open, construction, proposed
  disused     closed, with its track mostly still there
  abandoned   closed and its track lifted, but its route can still be made out
  razed       closed, with nothing left to see
"""

from ._categories import RAILWAY_TAG_VALUES

STATUS_TAG = "railmaker:status"   # ours, not OSM's: added by line_tags
# OSM's states -> ours.
STATES = {
    "construction": "construction", "proposed": "proposed", "approved": "proposed",
    "disused": "disused", "abandoned": "abandoned",
    "razed": "razed", "dismantled": "razed", "demolished": "razed", "removed": "razed",
}
FUTURE = ("construction", "proposed")
# What a line can be said to have been that doesn't give its kind. Anything else that isn't a
# kind (platform, station, signal_box, path) isn't a line.
VAGUE_KINDS = {"yes", "railway", "track", "tramway", "wagonway", "preserved", *STATES}

STATION_VALUES = {"station": "station", "halt": "station", "train_station": "station", "tram_stop": "tram_stop"}
CLOSED_STATION_VALUES = {"disused_station", "station_site", "historic_station"}
OTHER_PLACES = {
    "signal_box": "signal_box", "turntable": "turntable",
    "depot": "depot", "engine_shed": "depot", "workshop": "depot", "roundhouse": "depot",
}
# The tags read from the extract.
READ_KEYS = ("railway", "historic:railway", *(f"{state}:railway" for state in STATES))


def is_yes(value):
    """Whether a tag is set, and not to "no"."""
    return value not in (None, "", "no")


def _was(tags, state=None):
    """What a railway that isn't open is or was: the values of its tags that say so."""
    found = [tags.get(state)] if state else []
    return [v for v in (*found, *(tags.get(f"{s}:railway") for s in STATES)) if v]


def line_tags(tags):
    """A way's tags as the categories read them, or None if it isn't a railway line: railway
    is its kind (absent where OSM doesn't say), and STATUS_TAG its status."""
    railway = tags.get("railway")
    if railway in RAILWAY_TAG_VALUES:
        status = "abandoned" if tags.get("abandoned") == "yes" else "disused" if is_yes(tags.get("disused")) else "open"
        return {**tags, STATUS_TAG: status}
    if tags.get("area") == "yes":
        return None
    state = railway if railway in STATES else None
    if railway is None:
        state = next((s for s in STATES if f"{s}:railway" in tags), None)
    if state is None:
        return None
    was = _was(tags, state if railway else None)
    kind = next((v for v in was if v in RAILWAY_TAG_VALUES), None)
    if kind is None and any(v not in VAGUE_KINDS for v in was):
        return None
    status = STATES[state]
    out = dict(tags)
    if status in FUTURE:  # what it will have (construction:electrified) is what it's shown with
        for key, value in tags.items():
            if key.startswith(f"{state}:"):
                out.setdefault(key[len(state) + 1:], value)
    out.pop("railway", None)
    if kind:
        out["railway"] = kind
    out[STATUS_TAG] = status
    return out


def is_open(props):
    """Whether a line's properties are an open one's."""
    return props.get("status", "open") == "open"


def place_of(tags):
    """(place, status) for a railway place the map shows, or None. place is one of the place
    category's values: a closed station or tram stop is "closed", and a planned one isn't
    shown. (An open metro station is told apart later, in _stations.)"""
    railway = tags.get("railway")
    if railway in OTHER_PLACES:
        return None if is_yes(tags.get("disused")) or is_yes(tags.get("abandoned")) else (OTHER_PLACES[railway], "open")
    if railway in STATION_VALUES:
        if is_yes(tags.get("abandoned")):
            return "closed", "abandoned"
        if is_yes(tags.get("disused")):
            return "closed", "disused"
        return STATION_VALUES[railway], "open"
    if railway in CLOSED_STATION_VALUES:
        return "closed", "abandoned"
    if railway in RAILWAY_TAG_VALUES or railway == "platform":
        return None
    if railway in STATES:
        status = STATES[railway] if any(v in STATION_VALUES for v in _was(tags, railway)) else None
    else:
        status = next((STATES[s] for s in STATES if tags.get(f"{s}:railway") in STATION_VALUES), None)
        if status is None and tags.get("historic:railway") in (*STATION_VALUES, *CLOSED_STATION_VALUES):
            status = "abandoned"
    if status is None or status in FUTURE:
        return None
    return "closed", status
