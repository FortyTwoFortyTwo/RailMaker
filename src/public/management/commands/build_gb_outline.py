"""Build the outline of Great Britain (England, Scotland, Wales) used by the map.

The map uses it to limit the elevation colours and the place-name labels to GB.

Source: the newest "Countries (<month> YYYY) Boundaries UK BUC" (ultra generalised, clipped
to the coastline) on the ONS Open Geography Portal, whatever its month. Open Government Licence.

Usage:
    python manage.py build_gb_outline
"""

import json

from django.core.management.base import BaseCommand, CommandError

from ._sources import DATA_DIR, fetch_json, field_matching, latest_arcgis_service

# e.g. Countries_December_2025_Boundaries_UK_BUC, Countries_May_2026_UK_BUC_V2. Any month;
# the newest by year, then month, then version wins.
COUNTRIES_SERVICE = (
    r"Countries_(?:(?P<month>[A-Za-z]+)_)?(?P<year>\d{4})_(?:Boundaries_)?(?:UK|GB)_BUC"
    r"(?:_V(?P<version>\d+))?(?:_\d{4})?"
)
# ONS country codes start E (England), S (Scotland), W (Wales) or N (Northern Ireland).
GB_PREFIXES = ("E", "S", "W")
OUTPUT = DATA_DIR / "gb_outline.geojson"
COORD_DECIMALS = 4  # ~10 m


def round_coords(coords):
    if isinstance(coords[0], (int, float)):
        return [round(c, COORD_DECIMALS) for c in coords]
    return [round_coords(c) for c in coords]


class Command(BaseCommand):
    help = "Download the latest GB country outlines and write gb_outline.geojson."

    def handle(self, *args, **options):
        service, query_url, layer, match = latest_arcgis_service(COUNTRIES_SERVICE, "country boundaries")
        release = " ".join(filter(None, [match.group("month"), match.group("year")]))
        code_field = field_matching(layer, r"CTRY\d{2}CD", "country code")
        name_field = field_matching(layer, r"CTRY\d{2}NM", "country name")
        self.stdout.write(f"Using ONS countries boundaries, {release} ({service})")

        data = fetch_json(query_url, {
            "where": "1=1",
            "outFields": f"{code_field},{name_field}",
            "outSR": "4326",
            "f": "geojson",
        })
        features = [{
            "type": "Feature",
            "properties": {"code": f["properties"][code_field], "name": f["properties"][name_field]},
            "geometry": {"type": f["geometry"]["type"], "coordinates": round_coords(f["geometry"]["coordinates"])},
        } for f in data.get("features", []) if f["properties"][code_field].startswith(GB_PREFIXES)]
        if len(features) != len(GB_PREFIXES):
            raise CommandError(f"Expected England, Scotland and Wales, got {len(features)} countries.")

        OUTPUT.parent.mkdir(parents=True, exist_ok=True)
        OUTPUT.write_text(json.dumps({
            "type": "FeatureCollection",
            "metadata": {"source": f"ONS Countries ({release}) BUC; Contains OS data © Crown copyright and database right"},
            "features": features,
        }, separators=(",", ":")), encoding="utf-8")
        self.stdout.write(self.style.SUCCESS(
            f"Wrote {', '.join(f['properties']['name'] for f in features)} to {OUTPUT} "
            f"({OUTPUT.stat().st_size / 1024:.0f} KB)"
        ))
