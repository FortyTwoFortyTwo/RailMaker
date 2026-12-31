"""Build blocks of jobs by place of work for Great Britain, and of likely commuting: where
people travel to work, and where homes and jobs are in reach of each other.

Sources (Open Government Licence). Each run uses the newest release it can find:
  * Jobs: the Business Register and Employment Survey (BRES, ONS), open access on Nomis, for
    each Lower layer Super Output Area (England & Wales) and Data Zone (Scotland), by industry.
    Counts are of people employed at workplaces there, rounded by ONS, and leave out farms.
  * Boundaries: the census output areas build_output_areas uses, which nest exactly inside
    those zones. Land areas are measured from them.
  * Scotland's output area to data zone lookup, from the NRS census geography products page.
  * Residents: the census counts build_output_areas uses.
  * Commutes: the 2011 census's flows between homes and workplaces in England & Wales, bulk
    download from Nomis, for how likely commutes of each distance are (see _commuting.py).

Output, in public/static/public/data/jobs/:
  index.json   The manifest the map reads: the levels (as for the output areas, all of kind
               "zones"), the year of the jobs data, the job categories and the workers per
               resident the likely commuters are based on.
  zones.json   {"codes", "names", "area" (km²), "jobs": {category: [...]}, "population",
               "commuters_from", "commuters_to"}, one entry per zone. The last two are the likely
               commuters from the homes there and to the jobs there.
  25m/, 100m/, 500m/
    {bx}_{by}.png    R,G = 16-bit zone number, 1-based (0 = none: sea): the entry in zones.json.
                     Numbers are the same in every block, so one table colours them all.

Usage:
    python manage.py build_jobs [--cache-dir DIR]
"""

import csv
import io
import json
import re
import tempfile
import zipfile
import zlib
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from pathlib import Path

import numpy as np
from django.core.management.base import BaseCommand, CommandError

from ._commuting import BAND_EDGES, likelihood_by_distance, likely_commuters
from ._sources import CACHE_DIR_HELP, DATA_DIR, download, fetch_json, latest_link
from .build_output_areas import NRS_GEOGRAPHY_PAGE, Command as OutputAreas

BRES = "https://www.nomisweb.co.uk/api/v01/dataset/NM_189_1"
# Nomis's own names for the zones, by the census year the boundaries belong to.
EW_ZONES = "{year} super output areas - lower layer"
SCOTLAND_ZONES = "{year} scottish data zones"
SCOTLAND_LOOKUP = r"oa(\d{2})_dz\d{2}_iz\d{2}\.zip"
# The 2011 census's flows are between middle layer areas. Most kept their code and extent in the
# 2021 census, whose zones are named after the one they're in: "Hartlepool 001A".
COMMUTES = "https://www.nomisweb.co.uk/output/census/2011/wu03ew_msoa.zip"
MIDDLE_AREAS = "{year} super output areas - middle layer"
EMPLOYMENT = 4  # employees plus working owners
COUNT = 1
NOMIS_ROWS = 25_000  # the most Nomis returns per request

OUTPUT_DIR = DATA_DIR / "jobs"

# (key, label, what it covers, SIC 2007 industry codes; None = every industry)
CATEGORIES = [
    ("all", "All jobs", "Every industry except farming", None),
    ("offices", "Offices", "IT, media, finance, property, professional services and government",
     ["58", "5911", "5912", "5913", "592", "60", "61", "62", "63", "64", "65", "66", "68", "69", "70", "71", "72", "73", "74", "82", "84"]),
    ("shopping", "Shopping", "Shops, stalls and markets, not online retailers",
     ["471", "472", "473", "474", "475", "476", "477", "478"]),
    ("food", "Food and hotels", "Restaurants, cafes, pubs and places to stay", ["55", "56"]),
    ("leisure", "Leisure", "Arts, museums, sport, attractions, betting and cinemas",
     ["5914", "90", "91", "92", "93"]),
    ("health", "Health", "Hospitals, GPs, dentists and other health care", ["86"]),
    ("education", "Education", "Schools, colleges and universities: staff, not students", ["85"]),
    ("industry", "Industry and transport", "Manufacturing, utilities, construction, wholesale, transport and warehouses",
     ["05", "06", "07", "08", "09", *map(str, range(10, 34)), "35", "36", "37", "38", "39",
      "41", "42", "43", "46", "49", "50", "51", "52", "53"]),
]


def codes_in(definition):
    """[(value, name)] of a Nomis codelist."""
    codes = definition["structure"]["codelists"]["codelist"][0]["code"]
    return [(code["value"], code["description"]["value"]) for code in codes]


def industry_ids(definition):
    """Nomis's id for each industry: {"47": 146800687, ..., None: the total}."""
    ids = {}
    for value, name in codes_in(definition):
        match = re.match(r"(\d+) : ", name)
        if match:
            ids[match.group(1)] = value
        elif name == "Total":
            ids[None] = value
    return ids


def industry_query(sics, ids):
    """The industry parameter for the sum of some SIC codes, which Nomis adds up."""
    missing = [sic for sic in sics or [None] if sic not in ids]
    if missing:
        raise CommandError(f"Nomis has no jobs data for industries {missing}.")
    if sics is None:
        return ids[None]
    return "MAKE|jobs|" + ";".join(str(ids[sic]) for sic in sics)


