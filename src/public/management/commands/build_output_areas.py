"""Build the map's areas for Great Britain, as polygons, with their census populations.

Output Areas are the smallest areas the census publishes counts for (~300 people each). They nest
inside zones, the smallest areas other figures such as jobs come for (~1,500 people): Lower layer
Super Output Areas in England & Wales, Data Zones in Scotland.

Sources (Open Government Licence). Each run uses the newest release it can find:
  England & Wales (currently Census 2021)
    * Boundaries: the newest ONS "OA_YYYY_EW_BGC_Vn" service (generalised, clipped to the
      coastline) on the Open Geography Portal.
    * TS006 population density (people per km² of land) and TS001 usual residents for that
      census year, bulk downloads from Nomis.
  Scotland (currently Scotland's Census 2022)
    * The newest "output-area-YYYY-mhw.zip" shapefile (clipped to mean high water) linked from
      the NRS census geography products page, for boundaries and each area's land area (sqkm).
    * The newest "outputareaYYYY_usualresidentpopulation.csv" from the same page. (The
      shapefile's own Popcount field is not the census usual resident count; it totals about
      108,000 fewer people.)
    * The lookup from output areas to data zones, from the same page.

Output, in public/static/public/data/oa/:
  index.json   The manifest the map reads: when this was built, the tiles there are, their zooms,
               and the census each area code prefix (E, W, S) comes from.
  zones.json   {"codes", "area" (km² of land), "population", "points" (easting and northing its
               residents are around)}, one entry per zone.
  zones/{z}/{x}/{y}.pbf   Vector tiles of the zones (see map_data/tiles.py). Each is numbered by its place
               in zones.json, from 1, so the map can colour it by any figure for it.
  areas/{z}/{x}/{y}.pbf   The output areas, for zooming in to, each with its code, density (people
               per km²) and population.
  water.json   The water between places that's too wide to ignore (see map_data/water.py).

Usage:
    python manage.py build_output_areas [--cache-dir DIR]

Downloads (~130 MB) go to a temporary folder that is deleted afterwards, so every run fetches
the current data. Pass --cache-dir to keep them between runs instead (handy when working on
the build itself); delete that folder to pick up new releases.
"""

import csv
import io
import json
import math
import os
import re
import shutil
import struct
import tempfile
import time
import zipfile
from array import array
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from contextlib import nullcontext
from itertools import chain
from pathlib import Path

import numpy as np
from django.core.management.base import BaseCommand, CommandError

from public.map_data.sources import (
    CACHE_DIR_HELP, DATA_DIR, download, fetch_json, field_matching, latest_arcgis_service, latest_link,
)
from public.map_data.tiles import Shapes, write_tiles
from public.map_data.water import write_water

# The zooms zones have tiles for, and output areas, in MapLibre's zooms: one less than the map's.
# The last is enlarged for closer zooms.
ZONE_ZOOMS = range(4, 11)
AREA_ZOOMS = [10]

# England & Wales: newest generalised, coastline-clipped OA boundaries, e.g. OA_2021_EW_BGC_V2_RUC.
# Any month if one is given; the newest by year, then month, then version wins.
EW_BOUNDARY_SERVICE = (
    r"OA_(?:(?P<month>[A-Za-z]+)_)?(?P<year>\d{4})_EW_BGC(?:_V(?P<version>\d+))?(?:_RUC)?"
)
EW_PAGE_SIZE = 2000
# Nomis census bulk downloads, for the census year the boundaries belong to.
NOMIS_BULK = "https://www.nomisweb.co.uk/output/census/{year}/census{year}-{table}.zip"
# Scotland: NRS page linking the census geography products.
NRS_GEOGRAPHY_PAGE = "https://www.nrscotland.gov.uk/publications/2022-census-geography-products"
SCOTLAND_BOUNDARY_FILE = r"output-area-(\d{4})-mhw\.zip"
SCOTLAND_POPULATION_FILE = r"outputarea(\d{4})_usualresidentpopulation\.csv"
SCOTLAND_ZONE_LOOKUP = r"oa(\d{2})_dz\d{2}_iz\d{2}\.zip"

OUTPUT_DIR = DATA_DIR / "oa"


