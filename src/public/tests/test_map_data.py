"""The generated map data, once it's built."""

import json
import math
import unittest
from pathlib import Path

from django.contrib.staticfiles import finders
from django.test import SimpleTestCase

from public.map_data.categories import CLASSIFIED, category_values, map_categories

from ._data import OA_INDEX, MAP_DATA_BUILT, RAILWAYS_INDEX, RAILWAYS_BUILT


@unittest.skipUnless(MAP_DATA_BUILT, "map data not built; run `py manage.py build_map_data`")
class MapDataTests(SimpleTestCase):
    def test_map_data_files_exist(self):
        for path in ("public/data/gb_outline.geojson", "public/data/oa/index.json"):
            with self.subTest(path=path):
                self.assertIsNotNone(finders.find(path))

    def test_area_tiles_listed_in_index_exist(self):
        index = json.loads(OA_INDEX.read_text(encoding="utf-8"))
        self.assertEqual(set(index["census"]), {"E", "W", "S"})
        self.assertEqual(set(index["tiles"]), {"zones", "areas"})
        for layer, tiles in index["tiles"].items():
            self.assertTrue(tiles)
            for tile in tiles:
                self.assertTrue((OA_INDEX.parent / layer / f"{tile}.pbf").exists(), f"{layer}/{tile}")

    def test_every_zone_has_figures(self):
        zones = json.loads((OA_INDEX.parent / "zones.json").read_text(encoding="utf-8"))
        self.assertEqual({code[0] for code in zones["codes"]}, {"E", "W", "S"})
        for figures in ("area", "population", "points"):
            self.assertEqual(len(zones[figures]), len(zones["codes"]), figures)
        self.assertGreater(min(zones["area"]), 0)

    @unittest.skipUnless((OA_INDEX.parent / "water.json").exists(), "water not built; run `py manage.py build_water`")
    def test_harbours_are_wide_water_but_not_the_thames_in_london(self):
        water = json.loads((OA_INDEX.parent / "water.json").read_text(encoding="utf-8"))
        self.assertEqual({sum(runs) for runs in water["rows"]}, {water["width"]})
        for place, lat, lon, expected in (
            ("Portsmouth Harbour", 50.7965, -1.1140, True), ("the Mersey", 53.4000, -3.0050, True),
            ("the Thames at Westminster", 51.5010, -0.1230, False), ("Birmingham", 52.4800, -1.9000, False),
        ):
            with self.subTest(place=place):
                size = 2 ** water["zoom"] * water["cells"]
                x = (lon / 360 + 0.5) * size - water["x"] * water["cells"]
                y = (0.5 - math.asinh(math.tan(math.radians(lat))) / (2 * math.pi)) * size - water["y"] * water["cells"]
                turns, end = 0, 0
                for turns, run in enumerate(water["rows"][int(y)]):
                    end += run
                    if x < end:
                        break
                self.assertEqual(turns % 2 == 1, expected)


