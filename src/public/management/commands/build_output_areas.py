"""Build census Output Area population density blocks for Great Britain.

Output Areas are the smallest areas the census publishes counts for (~300 people each).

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

Output, in public/static/public/data/oa/:
  The areas are rasterised onto British National Grid rasters at several resolutions (LEVELS),
  each in its own folder and split into square blocks so the map only downloads what's on
  screen. Block (bx, by) covers eastings bx*block_size.. and northings by*block_size..; its
  PNG's top row is the northern edge.

  index.json   The manifest the map reads: for each level its folder, kind, cell and block
               size, the zoom it is used from, and the blocks that exist; plus the census
               each area code prefix (E, W, S) comes from.
  25m/         Detail level, kind "areas", used when zoomed in:
    {bx}_{by}.png    R,G = 16-bit area number within the block, 1-based (0 = no area: sea).
    {bx}_{by}.json   {"codes": [...], "density": [...], "population": [...]} for those areas.
  100m/, 500m/ Overview levels, kind "density", used zoomed out, where output areas are smaller
               than a screen pixel:
    {bx}_{by}.png    R,G = 16-bit people per km² (capped at 65,535; 0 = sea) of the output
                     area at each cell's centre, i.e. what the detail level shows there.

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
import shutil
import struct
import tempfile
import zipfile
from array import array
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from pathlib import Path

from django.core.management.base import BaseCommand, CommandError
from PIL import Image, ImageDraw, ImageMath

from ._sources import (
    CACHE_DIR_HELP, DATA_DIR, download, fetch_json, field_matching, latest_arcgis_service, latest_link,
)

# (folder, metres per cell, metres per block side, what each pixel holds, map zoom it's used from)
# Each level is used from its zoom until the next, more detailed, level takes over.
LEVELS = [
    ("25m", 25, 25_000, "areas", 11),
    ("100m", 100, 50_000, "density", 9),
    ("500m", 500, 250_000, "density", 0),
]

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

OUTPUT_DIR = DATA_DIR / "oa"


def signed_area(ring):
    """Shoelace area of a flat [x0, y0, x1, y1, ...] ring; negative = clockwise."""
    total = 0.0
    n = len(ring)
    for i in range(0, n - 2, 2):
        total += ring[i] * ring[i + 3] - ring[i + 2] * ring[i + 1]
    total += ring[n - 2] * ring[1] - ring[0] * ring[n - 1]
    return total / 2


class Area:
    # zone_code and zone are the larger zone it's in and that zone's number, for build_jobs.
    __slots__ = ("code", "density", "population", "rings", "bbox", "size", "zone_code", "zone")

    def __init__(self, code, density, population, rings, zone_code=None):
        self.code = code
        self.zone_code = zone_code
        self.zone = None
        self.density = density
        self.population = population
        # (flat [e, n, e, n, ...] array in BNG metres, is_outer). Clockwise rings are outer
        # boundaries, anticlockwise ones holes; worked out once here, not per block and level.
        self.rings = [(r, signed_area(r) < 0) for r in rings if len(r) >= 6]
        xs = [min(r[0::2]) for r in rings] + [max(r[0::2]) for r in rings]
        ys = [min(r[1::2]) for r in rings] + [max(r[1::2]) for r in rings]
        self.bbox = (min(xs), min(ys), max(xs), max(ys))
        self.size = (self.bbox[2] - self.bbox[0]) * (self.bbox[3] - self.bbox[1])

    def land_area(self):
        """Square metres inside the boundary (holes run the other way, so they subtract)."""
        return -sum(signed_area(ring) for ring, _ in self.rings)

    def middle(self):
        """(easting, northing) of the middle of its bounding box: near enough, being so small."""
        return (self.bbox[0] + self.bbox[2]) / 2, (self.bbox[1] + self.bbox[3]) / 2


class Command(BaseCommand):
    help = "Download census Output Areas for GB and write population density blocks for the map."

    def add_arguments(self, parser):
        parser.add_argument("--cache-dir", help=CACHE_DIR_HELP)

    def handle(self, *args, **options):
        cache_dir = options["cache_dir"]
        if cache_dir:
            self.stdout.write(f"Caching downloads in {cache_dir}")
        with nullcontext(cache_dir) if cache_dir else tempfile.TemporaryDirectory(prefix="railmaker-oa-") as folder:
            ew_areas, ew_year, scotland_areas, scotland_year = self.load_areas(Path(folder))

        areas = ew_areas + scotland_areas
        census = {
            "E": {"name": f"Census {ew_year}", "year": int(ew_year)},
            "W": {"name": f"Census {ew_year}", "year": int(ew_year)},
            "S": {"name": f"Scotland's Census {scotland_year}", "year": int(scotland_year)},
        }

        levels = self.write_levels(areas, OUTPUT_DIR)
        (OUTPUT_DIR / "index.json").write_text(json.dumps({
            "crs": "EPSG:27700",
            "levels": levels,
            "census": census,
        }, separators=(",", ":")), encoding="utf-8")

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
                rings = [array("d", (c for point in ring for c in point[:2])) for ring in feature["geometry"]["rings"]]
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
            areas.append(Area(record["code"], round(density, 1), population, rings))
        if len(areas) < len(records) * 0.99:
            raise CommandError(f"Only {len(areas):,} of {len(records):,} Scottish areas matched population data.")
        self.stdout.write(f"Scotland: {len(areas):,} areas ({missing} without population data skipped).")
        return areas, match.group(1)

    # ------------------------------------------------------------------ rasterise
    def write_levels(self, areas, out_dir, kind=None):
        """Write every level of blocks to out_dir, replacing what's there, each of its own kind
        unless one is given. Returns the levels for the manifest."""
        if out_dir.exists():
            shutil.rmtree(out_dir)
        levels = []
        for folder, cell_size, block_size, level_kind, min_zoom in LEVELS:
            self.stdout.write(f"Rasterising {len(areas):,} output areas at {cell_size} m...")
            blocks = self.write_level(areas, out_dir / folder, cell_size, block_size, kind or level_kind)
            levels.append({
                "folder": folder,
                "kind": kind or level_kind,
                "cell_size": cell_size,
                "block_size": block_size,
                "min_zoom": min_zoom,
                "blocks": blocks,
            })
        return levels

    def write_level(self, areas, out_dir, cell_size, block_size, kind):
        """Rasterise every area at cell_size metres into block_size blocks in out_dir.

        kind "areas": pixels hold block-local area numbers, plus a JSON of area details.
        kind "density": pixels hold the area's density directly (overview levels).
        kind "zones": pixels hold the number of the zone the area is in (for build_jobs).
        Returns the keys of the blocks written.
        """
        block_px = block_size // cell_size
        # The outline guarantees tiny areas get at least a pixel. Overviews sample each cell's
        # centre instead, like the map does when zoomed out, so tiny areas aren't blown up to a
        # whole cell.
        outlined = cell_size == LEVELS[0][1]
        blocks = {}
        for index, area in enumerate(areas):
            x0, y0, x1, y1 = area.bbox
            for bx in range(int(x0 // block_size), int(x1 // block_size) + 1):
                for by in range(int(y0 // block_size), int(y1 // block_size) + 1):
                    blocks.setdefault((bx, by), []).append(index)

        out_dir.mkdir(parents=True, exist_ok=True)
        written = []
        total_bytes = 0
        for n, ((bx, by), members) in enumerate(sorted(blocks.items()), 1):
            if kind == "areas" and len(members) > 65535:
                raise CommandError(f"Block {bx}_{by} has {len(members)} areas; make the blocks smaller.")
            # Big areas first, so an area enclosed by another (drawn as a hole) is painted on top.
            members.sort(key=lambda i: -areas[i].size)

            origin_e = bx * block_size
            top_n = (by + 1) * block_size
            # "I" = 32-bit integer pixels, so a fill can be an area number or a density.
            image = Image.new("I", (block_px, block_px), 0)
            draw = ImageDraw.Draw(image)
            used = []
            for i in members:
                area = areas[i]
                if kind == "areas":
                    value = len(used) + 1
                elif kind == "zones":
                    value = area.zone
                else:
                    value = min(65535, max(1, round(area.density)))
                drawn = False
                for ring, is_outer in area.rings:
                    # Pixel (i, j) covers [i, i+1); PIL samples pixel centres, hence the -0.5.
                    points = [
                        ((ring[k] - origin_e) / cell_size - 0.5, (top_n - ring[k + 1]) / cell_size - 0.5)
                        for k in range(0, len(ring), 2)
                    ]
                    if is_outer:
                        draw.polygon(points, fill=value, outline=value if outlined else None)
                        drawn = True
                    else:  # hole
                        draw.polygon(points, fill=0)
                if drawn:
                    used.append(area)

            if not image.getbbox():
                continue  # nothing landed inside this block
            key = f"{bx}_{by}"
            png = out_dir / f"{key}.png"
            to_rgb16(image).save(png, compress_level=9)
            total_bytes += png.stat().st_size
            if kind == "areas":
                meta = out_dir / f"{key}.json"
                meta.write_text(json.dumps({
                    "codes": [a.code for a in used],
                    "density": [round(a.density, 1) for a in used],
                    "population": [a.population for a in used],
                }, separators=(",", ":")), encoding="utf-8")
                total_bytes += meta.stat().st_size
            written.append(key)
            if n % 100 == 0:
                self.stdout.write(f"  {n}/{len(blocks)} blocks")

        self.stdout.write(self.style.SUCCESS(
            f"Wrote {len(written)} blocks ({total_bytes / 1_048_576:.1f} MB) to {out_dir}"
        ))
        return written


def to_rgb16(image):
    """32-bit integer image (values 0..65535) -> RGB with R = high byte, G = low byte, B = 0."""
    high = ImageMath.lambda_eval(lambda a: a["v"] >> 8, v=image).convert("L")
    low = ImageMath.lambda_eval(lambda a: a["v"] & 255, v=image).convert("L")
    return Image.merge("RGB", (high, low, Image.new("L", image.size, 0)))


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
