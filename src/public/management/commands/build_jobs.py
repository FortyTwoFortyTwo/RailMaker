"""Work out the jobs and likely commuting in each of the map's zones: where people travel to work,
and where homes and jobs are in reach of each other. Run build_output_areas first: it makes the
zones.

Sources (Open Government Licence). Each run uses the newest release it can find:
  * Jobs: the Business Register and Employment Survey (BRES, ONS), open access on Nomis, for
    each zone, by industry. Counts are of people employed at workplaces there, rounded by ONS,
    and leave out farms.
  * Commutes: the 2011 census's flows between homes and workplaces in England & Wales, bulk
    download from Nomis, for how likely commutes of each distance are (see map_data/commuting.py).

Output, in public/static/public/data/jobs/:
  index.json   The year of the jobs data, the job categories and the workers per resident the
               likely commuters are based on; then, with an entry for each zone in zones.json,
               "names", "jobs" ({category: [...]}), and "commuters_from" and "commuters_to", the
               likely commuters from the homes there and to the jobs there.

Usage:
    python manage.py build_jobs [--cache-dir DIR]
"""

import csv
import io
import json
import re
import shutil
import tempfile
import zipfile
import zlib
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from pathlib import Path

import numpy as np
from django.core.management.base import BaseCommand, CommandError

from public.map_data.commuting import BAND_EDGES, likelihood_by_distance, likely_commuters
from public.map_data.sources import CACHE_DIR_HELP, DATA_DIR, download, fetch_json
from .build_output_areas import OUTPUT_DIR as ZONES_DIR, write_json

BRES = "https://www.nomisweb.co.uk/api/v01/dataset/NM_189_1"
# Nomis's own names for the zones, by the census year the boundaries belong to.
EW_ZONES = "{year} super output areas - lower layer"
SCOTLAND_ZONES = "{year} scottish data zones"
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
    help = "Download jobs by place of work and industry for GB, and work out the likely commuting, for the map."

    def add_arguments(self, parser):
        parser.add_argument("--cache-dir", help=CACHE_DIR_HELP)

    def handle(self, *args, **options):
        zones_file = ZONES_DIR / "zones.json"
        if not zones_file.exists():
            raise CommandError("The map's zones aren't built: run build_output_areas first.")
        zones = json.loads(zones_file.read_text(encoding="utf-8"))
        census = json.loads((ZONES_DIR / "index.json").read_text(encoding="utf-8"))["census"]
        codes = zones["codes"]

        cache_dir = options["cache_dir"]
        with nullcontext(cache_dir) if cache_dir else tempfile.TemporaryDirectory(prefix="railmaker-jobs-") as folder:
            bres = Bres(Path(folder))
            self.stdout.write(f"Jobs: {len(CATEGORIES)} categories from Nomis...")
            ew_year = census["E"]["year"]
            year, names, jobs = self.load_jobs(bres, [
                EW_ZONES.format(year=ew_year), SCOTLAND_ZONES.format(year=census["S"]["year"])])
            middle_areas = {row["GEOGRAPHY_NAME"]: row["GEOGRAPHY_CODE"]
                            for row in bres.rows(MIDDLE_AREAS.format(year=ew_year), None)}
            commutes = self.load_commutes(Path(folder))

        without_jobs = [code for code in codes if code not in names]
        if len(without_jobs) > len(codes) * 0.01:
            raise CommandError(f"{len(without_jobs):,} of {len(codes):,} zones have no jobs data.")

        self.stdout.write("Working out the likely commuting...")
        points, square_km = np.array(zones["points"]), np.array(zones["area"])
        residents = np.array(zones["population"], float)
        zone_jobs = np.array([jobs["all"].get(code, 0) for code in codes], float)
        curve = self.commuting_curve(
            [middle_areas.get(names.get(code, "")[:-1]) for code in codes], points, square_km, residents, commutes)
        commuters_from, commuters_to = likely_commuters(points, square_km, residents, zone_jobs, curve)

        if OUTPUT_DIR.exists():
            shutil.rmtree(OUTPUT_DIR)
        OUTPUT_DIR.mkdir(parents=True)
        write_json(OUTPUT_DIR / "index.json", {
            "year": year,
            "workers_per_resident": round(float(zone_jobs.sum() / residents.sum()), 4),
            "categories": [{"key": key, "label": label, "covers": covers} for key, label, covers, _ in CATEGORIES],
            "names": [names.get(code, code) for code in codes],
            "jobs": {key: [counts.get(code, 0) for code in codes] for key, counts in jobs.items()},
            "commuters_from": [round(n) for n in commuters_from.tolist()],
            "commuters_to": [round(n) for n in commuters_to.tolist()],
        })
        self.stdout.write(self.style.SUCCESS(f"Wrote {sum(jobs['all'].values()):,} jobs ({year}) in {len(codes):,} zones."))

    def load_commutes(self, cache):
        """The (home areas, workplace areas, people) of those who travel to work, as arrays."""
        path = download(COMMUTES, cache / "wu03ew_msoa.zip")
        with zipfile.ZipFile(path) as z, z.open("wu03ew_msoa.csv") as f:
            # The first columns: home, workplace, everyone, those working at home.
            rows = np.loadtxt(io.TextIOWrapper(f, encoding="utf-8-sig"), delimiter=",", skiprows=1, quotechar='"',
                              usecols=range(4), dtype=[("home", "U9"), ("work", "U9"), ("all", int), ("at_home", int)])
        return rows["home"], rows["work"], rows["all"] - rows["at_home"]

    def commuting_curve(self, zone_middles, middles, square_km, residents, commutes):
        """The likelihood of commuting by distance, from the 2011 flows between middle areas."""
        zones = np.array([i for i, code in enumerate(zone_middles) if code])
        areas, member_of = np.unique([zone_middles[i] for i in zones], return_inverse=True)
        count = len(areas)
        people = np.maximum(np.bincount(member_of, residents[zones], count), 1)
        points = np.stack([
            np.bincount(member_of, residents[zones] * middles[zones, axis], count) / people for axis in (0, 1)], axis=1)

        homes, workplaces, trips = commutes
        kept = np.isin(homes, areas) & np.isin(workplaces, areas)
        # Workplaces abroad, offshore, in Scotland or with no fixed place aren't areas.
        total = trips[np.char.startswith(workplaces, "E02") | np.char.startswith(workplaces, "W02")].sum()
        homes, workplaces, trips = np.searchsorted(areas, homes[kept]), np.searchsorted(areas, workplaces[kept]), trips[kept]
        if trips.sum() < total * 0.9:
            raise CommandError(f"Only {trips.sum():,} of {total:,} commutes are between areas that still exist.")
        curve = likelihood_by_distance(
            points, np.bincount(member_of, square_km[zones], count), homes, workplaces, trips.astype(float))
        shown = ", ".join(f"{km} km {curve[km * 10] * 100:.3g}%" for km in (2, 5, 10, 20, 30, 50, 80))
        self.stdout.write(f"Commuting by distance, from {trips.sum():,} of {total:,} commutes, against {BAND_EDGES[0]} km: {shown}")
        return curve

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
