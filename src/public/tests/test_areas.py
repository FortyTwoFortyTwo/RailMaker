"""Area tiles, and the jobs and commuting worked out for areas."""

import math

import numpy as np
from django.core.management.base import CommandError
from django.test import SimpleTestCase

from public.management.commands import build_jobs
from public.map_data import commuting, tiles, water


def square(x, y, size, hole=False):
    """A square ring in metres from its bottom left corner: clockwise, or anticlockwise for a hole."""
    ring = [(x, y), (x, y + size), (x + size, y + size), (x + size, y), (x, y)]
    return [value for point in (ring[::-1] if hole else ring) for value in point]


class ReachTests(SimpleTestCase):
    def test_leaving_out_what_is_too_far_changes_nothing(self):
        # Against every pair, over an area several times wider than anyone commutes.
        random = np.random.default_rng(1)
        points, area_km2 = random.uniform(0, 400_000, (700, 2)), random.uniform(0.1, 50, 700)
        counts = random.uniform(0, 1000, (700, 2))
        curve = np.append(np.linspace(1, 0.1, 1001), 0.0)
        steps = np.rint(commuting.distances(points, area_km2, 0, 700) / commuting.STEP_KM).astype(int)
        expected = curve[np.minimum(steps, len(curve) - 1)] @ counts
        np.testing.assert_allclose(commuting.in_reach(points, area_km2, counts, curve), expected, rtol=1e-12)


class TileTests(SimpleTestCase):
    def polygons(self, areas, shape_of, zoom=10):
        shape, start, end = tiles.Shapes(areas).snapped(zoom, 1, np.array(shape_of))
        return {n: tiles.outline(zip(start[shape == n].tolist(), end[shape == n].tolist())) for n in set(shape.tolist())}

    def test_grid_references_to_web_mercator(self):
        # Ordnance Survey's own worked example: Caister Water Tower, its WGS84 position.
        x, y = tiles.bng_to_mercator(np.array([651409.903]), np.array([313177.270]))
        self.assertAlmostEqual((x[0] - 0.5) * 360, 1.716038, places=4)
        self.assertAlmostEqual(math.degrees(math.atan(math.sinh((0.5 - y[0]) * 2 * math.pi))), 52.657979, places=4)

    def test_sizes_and_middles(self):
        with_hole = [square(500_000, 200_000, 3000), square(501_000, 201_000, 1000, hole=True)]
        shapes = tiles.Shapes([with_hole, [square(400_000, 300_000, 500)]])
        self.assertEqual(shapes.square_metres().tolist(), [8_000_000, 250_000])
        self.assertEqual(shapes.middles().tolist(), [[501_500, 201_500], [400_250, 300_250]])

    def test_neighbours_in_one_shape_merge(self):
        # The left square's right side is the right one's left side.
        areas = [[square(500_000, 200_000, 1000)], [square(501_000, 200_000, 1000)]]
        merged = self.polygons(areas, [0, 0])
        self.assertEqual([len(polygon) for polygon in merged[0]], [1])
        apart = self.polygons(areas, [0, 1])
        area = {n: tiles.doubled_area(polygons[0][0]) for n, polygons in apart.items()}
        self.assertEqual(tiles.doubled_area(merged[0][0][0]), area[0] + area[1])
        shared = set(apart[0][0][0]) & set(apart[1][0][0])
        self.assertEqual(len(shared), 2)  # no gap between them

    def test_holes_go_with_the_polygon_around_them(self):
        around = [square(500_000, 200_000, 3000), square(501_000, 201_000, 1000, hole=True)]
        elsewhere = [square(520_000, 200_000, 4000)]
        polygons = self.polygons([around + elsewhere], [0])[0]
        self.assertEqual(sorted(len(polygon) for polygon in polygons), [1, 2])
        # Filled by another area of the same shape, the hole goes.
        polygons = self.polygons([around, [square(501_000, 201_000, 1000)]], [0, 0])[0]
        self.assertEqual([len(polygon) for polygon in polygons], [1])

    def test_every_ring_closes_when_edges_land_on_each_other(self):
        # Two parts of a shape that simplifying has laid over each other, sharing some edges.
        areas = [[square(500_000, 200_000, 1000)], [square(500_000, 200_000, 1000)]]
        polygons = self.polygons(areas, [0, 0])[0]
        self.assertEqual([len(polygon[0]) for polygon in polygons], [4, 4])

    def test_shapes_too_small_to_see_are_left_out(self):
        areas = [[square(500_000, 200_000, 1)], [square(400_000, 200_000, 50_000)]]
        self.assertEqual(set(self.polygons(areas, [0, 1], zoom=4)), {1})

    def test_a_polygon_is_cut_between_the_tiles_it_touches(self):
        size, buffer = tiles.EXTENT, tiles.BUFFER
        pieces = tiles.cut([[[(size - 1000, 500), (size + 1000, 500), (size + 1000, 900), (size - 1000, 900)]]])
        self.assertEqual(set(pieces), {(0, 0), (1, 0)})
        self.assertEqual(max(x for x, _ in pieces[0, 0][0][0]), size + buffer)
        self.assertEqual(min(x for x, _ in pieces[1, 0][0][0]), -buffer)

    def test_drawing_commands(self):
        # The vector tile specification's example polygon, whose commands it gives.
        self.assertEqual(list(tiles.geometry([[[(3, 6), (8, 12), (20, 34)]]])), [9, 6, 12, 18, 10, 12, 24, 44, 15])