class Area:
    __slots__ = ("code", "density", "population", "rings", "zone")

    def __init__(self, code, density, population, rings, zone):
        self.code = code
        self.density = density
        self.population = population
        # Flat [e, n, e, n, ...] arrays in BNG metres, the first point again last. Clockwise
        # rings are outer boundaries, anticlockwise ones holes.
        self.rings = [r for r in rings if len(r) >= 8]
        self.zone = zone  # its code


class Command(BaseCommand):
    help = "Download census output areas for GB and write them, and the zones they make, as tiles for the map."

    def add_arguments(self, parser):
        parser.add_argument("--cache-dir", help=CACHE_DIR_HELP)

    def handle(self, *args, **options):
        cache_dir = options["cache_dir"]
        if cache_dir:
            self.stdout.write(f"Caching downloads in {cache_dir}")
        with nullcontext(cache_dir) if cache_dir else tempfile.TemporaryDirectory(prefix="railmaker-oa-") as folder:
            ew_areas, ew_year, scotland_areas, scotland_year = self.load_areas(Path(folder))

        areas = ew_areas + scotland_areas
        codes = sorted({area.zone for area in areas})
        numbers = {code: i for i, code in enumerate(codes)}
        zone_of = np.array([numbers[area.zone] for area in areas])
        shapes = Shapes([area.rings for area in areas])

        if OUTPUT_DIR.exists():
            shutil.rmtree(OUTPUT_DIR)
        self.stdout.write(f"Drawing {len(codes):,} zones and {len(areas):,} output areas...")
        with ProcessPoolExecutor(os.cpu_count()) as pool:
            zone_tiles = self.write_tiles(pool, "zones", shapes, zone_of, ZONE_ZOOMS)
            area_tiles = self.write_tiles(pool, "areas", shapes, np.arange(len(areas)), AREA_ZOOMS, [
                {"code": area.code, "density": round(area.density), "population": area.population} for area in areas])

        people = np.array([area.population for area in areas], float)
        write_json(OUTPUT_DIR / "zones.json", {"codes": codes, **zone_figures(shapes, people, zone_of)})
        write_water(OUTPUT_DIR)
        write_json(OUTPUT_DIR / "index.json", {
            "built": int(time.time()),
            "tiles": {"zones": zone_tiles, "areas": area_tiles},
            "zones_max_zoom": ZONE_ZOOMS[-1],
            "areas_min_zoom": AREA_ZOOMS[0],
            "areas_max_zoom": AREA_ZOOMS[-1],
            "census": {
                "E": {"name": f"Census {ew_year}", "year": int(ew_year)},
                "W": {"name": f"Census {ew_year}", "year": int(ew_year)},
                "S": {"name": f"Scotland's Census {scotland_year}", "year": int(scotland_year)},
            },
        })

    def write_tiles(self, pool, layer, *args):
        tiles, size = write_tiles(pool, OUTPUT_DIR / layer, layer, *args)
        self.stdout.write(self.style.SUCCESS(
            f"Wrote {len(tiles):,} tiles ({size / 1_048_576:.1f} MB) to {OUTPUT_DIR / layer}"))
        return tiles

    def load_areas(self, cache):
        """Returns (England & Wales areas, their census year, Scottish areas, their census year)."""
        # They come from different sites: fetch them side by side.
        with ThreadPoolExecutor(max_workers=2) as pool:
            england_wales = pool.submit(self.load_england_wales, cache)
            scotland = pool.submit(self.load_scotland, cache)
            return *england_wales.result(), *scotland.result()

    # ------------------------------------------------------------ England & Wales
    def load_england_wales(self, cache):
        """Returns (areas, census year)."""
        service, query_url, layer, match = latest_arcgis_service(EW_BOUNDARY_SERVICE, "England & Wales output areas")
        year = match.group("year")
        code_field = field_matching(layer, r"OA\d{2}CD", "output area code")
        zone_field = field_matching(layer, r"LSOA\d{2}CD", "LSOA code")
        order_field = layer.get("objectIdField") or "FID"
        self.stdout.write(f"England & Wales: boundaries {service}, Census {year} tables...")

        density = self.read_nomis(cache, year, "ts006", "Persons per square kilometre", float)
        population = self.read_nomis(cache, year, "ts001", "Total", int)

        count = fetch_json(query_url, {"where": "1=1", "returnCountOnly": "true", "f": "json"})["count"]
        pages = math.ceil(count / EW_PAGE_SIZE)
        self.stdout.write(f"England & Wales: {count:,} boundaries in {pages} pages...")

        def fetch_page(page):
            params = {
                "where": "1=1",
                "outFields": f"{code_field},{zone_field}",
                "outSR": "27700",
                "geometryPrecision": "1",
                "orderByFields": order_field,
                "resultOffset": page * EW_PAGE_SIZE,
                "resultRecordCount": EW_PAGE_SIZE,
                "f": "json",
            }
            return download(query_url, cache / "ew-zones" / service / f"page_{page:04d}.json", params)

        with ThreadPoolExecutor(max_workers=6) as pool:
            paths = list(pool.map(fetch_page, range(pages)))

        areas = []
        missing = 0
        for path in paths:
            data = json.loads(path.read_text(encoding="utf-8"))
            if "features" not in data:
                path.unlink()  # don't cache an error response
                raise CommandError(f"Bad boundary page {path.name}: {str(data)[:200]}")
            for feature in data["features"]:
                code = feature["attributes"][code_field]
                if code not in density or code not in population:
                    missing += 1
                    continue
                rings = [array("d", chain.from_iterable(ring)) for ring in feature["geometry"]["rings"]]
                areas.append(Area(code, density[code], population[code], rings, feature["attributes"][zone_field]))
        if len(areas) < count * 0.99:
            raise CommandError(f"Only {len(areas):,} of {count:,} England & Wales areas loaded.")
        self.stdout.write(f"England & Wales: {len(areas):,} areas ({missing} without census data skipped).")
        return areas, year

    def read_nomis(self, cache, year, table, column_contains, convert):
        """Output-area values from a Nomis census bulk table, from its first column whose
        heading contains column_contains."""
        path = download(NOMIS_BULK.format(year=year, table=table), cache / f"census{year}-{table}.zip")
        with zipfile.ZipFile(path) as z:
            names = [n for n in z.namelist() if n.lower().endswith("-oa.csv")]
            if not names:
                raise CommandError(f"No output-area CSV in Nomis {table} ({z.namelist()}).")
            rows = csv.DictReader(io.StringIO(z.read(names[0]).decode("utf-8-sig")))
            column = next((c for c in rows.fieldnames if column_contains in c), None)
            if column is None:
                raise CommandError(f"No column containing '{column_contains}' in Nomis {table}: {rows.fieldnames}")
            return {row["geography code"]: convert(row[column]) for row in rows}

    # -------------------------------------------------------------------- Scotland
    def load_scotland(self, cache):
        """Returns (areas, census year)."""
        boundary_url, boundary_file, match = latest_link(
            NRS_GEOGRAPHY_PAGE, SCOTLAND_BOUNDARY_FILE, "Scottish output area boundaries")
        population_url, population_file, _ = latest_link(
            NRS_GEOGRAPHY_PAGE, SCOTLAND_POPULATION_FILE, "Scottish output area populations")
        self.stdout.write(f"Scotland: {boundary_file}, {population_file}...")

        zones = self.scotland_zones(cache)

        path = download(boundary_url, cache / boundary_file)
        with zipfile.ZipFile(path) as z:
            shp = [n for n in z.namelist() if n.lower().endswith(".shp")]
            if len(shp) != 1:
                raise CommandError(f"Expected one shapefile in {path.name}, found {shp}.")
            stem = shp[0][:-4]
            records = list(read_dbf(z.read(stem + ".dbf")))
            shapes = read_shp_polygons(z.read(stem + ".shp"))
        if len(records) != len(shapes):
            raise CommandError(f"Scotland: {len(records)} attribute rows but {len(shapes)} shapes.")

        population_csv = download(population_url, cache / population_file)
        with open(population_csv, encoding="utf-8-sig", newline="") as f:
            reader = csv.DictReader(f)
            code_column, count_column = reader.fieldnames[0], reader.fieldnames[1]
            populations = {row[code_column]: int(row[count_column]) for row in reader}

        areas = []
        missing = 0
        for record, rings in zip(records, shapes):
            if not rings:
                continue
            if record["code"] not in populations:
                missing += 1
                continue
            sqkm = float(record["sqkm"] or 0)
            population = populations[record["code"]]
            density = population / sqkm if sqkm > 0 else 0.0
            areas.append(Area(record["code"], round(density, 1), population, rings, zones[record["code"]]))
        if len(areas) < len(records) * 0.99:
            raise CommandError(f"Only {len(areas):,} of {len(records):,} Scottish areas matched population data.")
        self.stdout.write(f"Scotland: {len(areas):,} areas ({missing} without population data skipped).")
        return areas, match.group(1)

    def scotland_zones(self, cache):
        """{output area: data zone}."""
        url, name, _ = latest_link(NRS_GEOGRAPHY_PAGE, SCOTLAND_ZONE_LOOKUP, "Scottish data zone lookup")
        with zipfile.ZipFile(download(url, cache / name)) as z:
            table = next((n for n in z.namelist() if re.search(r"OA\d+_DZ\d+_IZ\d+\.csv$", n, re.IGNORECASE)), None)
            if table is None:
                raise CommandError(f"No output area lookup in {name} ({z.namelist()}).")
            rows = csv.reader(io.StringIO(z.read(table).decode("utf-8-sig")))
            next(rows)
            return {row[0]: row[1] for row in rows}


