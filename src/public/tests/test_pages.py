"""The home page, and the files it needs."""

import json
import re
from pathlib import Path

from django.contrib.staticfiles import finders
from django.test import TestCase
from django.urls import reverse

from public.map_data import categories as categories_module


class PageTests(TestCase):
    def test_home_page_renders(self):
        self.assertEqual(self.client.get(reverse("public:index")).status_code, 200)

    def test_home_page_includes_map(self):
        response = self.client.get(reverse("public:index"))
        self.assertContains(response, 'id="map"')
        self.assertContains(response, "leaflet/leaflet.js")
        self.assertContains(response, "maplibre/maplibre-gl.js")
        self.assertContains(response, "maplibre-gl-leaflet/leaflet-maplibre-gl.js")
        self.assertContains(response, "public/js/map.js")
        self.assertContains(response, "public/css/map.css")
        self.assertContains(response, "public/data/gb_outline.geojson")
        self.assertContains(response, "public/data/oa/index.json")
        self.assertContains(response, "public/data/jobs/index.json")
        self.assertContains(response, "public/data/railways/index.json")

    def test_home_page_includes_colour_maps(self):
        response = self.client.get(reverse("public:index"))
        self.assertContains(response, 'id="colour-maps"')
        maps = response.context["colour_maps"]
        keys = [c["key"] for c in maps["colourings"]]
        self.assertEqual(len(keys), len(set(keys)))
        colours = []
        for c in maps["colourings"]:
            with self.subTest(key=c["key"]):
                self.assertRegex(c["key"], r"^[a-z_]+$")  # it's in links, before any hyphen
                self.assertNotEqual(c["key"], "none")
                self.assertIn(c["type"], ("areas", "elevation"))
                scales = [c["stops"], *c.get("options", {}).get("stops", {}).values()]
                if c["type"] == "elevation":
                    scales = [[height for height, _ in c["stops"]]]
                    colours += [colour for _, colour in c["stops"]]
                for scale in scales:
                    self.assertEqual(scale, sorted(set(scale)))
        distance = maps["station_distance"]
        self.assertIn(distance["default_gradient"], distance["gradients"])
        colours += [colour for row in distance["colours"] for colour in row["ramp"]]
        for colour in colours:
            with self.subTest(colour=colour):
                self.assertRegex(colour, r"^#[0-9a-f]{6}$")  # what colour-maps.js reads

    def test_home_page_includes_structures(self):
        response = self.client.get(reverse("public:index"))
        self.assertContains(response, 'id="structures"')
        structures = response.context["structures"]
        categories = json.loads((Path(categories_module.__file__).parent / "railway_categories.json").read_text(encoding="utf-8"))
        values = {v["value"] for v in categories["struct"]["values"]}  # what a line can be given
        self.assertLessEqual({*structures["from_ground_m"], structures["over_water"]}, values)
        heights = list(structures["from_ground_m"].values())
        self.assertNotIn(0, heights)
        self.assertEqual(len(heights), len(set(heights)))
        self.assertLess(min(heights), 0)
        self.assertGreater(max(heights), 0)
        self.assertGreaterEqual(structures["shortest_m"], 0)

    def test_hard_refresh_resets_railway_filters(self):
        url = reverse("public:index")
        self.assertNotContains(self.client.get(url), "data-reset-filters")
        self.assertNotContains(self.client.get(url, HTTP_CACHE_CONTROL="max-age=0"), "data-reset-filters")
        self.assertContains(self.client.get(url, HTTP_CACHE_CONTROL="no-cache"), "data-reset-filters")
        self.assertContains(self.client.get(url, HTTP_PRAGMA="no-cache"), "data-reset-filters")

    def test_map_code_files_exist(self):
        for path in ("leaflet/leaflet.js", "maplibre/maplibre-gl.js", "maplibre/maplibre-gl.css",
                     "maplibre-gl-leaflet/leaflet-maplibre-gl.js",
                     "public/js/map.js", "public/css/map.css"):
            with self.subTest(path=path):
                self.assertIsNotNone(finders.find(path))

    def test_every_imported_script_exists(self):
        scripts = Path(finders.find("public/js/map.js")).parent
        for script in scripts.rglob("*.js"):
            for name in re.findall(r'from "(\.[^"]+)"', script.read_text(encoding="utf-8")):
                with self.subTest(script=script.name, imports=name):
                    self.assertTrue((script.parent / name).exists())
