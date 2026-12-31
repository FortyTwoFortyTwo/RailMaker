"""Grouping tracks into route sections."""

import math

from django.test import SimpleTestCase

from public.map_data.track_groups import group_tracks, metres_per_degree


class TrackGroupingTests(SimpleTestCase):
    """Tracks side by side become one route section with a track count."""

    LAT = 52.0
    KX, KY = metres_per_degree(LAT)

    def _track(self, way_id, points, **props):
        """A track through (east_m, north_m) points, relative to 0°E, 52°N."""
        coords = [(e / self.KX, self.LAT + n / self.KY) for e, n in points]
        return ({"id": way_id, "kind": "rail", "tracks": 1, "elec": "ac_overhead", "mph": 100, "elr": "TST1", **props},
                coords)

    def _group(self, tracks):
        sections, pairs = group_tracks(tracks)
        return [props for props, _ in sections], sections, pairs

    def _length_m(self, coords):
        return sum(math.hypot((b[0] - a[0]) * self.KX, (b[1] - a[1]) * self.KY) for a, b in zip(coords, coords[1:]))

    def test_two_parallel_tracks_make_one_double_track_section(self):
        props, sections, _ = self._group([
            self._track(1, [(0, 0), (3000, 0)]),
            self._track(2, [(0, 4), (3000, 4)]),
        ])
        self.assertEqual(len(props), 1)
        self.assertEqual(props[0]["tracks"], 2)
        self.assertEqual(props[0]["ways"], [1, 2])
        # Drawn down the middle, the whole way.
        lat = sum(c[1] for c in sections[0][1]) / len(sections[0][1])
        self.assertAlmostEqual((lat - self.LAT) * 110540.0, 2.0, delta=0.5)
        self.assertGreater(self._length_m(sections[0][1]), 2900)

    def test_four_tracks_narrowing_to_two(self):
        props, sections, _ = self._group([
            self._track(1, [(0, 0), (4000, 0)]),
            self._track(2, [(0, 4), (4000, 4)]),
            self._track(3, [(0, 8), (2000, 8)]),
            self._track(4, [(0, 12), (2000, 12)]),
        ])
        by_tracks = {p["tracks"]: s for p, s in zip(props, sections)}
        self.assertEqual(sorted(by_tracks), [2, 4])
        self.assertAlmostEqual(self._length_m(by_tracks[4][1]), 2000, delta=150)
        self.assertAlmostEqual(self._length_m(by_tracks[2][1]), 2000, delta=150)

    def test_junction_gives_a_single_track_branch(self):
        tracks = [
            self._track(1, [(0, 0), (4000, 0)]),
            self._track(2, [(0, 4), (4000, 4)]),
            self._track(3, [(2000, 4), (2500, 60), (4000, 1000)]),  # leaves the main line
        ]
        props, _, _ = self._group(tracks)
        self.assertIn(2, [p["tracks"] for p in props])
        branch = [p for p in props if 3 in p["ways"] and p["tracks"] == 1]
        self.assertTrue(branch)
        # The branch track runs beside the main line only briefly, so zoomed in it's single too.
        self.assertEqual(tracks[2][0]["route_tracks"], 1)

    def test_short_platform_loop_does_not_split_the_route(self):
        props, _, _ = self._group([
            self._track(1, [(0, 0), (4000, 0)]),
            self._track(2, [(0, 4), (4000, 4)]),
            self._track(3, [(1950, 4), (2000, 9), (2100, 9), (2150, 4)]),  # 100 m loop
        ])
        self.assertEqual([p["tracks"] for p in props], [2])

    def test_tagged_route_count_wins_and_is_checked(self):
        props, _, pairs = self._group([
            self._track(1, [(0, 0), (3000, 0)], route_tracks=4),
            self._track(2, [(0, 4), (3000, 4)], route_tracks=4),
        ])
        self.assertEqual([p["tracks"] for p in props], [4])
        self.assertEqual(set(pairs), {(4, 2)})  # tagged 4, measured 2

    def test_different_routes_side_by_side_stay_apart(self):
        props, _, _ = self._group([
            self._track(1, [(0, 0), (3000, 0)]),
            self._track(2, [(0, 4), (3000, 4)], elr="OTH1"),
        ])
        self.assertEqual(sorted(p["tracks"] for p in props), [1, 1])

    def test_loop_without_an_elr_counts_with_the_tracks_beside_it(self):
        props, _, _ = self._group([
            self._track(1, [(0, 0), (4000, 0)], name="Test Line"),
            self._track(2, [(0, 4), (4000, 4)], name="Test Line"),
            self._track(3, [(1400, 4), (1500, 9), (2500, 9), (2600, 4)], name="Test Line", elr=None),
        ])
        self.assertEqual(sorted(p["tracks"] for p in props), [2, 2, 3])
        self.assertIn(3, next(p for p in props if p["tracks"] == 3)["ways"])

    def test_track_without_an_elr_beside_a_differently_named_route_stays_apart(self):
        props, _, _ = self._group([
            self._track(1, [(0, 0), (3000, 0)], name="Test Line"),
            self._track(2, [(0, 4), (3000, 4)], name="Other Line", elr=None),
        ])
        self.assertEqual(sorted(p["tracks"] for p in props), [1, 1])

    def test_speeds_and_electrification_across_the_tracks(self):
        props, _, _ = self._group([
            self._track(1, [(0, 0), (3000, 0)], mph=125),
            self._track(2, [(0, 4), (3000, 4)], mph=100, elec="dc_third_rail"),
        ])
        self.assertEqual(len(props), 1)
        self.assertEqual((props[0]["mph"], props[0]["mph_min"], props[0]["elec"]), (125, 100, "mixed"))

    def test_untagged_tracks_get_their_sections_count(self):
        tracks = [
            self._track(1, [(0, 0), (3000, 0)]),
            self._track(2, [(0, 4), (3000, 4)]),
            self._track(3, [(0, 40), (3000, 40)], elr="OTH1", route_tracks=4),  # tagged: kept
            self._track(4, [(0, 80), (3000, 80)], elr="SID1", service="siding"),
        ]
        group_tracks(tracks)
        self.assertEqual([p.get("route_tracks") for p, _ in tracks], [2, 2, 4, None])

    def test_tracks_each_tagged_with_the_routes_count_are_one_track(self):
        tracks = [self._track(n, [(0, 4 * n), (3000, 4 * n)], tracks=4, route_tracks=4) for n in range(1, 5)]
        props, _, _ = self._group(tracks)
        self.assertEqual([(p["tracks"], p["route_tracks"]) for p, _ in tracks], [(1, 4)] * 4)
        self.assertEqual([p["tracks"] for p in props], [4])

    def test_line_standing_for_several_tracks_keeps_its_count(self):
        tracks = [
            # Alone, in two ways end to end (one too short to be sampled but at its ends).
            self._track(1, [(0, 0), (3000, 0)], tracks=2, route_tracks=2),
            self._track(2, [(3000, 0), (3010, 0)], tracks=2, route_tracks=2),
            # Fewer lines mapped than tagged.
            self._track(3, [(0, 500), (3000, 500)], elr="OTH1", tracks=4, route_tracks=4),
            self._track(4, [(0, 504), (3000, 504)], elr="OTH1", tracks=4, route_tracks=4),
            # Beside another track for only a little of the way.
            self._track(5, [(0, 1000), (3000, 1000)], elr="OTH2", tracks=2, route_tracks=2),
            self._track(6, [(0, 1004), (500, 1004)], elr="OTH2"),
        ]
        group_tracks(tracks)
        self.assertEqual([p["tracks"] for p, _ in tracks], [2, 2, 4, 4, 2, 1])

    def test_sidings_are_left_out(self):
        props, _, _ = self._group([
            self._track(1, [(0, 0), (3000, 0)]),
            self._track(2, [(0, 4), (3000, 4)], service="siding"),
        ])
        self.assertEqual([p["tracks"] for p in props], [1])