def zone_figures(shapes, people, zone_of):
    """What zones.json has for each zone, added up from its output areas."""
    middles = shapes.middles()
    weight = people + 1e-6  # so a zone nobody lives in still has a middle
    points = np.stack([np.bincount(zone_of, weight * middles[:, axis]) for axis in (0, 1)], axis=1)
    points /= np.bincount(zone_of, weight)[:, None]
    return {
        "area": (np.bincount(zone_of, shapes.square_metres()) / 1e6).round(4).tolist(),
        "population": np.bincount(zone_of, people).astype(int).tolist(),
        "points": points.round(1).tolist(),
    }


def write_json(path, data):
    path.write_text(json.dumps(data, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")


# ---------------------------------------------------------------- shapefile reading
def read_dbf(data):
    """Yield each record of a dBASE III file as a dict of stripped strings."""
    count, header_len, record_len = struct.unpack("<4xIHH", data[:12])
    fields = []
    offset = 32
    while data[offset] != 0x0D:
        name = data[offset:offset + 11].split(b"\0")[0].decode("ascii")
        fields.append((name, data[offset + 16]))
        offset += 32
    for r in range(count):
        start = header_len + r * record_len
        record = data[start:start + record_len]
        if record[:1] == b"*":  # deleted
            continue
        pos = 1
        row = {}
        for name, length in fields:
            row[name] = record[pos:pos + length].decode("utf-8", "replace").strip()
            pos += length
        yield row


def read_shp_polygons(data):
    """Return a list (one per record) of rings as array('d') flat [x, y, ...] for a polygon .shp."""
    shape_type = struct.unpack("<i", data[32:36])[0]
    if shape_type not in (5, 15, 25):
        raise CommandError(f"Expected a polygon shapefile, got shape type {shape_type}")
    shapes = []
    offset = 100
    while offset < len(data):
        _, content_words = struct.unpack(">ii", data[offset:offset + 8])
        content = offset + 8
        offset = content + content_words * 2
        record_type = struct.unpack("<i", data[content:content + 4])[0]
        if record_type == 0:  # null shape
            shapes.append([])
            continue
        num_parts, num_points = struct.unpack("<ii", data[content + 36:content + 44])
        parts = struct.unpack(f"<{num_parts}i", data[content + 44:content + 44 + 4 * num_parts])
        points_at = content + 44 + 4 * num_parts
        coords = array("d")
        coords.frombytes(data[points_at:points_at + 16 * num_points])
        rings = []
        bounds = list(parts) + [num_points]
        for p in range(num_parts):
            rings.append(coords[bounds[p] * 2:bounds[p + 1] * 2])
        shapes.append(rings)
    return shapes