class Bres:
    """The latest jobs by place of work on Nomis, downloaded to a cache folder."""

    def __init__(self, cache):
        self.cache = cache / "bres"
        self.types = {name.lower(): value for value, name in codes_in(fetch_json(f"{BRES}/geography/TYPE.def.sdmx.json"))}
        self.industries = industry_ids(fetch_json(f"{BRES}/industry.def.sdmx.json"))

    def rows(self, zone_type, sics):
        """A row for each zone of a type, with its jobs in some industries (None = every one)."""
        if zone_type not in self.types:
            raise CommandError(f"Nomis has no jobs data for {zone_type}.")
        industry = industry_query(sics, self.industries)
        name = f"{self.types[zone_type]}-{zlib.crc32(str(industry).encode()):08x}"
        rows = []
        while True:
            path = download(f"{BRES}.data.csv", self.cache / f"{name}-{len(rows)}.csv", {
                "geography": self.types[zone_type],
                "date": "latest",
                "industry": industry,
                "employment_status": EMPLOYMENT,
                "measure": COUNT,
                "measures": 20100,
                "select": "date_name,geography_code,geography_name,obs_value",
                "recordoffset": len(rows),
                "recordlimit": NOMIS_ROWS,
            })
            with open(path, encoding="cp1252", newline="") as f:  # Nomis's CSVs aren't UTF-8
                reader = csv.DictReader(f)
                page = list(reader) if "OBS_VALUE" in (reader.fieldnames or []) else []
            if not page and not rows:
                path.unlink()  # don't cache an error response
                raise CommandError(f"Nomis returned no jobs for {zone_type}, industries {sics or 'all'}.")
            for row in page:
                row["GEOGRAPHY_NAME"] = " ".join(row["GEOGRAPHY_NAME"].split())  # some have no-break spaces
            rows += page
            if len(page) < NOMIS_ROWS:
                return rows


