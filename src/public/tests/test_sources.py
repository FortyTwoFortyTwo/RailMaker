"""Finding the newest release of each data source."""

from unittest import mock

from django.test import SimpleTestCase

from public.map_data import sources


class LatestSourceTests(SimpleTestCase):
    """The builds pick the newest published release; these check that choice offline."""

    def _pick(self, pattern, names):
        services = {"services": [{"name": n, "type": "FeatureServer"} for n in names]}
        with mock.patch.object(sources, "fetch_json", side_effect=[services, {"fields": []}]):
            name, _, _, _ = sources.latest_arcgis_service(pattern, "test")
        return name

    def test_countries_pick_newest_whatever_the_month(self):
        from public.management.commands.build_gb_outline import COUNTRIES_SERVICE

        names = [
            "Countries_December_2021_UK_BUC_2022",
            "Countries_December_2022_UK_BUC",
            "Countries_December_2025_Boundaries_UK_BUC",
            "Countries_May_2025_Boundaries_UK_BUC",
        ]
        self.assertEqual(self._pick(COUNTRIES_SERVICE, names), "Countries_December_2025_Boundaries_UK_BUC")
        # A May release in a later year beats December of the year before.
        self.assertEqual(
            self._pick(COUNTRIES_SERVICE, names + ["Countries_May_2026_Boundaries_UK_BUC"]),
            "Countries_May_2026_Boundaries_UK_BUC",
        )
        # Within a year, a later month wins, then a higher version.
        self.assertEqual(
            self._pick(COUNTRIES_SERVICE, ["Countries_May_2026_UK_BUC", "Countries_Sept_2026_UK_BUC",
                                           "Countries_Sept_2026_UK_BUC_V2"]),
            "Countries_Sept_2026_UK_BUC_V2",
        )

    def test_output_areas_pick_newest_whatever_the_month(self):
        from public.management.commands.build_output_areas import EW_BOUNDARY_SERVICE

        names = ["OA_2021_EW_BGC_V2_RUC", "OA_2021_EW_BGC_V1", "OA_DEC_2011_BGC_EW_joined"]
        self.assertEqual(self._pick(EW_BOUNDARY_SERVICE, names), "OA_2021_EW_BGC_V2_RUC")
        self.assertEqual(self._pick(EW_BOUNDARY_SERVICE, names + ["OA_March_2031_EW_BGC"]), "OA_March_2031_EW_BGC")

    def test_latest_arcgis_service_ignores_other_products_and_map_servers(self):
        pattern = r"OA_(?P<year>\d{4})_EW_BGC_V(?P<version>\d+)(?:_RUC)?"
        services = {"services": [
            {"name": "OA_2011_EW_BGC_V3", "type": "FeatureServer"},
            {"name": "OA_2021_EW_BGC_V2_RUC", "type": "FeatureServer"},
            {"name": "OA_2021_EW_BFE_V9", "type": "FeatureServer"},   # different product
            {"name": "OA_2031_EW_BGC_V1", "type": "MapServer"},       # not a FeatureServer
        ]}
        with mock.patch.object(sources, "fetch_json", side_effect=[services, {"fields": []}]):
            name, url, _, match = sources.latest_arcgis_service(pattern, "test")
        self.assertEqual(name, "OA_2021_EW_BGC_V2_RUC")
        self.assertIn("/OA_2021_EW_BGC_V2_RUC/FeatureServer/0/query", url)
        self.assertEqual(match.group("year"), "2021")

    def test_latest_link_picks_newest_year(self):
        page = b"""
            <a href="/media/aaa/output-area-2011-mhw.zip">2011</a>
            <a href="/media/bbb/output-area-2022-mhw.zip">2022</a>
            <a href="/media/ccc/output-area-2022-eor.zip">extent of realm</a>
        """
        sources.links_on.cache_clear()
        with mock.patch.object(sources, "fetch", return_value=page):
            url, name, _ = sources.latest_link("https://example.org/page", r"output-area-(\d{4})-mhw\.zip", "test")
        sources.links_on.cache_clear()
        self.assertEqual(url, "https://example.org/media/bbb/output-area-2022-mhw.zip")
        self.assertEqual(name, "output-area-2022-mhw.zip")

    def test_field_matching_finds_versioned_field(self):
        layer = {"fields": [{"name": "FID"}, {"name": "CTRY25CD"}, {"name": "CTRY25NM"}]}
        self.assertEqual(sources.field_matching(layer, r"CTRY\d{2}CD", "test"), "CTRY25CD")