class CommutingTests(SimpleTestCase):
    def test_likelihood_is_the_trips_made_over_those_expected(self):
        # Of those living in one place, most work 1 km away, 100 work 2.5 km and 20 work 9 km
        # away. The workplaces take the same numbers from elsewhere, so distance is all that differs.
        points = np.array([[0, 0], [1000, 0], [0, 2500], [0, -9000], [300_000, 0]], float)
        homes, workplaces = np.array([0, 0, 0, 4, 4]), np.array([1, 2, 3, 2, 3])
        curve = commuting.likelihood_by_distance(
            points, np.ones(5), homes, workplaces, np.array([500.0, 100, 20, 20, 100]))
        self.assertAlmostEqual(curve[25], 1)
        self.assertAlmostEqual(curve[90], 20 / 100)
        self.assertEqual(curve[-1], 0)
        # Walkable trips are ignored, however many there are.
        self.assertEqual(curve[14], 0)
        self.assertAlmostEqual(curve[15], 1)
        self.assertTrue((np.diff(curve[15:]) <= 0).all())

    def test_homes_and_jobs_in_reach_of_each_other_count_for_more(self):
        # Most homes are beside a town full of jobs; the rest, and some jobs, are far from anything.
        points = np.array([[0, 0], [2000, 0], [500_000, 0], [900_000, 0]], float)
        residents = np.array([3000.0, 0, 1000, 0])
        jobs = np.array([0.0, 1500, 0, 500])
        curve = np.append(np.linspace(1, 0.01, 1000), 0)
        leaving, arriving = commuting.likely_commuters(points, np.ones(4), residents, jobs, curve)
        self.assertGreater(leaving[0], 0)
        self.assertGreater(arriving[1], 0)
        self.assertEqual(leaving[2], 0)
        # The far town has no workers in reach.
        self.assertEqual(arriving[3], 0)
        self.assertTrue((leaving <= residents / 2).all() and (arriving <= jobs).all())


class JobCategoryTests(SimpleTestCase):
    def test_industry_ids_and_query(self):
        names = [(1, "Total"), (47, "47 : Retail trade"), (471, "471 : Non-specialised stores"), (55, "55 : Accommodation")]
        ids = build_jobs.industry_ids({"structure": {"codelists": {"codelist": [
            {"code": [{"value": value, "description": {"value": name}} for value, name in names]}]}}})
        self.assertEqual(build_jobs.industry_query(None, ids), 1)
        self.assertEqual(build_jobs.industry_query(["471", "55"], ids), "MAKE|jobs|471;55")
        with self.assertRaises(CommandError):
            build_jobs.industry_query(["99"], ids)

    def test_no_industry_is_counted_twice(self):
        codes = [sic for _, _, _, sics in build_jobs.CATEGORIES for sic in sics or []]
        for a in codes:
            self.assertEqual([b for b in codes if b.startswith(a)], [a])


class WaterTests(SimpleTestCase):
    def test_land_is_read_back_from_a_tile(self):
        # Two areas side by side, the second with a lake in it, in a tile 4096 across.
        left = [[(0, 0), (1024, 0), (1024, 2048), (0, 2048)]]
        right = [[(1024, 0), (3072, 0), (3072, 2048), (1024, 2048)],
                 [(1536, 512), (1536, 1024), (2048, 1024), (2048, 512)]]
        data = tiles.encode("zones", [(1, tiles.geometry([left]), {}), (2, tiles.geometry([right]), {"code": "a"})])
        land = water.land_in(water.tile_edges(data), 8)
        expected = np.zeros((8, 8), bool)
        expected[:4, :6] = True
        expected[1, 3] = False
        np.testing.assert_array_equal(land, expected)

    def test_only_wide_water_is_kept(self):
        land = np.ones((60, 60), bool)
        land[:, 5:8] = False    # a river 3 cells wide
        land[:, 30:50] = False  # an estuary 20 wide
        wide = water.wide_water(land, 4)
        self.assertFalse(wide[:, :30].any())
        self.assertTrue(wide[10:50, 30:50].all())
        self.assertFalse(wide[:, 50:].any())