class Command(BaseCommand):
    help = "Download jobs by place of work and industry for GB and write blocks of them for the map."

    def add_arguments(self, parser):
        parser.add_argument("--cache-dir", help=CACHE_DIR_HELP)

    def handle(self, *args, **options):
        cache_dir = options["cache_dir"]
        output_areas = OutputAreas(stdout=self.stdout, stderr=self.stderr)
        with nullcontext(cache_dir) if cache_dir else tempfile.TemporaryDirectory(prefix="railmaker-jobs-") as folder:
            ew_areas, ew_year, scotland_areas, scotland_year = output_areas.load_areas(Path(folder))
            self.set_data_zones(Path(folder), scotland_areas)
            bres = Bres(Path(folder))
            self.stdout.write(f"Jobs: {len(CATEGORIES)} categories from Nomis...")
            year, names, jobs = self.load_jobs(bres, [
                EW_ZONES.format(year=ew_year), SCOTLAND_ZONES.format(year=scotland_year)])
            middle_areas = {row["GEOGRAPHY_NAME"]: row["GEOGRAPHY_CODE"]
                            for row in bres.rows(MIDDLE_AREAS.format(year=ew_year), None)}
            commutes = self.load_commutes(Path(folder))
        areas = ew_areas + scotland_areas

        # Number the zones, and measure each from its output areas.
        codes = sorted({area.zone_code for area in areas})
        if len(codes) > 65535:
            raise CommandError(f"{len(codes):,} zones don't fit in 16 bits.")
        without_jobs = [code for code in codes if code not in names]
        if len(without_jobs) > len(codes) * 0.01:
            raise CommandError(f"{len(without_jobs):,} of {len(codes):,} zones have no jobs data.")
        numbers = {code: i for i, code in enumerate(codes, 1)}
        square_metres = [0.0] * len(codes)
        for area in areas:
            area.zone = numbers[area.zone_code]
            square_metres[area.zone - 1] += area.land_area()
        square_km = np.array(square_metres) / 1e6
        points, residents = zone_points(areas, len(codes))
        zone_jobs = np.array([jobs["all"].get(code, 0) for code in codes], float)

        self.stdout.write("Working out the likely commuting...")
        curve = self.commuting_curve(
            [middle_areas.get(names.get(code, "")[:-1]) for code in codes], points, square_km, residents, commutes)
        commuters_from, commuters_to = likely_commuters(points, square_km, residents, zone_jobs, curve)

        levels = output_areas.write_levels(areas, OUTPUT_DIR, "zones")
        write_json(OUTPUT_DIR / "zones.json", {
            "codes": codes,
            "names": [names.get(code, code) for code in codes],
            "area": [round(km2, 4) for km2 in square_km.tolist()],
            "jobs": {key: [counts.get(code, 0) for code in codes] for key, counts in jobs.items()},
            "population": [int(n) for n in residents],
            "commuters_from": [round(n) for n in commuters_from.tolist()],
            "commuters_to": [round(n) for n in commuters_to.tolist()],
        })
        write_json(OUTPUT_DIR / "index.json", {
            "crs": "EPSG:27700",
            "levels": levels,
            "year": year,
            "workers_per_resident": round(float(zone_jobs.sum() / residents.sum()), 4),
            "categories": [{"key": key, "label": label, "covers": covers} for key, label, covers, _ in CATEGORIES],
        })
        self.stdout.write(self.style.SUCCESS(f"Wrote {sum(jobs['all'].values()):,} jobs ({year}) in {len(codes):,} zones."))

    def load_commutes(self, cache):
        """[(home area, workplace area, people)] for those who travel to work."""
        path = download(COMMUTES, cache / "wu03ew_msoa.zip")
        with zipfile.ZipFile(path) as z, z.open("wu03ew_msoa.csv") as f:
            rows = csv.reader(io.TextIOWrapper(f, encoding="utf-8-sig"))
            next(rows)  # home, workplace, everyone, those working at home, ...
            return [(row[0], row[1], int(row[2]) - int(row[3])) for row in rows]

    def commuting_curve(self, zone_middles, middles, square_km, residents, commutes):
        """The likelihood of commuting by distance, from the 2011 flows between middle areas."""
        numbers = {code: i for i, code in enumerate(sorted({code for code in zone_middles if code}))}
        zones = np.array([i for i, code in enumerate(zone_middles) if code])
        member_of = np.array([numbers[zone_middles[i]] for i in zones])
        count = len(numbers)
        people = np.maximum(np.bincount(member_of, residents[zones], count), 1)
        points = np.stack([
            np.bincount(member_of, residents[zones] * middles[zones, axis], count) / people for axis in (0, 1)], axis=1)
        flows = [(numbers[a], numbers[b], n) for a, b, n in commutes if a in numbers and b in numbers]
        kept = sum(n for _, _, n in flows)
        # Workplaces abroad, offshore, in Scotland or with no fixed place aren't areas.
        total = sum(n for _, b, n in commutes if b.startswith(("E02", "W02")))
        if kept < total * 0.9:
            raise CommandError(f"Only {kept:,} of {total:,} commutes are between areas that still exist.")
        homes, workplaces, trips = (np.array(column) for column in zip(*flows))
        curve = likelihood_by_distance(
            points, np.bincount(member_of, square_km[zones], count), homes, workplaces, trips.astype(float))
        shown = ", ".join(f"{km} km {curve[km * 10] * 100:.3g}%" for km in (2, 5, 10, 20, 30, 50, 80))
        self.stdout.write(f"Commuting by distance, from {kept:,} of {total:,} commutes, against {BAND_EDGES[0]} km: {shown}")
        return curve

    def set_data_zones(self, cache, areas):
        """Give each Scottish output area the code of its data zone."""
        url, name, _ = latest_link(NRS_GEOGRAPHY_PAGE, SCOTLAND_LOOKUP, "Scottish data zone lookup")
        with zipfile.ZipFile(download(url, cache / name)) as z:
            table = next((n for n in z.namelist() if re.search(r"OA\d+_DZ\d+_IZ\d+\.csv$", n, re.IGNORECASE)), None)
            if table is None:
                raise CommandError(f"No output area lookup in {name} ({z.namelist()}).")
            rows = csv.reader(io.StringIO(z.read(table).decode("utf-8-sig")))
            next(rows)
            zones = {row[0]: row[1] for row in rows}
        for area in areas:
            if area.code not in zones:
                raise CommandError(f"Output area {area.code} isn't in {name}.")
            area.zone_code = zones[area.code]

    def load_jobs(self, bres, zone_types):
        """Returns (year, {zone: name}, {category: {zone: jobs}})."""
        years, names = set(), {}
        jobs = {category[0]: {} for category in CATEGORIES}
        with ThreadPoolExecutor(max_workers=4) as pool:
            tasks = [(key, pool.submit(bres.rows, zone_type, sics))
                     for key, _, _, sics in CATEGORIES for zone_type in zone_types]
            for key, task in tasks:
                for row in task.result():
                    code = row["GEOGRAPHY_CODE"]
                    years.add(row["DATE_NAME"])
                    names[code] = row["GEOGRAPHY_NAME"]
                    jobs[key][code] = int(float(row["OBS_VALUE"] or 0))
        if len(years) != 1:
            raise CommandError(f"Expected jobs for one year, got {sorted(years)}.")
        for key, counts in jobs.items():
            if len(counts) != len(names):
                raise CommandError(f"Only {len(counts):,} of {len(names):,} zones have {key} jobs.")
        return int(years.pop()), names, jobs


def zone_points(areas, count):
    """(the point in each zone its residents are around, how many they are)."""
    zone = np.array([area.zone - 1 for area in areas])
    people = np.array([area.population for area in areas], float)
    middles = np.array([area.middle() for area in areas])
    weight = people + 1e-6  # so a zone nobody lives in still has a middle
    total = np.bincount(zone, weight, count)
    points = np.stack([np.bincount(zone, weight * middles[:, axis], count) / total for axis in (0, 1)], axis=1)
    return points, np.bincount(zone, people, count)


def write_json(path, data):
    path.write_text(json.dumps(data, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
