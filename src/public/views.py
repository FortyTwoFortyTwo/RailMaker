import json
from pathlib import Path

from django.shortcuts import render

# The scales and colours of the map's colourings (its fields: see colour-maps.js).
COLOUR_MAPS_PATH = Path(__file__).parent / "map_data" / "colour_maps.json"
# How far from the ground a track is in a tunnel, on a viaduct and so on (see structures.js).
STRUCTURES_PATH = Path(__file__).parent / "map_data" / "structures.json"


def is_hard_refresh(request):
    """Whether the browser asked to bypass its cache, as a hard refresh (Ctrl+Shift+R or
    Ctrl+F5) does: Cache-Control: no-cache, or Pragma: no-cache from older browsers. A
    normal reload sends Cache-Control: max-age=0 instead."""
    cache_control = request.headers.get("Cache-Control", "").lower()
    return "no-cache" in cache_control or request.headers.get("Pragma", "").lower() == "no-cache"


def index(request):
    # A hard refresh also clears the map's saved railway filters (see railways.js).
    return render(request, "public/index.html", {
        "reset_filters": is_hard_refresh(request),
        # Read each time, so changes show on a reload.
        "colour_maps": json.loads(COLOUR_MAPS_PATH.read_text(encoding="utf-8")),
        "structures": json.loads(STRUCTURES_PATH.read_text(encoding="utf-8")),
    })