@unittest.skipUnless(RAILWAYS_BUILT, "railway data not built; run `py manage.py build_railways`")
class RailwayDataTests(SimpleTestCase):
    def test_overview_and_listed_blocks_exist(self):
        index = json.loads(RAILWAYS_INDEX.read_text(encoding="utf-8"))
        self.assertIsNotNone(finders.find("public/data/railways/overview.geojson"))
        self.assertTrue(index["blocks"])
        for key in index["blocks"]:
            with self.subTest(block=key):
                self.assertIsNotNone(finders.find(f"public/data/railways/blocks/{key}.geojson"))

    def test_stations_and_their_platforms(self):
        stations = json.loads((RAILWAYS_INDEX.parent / "stations.geojson").read_text(encoding="utf-8"))["features"]
        self.assertGreater(len(stations), 2500)  # GB has about 2,600 main-line stations alone
        names = set()
        for f in stations:
            p = f["properties"]
            self.assertEqual(f["geometry"]["type"], "Point")
            self.assertIn(p["place"], category_values("place"))
            if p["place"] == "closed":
                self.assertNotEqual(p["status"], "open")
            else:
                self.assertIn(p["stn_kind"], category_values("kind"))
            names.add(p.get("name"))
        self.assertEqual({f["properties"]["place"] for f in stations}, set(category_values("place")))
        # Most stations are on lines whose electrification is recorded, which they take.
        open_stations = [f for f in stations if f["properties"]["place"] == "station"]
        self.assertGreater(sum("elec" in f["properties"] for f in open_stations), len(open_stations) / 2)
        self.assertTrue(any(f["properties"].get("crs") for f in stations))
        # Every platform in a block belongs to a station on the map.
        index = json.loads(RAILWAYS_INDEX.read_text(encoding="utf-8"))
        platforms = 0
        for key in index["blocks"][::20]:
            block = json.loads((RAILWAYS_INDEX.parent / "blocks" / f"{key}.geojson").read_text(encoding="utf-8"))
            for f in block["features"]:
                if f["properties"].get("pf"):
                    platforms += 1
                    self.assertIn(f["geometry"]["type"], ("Polygon", "LineString"))
                    if "stn" in f["properties"]:
                        self.assertIn(f["properties"]["stn"], names)
        self.assertGreater(platforms, 0)

    def test_index_lists_the_categories_for_the_map(self):
        index = json.loads(RAILWAYS_INDEX.read_text(encoding="utf-8"))
        self.assertEqual(index["categories"], map_categories())

    def test_overview_has_only_running_lines_with_known_values(self):
        path = RAILWAYS_INDEX.parent / "overview.geojson"
        features = json.loads(path.read_text(encoding="utf-8"))["features"]
        self.assertGreater(sum(len(f["geometry"]["coordinates"]) for f in features), 10000)
        for f in features:
            p = f["properties"]
            self.assertEqual(f["geometry"]["type"], "MultiLineString")
            if p.get("st"):  # a bridge or tunnel
                self.assertIn(p["struct"], category_values("struct"))
                continue
            self.assertEqual(p.get("sec") == 1, p["status"] == "open")  # the rest have no sections
            self.assertNotIn("ways", p)
            self.assertNotIn("service", p)
            if p.get("sec"):
                self.assertIn(p["kind"], category_values("kind"))
            self.assertGreaterEqual(p["tracks"], 1)
            for prop in CLASSIFIED:
                if prop in p:
                    self.assertIn(p[prop], category_values(prop), prop)
        # Most of the network is electrified one way or another, and much of it has speeds.
        self.assertTrue(any(f["properties"].get("elec") == "ac_overhead" for f in features))
        self.assertTrue(any(f["properties"].get("elec") == "dc_third_rail" for f in features))
        self.assertTrue(any("mph" in f["properties"] for f in features))
        self.assertEqual({f["properties"].get("status") for f in features} - {None}, set(category_values("status")))
        self.assertEqual({f["properties"].get("kind") for f in features} - {None}, set(category_values("kind")))
        self.assertTrue(any(f["properties"].get("owner") == "hs2" for f in features))


@unittest.skipUnless(MAP_DATA_BUILT and finders.find("public/data/jobs/index.json"), "jobs data not built; run `py manage.py build_jobs`")
class JobsDataTests(SimpleTestCase):
    def setUp(self):
        self.jobs = json.loads(Path(finders.find("public/data/jobs/index.json")).read_text(encoding="utf-8"))
        self.zones = json.loads((OA_INDEX.parent / "zones.json").read_text(encoding="utf-8"))

    def test_every_zone_has_a_value_for_every_category(self):
        self.assertEqual(set(self.jobs["jobs"]), {c["key"] for c in self.jobs["categories"]})
        for values in (self.jobs["names"], self.jobs["commuters_from"], self.jobs["commuters_to"],
                       *self.jobs["jobs"].values()):
            self.assertEqual(len(values), len(self.zones["codes"]))

    def test_likely_commuters_are_some_of_the_workers_and_jobs(self):
        ratio = self.jobs["workers_per_resident"]
        for people, jobs, leaving, arriving in zip(self.zones["population"], self.jobs["jobs"]["all"],
                                                   self.jobs["commuters_from"], self.jobs["commuters_to"]):
            self.assertTrue(0 <= leaving <= people * ratio + 1)
            self.assertTrue(0 <= arriving <= jobs)

    def test_the_city_of_london_has_the_most_jobs(self):
        jobs = self.jobs["jobs"]["all"]
        self.assertIn("City of London", self.jobs["names"][jobs.index(max(jobs))])
