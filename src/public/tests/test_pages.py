"""The home page, and the files it needs."""

import re
from pathlib import Path

from django.contrib.staticfiles import finders
from django.test import TestCase
from django.urls import reverse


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
        for script in scripts.glob("*.js"):
            for name in re.findall(r'from "\./([^"]+)"', script.read_text(encoding="utf-8")):
                with self.subTest(script=script.name, imports=name):
                    self.assertTrue((scripts / name).exists())
