"""How long and wide platforms are measured to be."""

import math

from django.test import SimpleTestCase

from public.map_data.platform_size import platform_size, tagged_metres
from public.map_data.stations import match_stations

LAT = 51.5
M_LON = 1 / (111320 * math.cos(math.radians(LAT)))  # a metre in degrees, near enough
M_LAT = 1 / 110540


def metres(*points):
    return [[x * M_LON, LAT + y * M_LAT] for x, y in points]


class PlatformSizeTests(SimpleTestCase):
    TRACK = metres((-500, -1.5), (500, -1.5))
    BOX = metres((0, 0), (200, 0), (200, 4), (0, 4), (0, 0))

    def assertSize(self, size, length, width):
        self.assertAlmostEqual(size["len"], length, delta=2)
        self.assertAlmostEqual(size["wid"], width, delta=0.1)

    def test_outline(self):
        self.assertSize(platform_size({}, self.BOX, [self.TRACK]), 200, 4)
        self.assertSize(platform_size({}, self.BOX[::-1], [self.TRACK]), 200, 4)  # drawn the other way
        self.assertSize(platform_size({}, self.BOX, []), 200, 4)                  # no track beside it

    def test_an_islands_sides_are_not_added_together(self):
        self.assertSize(platform_size({}, self.BOX, [self.TRACK, metres((-500, 5.5), (500, 5.5))]), 200, 4)

    def test_a_track_in_short_lengths_is_one_side(self):
        tracks = [metres((-50, -1.5), (90, -1.5)), metres((90, -1.5), (100, -1.5)), metres((100, -1.5), (300, -1.5))]
        self.assertSize(platform_size({}, self.BOX, tracks), 200, 4)

    def test_only_the_side_trains_stand_along_counts(self):
        # Its track ends 60 m short, as at a bay.
        self.assertSize(platform_size({}, self.BOX, [metres((60, -1.5), (500, -1.5))]), 144, 4)

    def test_width_range(self):
        tapered = metres((0, 0), (200, 0), (200, 2), (0, 10), (0, 0))
        size = platform_size({}, tapered, [self.TRACK])
        self.assertSize(size, 200, 6)
        self.assertLess(size["wid_min"], 3)
        self.assertGreater(size["wid_max"], 9)

    def test_a_line_has_only_a_length(self):
        self.assertEqual(platform_size({}, metres((0, 0), (100, 0)), []), {"len": 100})

    def test_tagged_sizes_come_first(self):
        self.assertEqual(platform_size({"length": "215m", "width": "3"}, self.BOX, [self.TRACK]), {"len": 215, "wid": 3.0})
        self.assertEqual([tagged_metres(v) for v in ("136", "3.5 m", "12 ft", "0", None)], [136, 3.5, None, None, None])

    def test_sizes_are_on_the_maps_platforms(self):
        _, [(props, _)] = match_stations(
            [("n1", {"railway": "station"}, metres((100, 2))[0])],
            [(10, {"railway": "platform"}, self.BOX)], [({"id": 1, "kind": "rail"}, self.TRACK)])
        self.assertSize(props, 200, 4)
