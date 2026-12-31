"""Stations and platforms, and the lines they go with."""

from django.test import SimpleTestCase

from public.map_data.stations import (
    is_platform, match_stations, platform_count, platform_layer, platform_properties, station_properties,
)
from public.management.commands.build_railways import platform_feature


class StationTests(SimpleTestCase):
    """Which stations and platforms the map shows, and how they're tied together."""

    LINE = ({"id": 1, "kind": "rail"}, [[-0.01, 51.5], [0.01, 51.5]])  # ~1.4 km east-west

    def test_station_tags(self):
        props = station_properties("n1", {
            "railway": "station", "name": "Ashford International", "ref:crs": "AFK",
            "operator": "Network Rail", "wheelchair": "yes", "public_transport": "station",
        })
        self.assertEqual(props, {"id": "n1", "name": "Ashford International", "crs": "AFK",
                                 "operator": "Network Rail", "wc": "yes", "place": "station"})
        self.assertIsNotNone(station_properties("n2", {"railway": "halt", "name": "Request Stop"}))
        self.assertEqual(station_properties("n3", {"railway": "station", "usage": "tourism"})["her"], 1)
        self.assertEqual(station_properties("n5", {"railway": "tram_stop"})["place"], "tram_stop")
        self.assertEqual(station_properties("n6", {"railway": "station", "disused": "yes"})["place"], "closed")
        for tags in ({"railway": "station", "station": "bus"}, {"railway": "signal"}, {"railway": "platform"}):
            with self.subTest(tags=tags):
                self.assertIsNone(station_properties("n4", tags))

    def test_platform_tags(self):
        self.assertTrue(is_platform({"railway": "platform"}))
        self.assertTrue(is_platform({"public_transport": "platform", "train": "yes"}))
        self.assertFalse(is_platform({"public_transport": "platform", "bus": "yes"}))
        self.assertFalse(is_platform({"railway": "platform", "disused": "yes"}))
        self.assertEqual(platform_properties(9, {"railway": "platform", "ref": "2;3", "name": "Platforms 2 & 3",
                                                 "covered": "yes"}),
                         {"id": 9, "pf": 1, "ref": "2;3", "cov": 1})
        self.assertEqual(platform_properties(9, {"railway": "platform", "name": "Bay"})["name"], "Bay")

    def test_platform_count(self):
        # An island platform's two faces count twice; a number mapped twice, once.
        self.assertEqual(platform_count([{"ref": "1"}, {"ref": "2;3"}, {"ref": "3"}, {}]), 4)
        self.assertEqual(platform_count([]), 0)

    def test_stations_need_a_track_nearby(self):
        stations, _ = match_stations([
            ("n1", {"railway": "station", "name": "Beside"}, [0.0, 51.5005]),   # ~55 m off
            ("n2", {"railway": "station", "name": "Far off"}, [0.0, 51.51]),    # ~1.1 km off
        ], [], [self.LINE])
        self.assertEqual([p["name"] for p, _, _ in stations], ["Beside"])
        self.assertEqual(stations[0][0]["kind"], "rail")

    def test_kind_from_tags_or_the_track(self):
        metro = ({"id": 2, "kind": "subway"}, [[-0.01, 51.5002], [0.01, 51.5002]])
        stations, _ = match_stations([
            ("n1", {"railway": "station", "name": "A", "station": "subway"}, [0.0, 51.5]),
            ("n2", {"railway": "station", "name": "B", "train": "yes"}, [0.0, 51.5003]),
            ("n3", {"railway": "station", "name": "C"}, [0.0, 51.5003]),
        ], [], [self.LINE, metro])
        self.assertEqual({p["name"]: p["kind"] for p, _, _ in stations}, {"A": "subway", "B": "rail", "C": "subway"})
        heritage = ({"id": 3, "kind": "rail", "usage": "tourism"}, self.LINE[1])
        [(props, _, _)] = match_stations([("n1", {"railway": "station"}, [0.0, 51.5])], [], [heritage])[0]
        self.assertEqual(props["her"], 1)

    def test_metro_stations_are_apart_from_national_rail_ones(self):
        metro = ({"id": 2, "kind": "subway"}, self.LINE[1])
        light = ({"id": 3, "kind": "light_rail"}, self.LINE[1])
        def place(track, **tags):
            tags = {"railway": "station", **{k.replace("__", ":"): v for k, v in tags.items()}}
            [(props, _, _)], [(platform, _)] = match_stations(
                [("n1", tags, [0.0, 51.5])], [(10, {"railway": "platform"}, [[0.0, 51.5], [0.001, 51.5]])], [track])
            self.assertEqual(platform["place"], props["place"])  # hidden together
            return props["place"]

        self.assertEqual(place(metro, name="Oval", ref__crs="ZOV", network="London Underground"), "metro")
        self.assertEqual(place(metro, name="No code"), "metro")
        self.assertEqual(place(light, name="Seaburn", ref__crs="SEB", network="Tyne and Wear Metro"), "metro")
        self.assertEqual(place(metro, name="Wimbledon", ref__crs="WIM", network="National Rail;London Underground"), "station")
        self.assertEqual(place(metro, name="Farringdon", ref__crs="ZFD", network="National Rail;London Underground"), "metro")
        self.assertEqual(place(self.LINE, name="Crewe", ref__crs="CRE"), "station")

    def test_metro_stations_leave_out_main_lines_beside_them(self):
        metro = ({"id": 2, "kind": "subway", "owner": "london_underground"}, self.LINE[1])
        main = ({"id": 3, "kind": "rail", "owner": "network_rail"}, [[-0.01, 51.50006], [0.01, 51.50006]])  # ~7 m off
        station = [("n1", {"railway": "station", "station": "subway", "name": "Westbourne Park"}, [0.0, 51.50005])]
        # Between the two, nearer the main line; and another platform beside only the main line.
        platforms = [(10, {"railway": "platform"}, [[-0.001, 51.50004], [0.001, 51.50004]]),
                     (11, {"railway": "platform"}, [[-0.001, 51.50009], [0.001, 51.50009]])]
        for mapped in ([], platforms[:1], platforms):
            with self.subTest(platforms=len(mapped)):
                stations, out = match_stations(station, mapped, [metro, main])
                self.assertEqual(stations[0][2], [{"kind": "subway", "owner": "london_underground"}])
                if mapped:
                    self.assertEqual(out[0][0]["owner"], "london_underground")
        # Metro trains on main-line tracks: those are its own.
        [(props, _, variants)] = match_stations(station, platforms, [main])[0]
        self.assertEqual((props["place"], variants), ("metro", [{"kind": "rail", "owner": "network_rail"}]))

    def test_train_platforms_go_with_a_shared_metro_station(self):
        def station_of_platform(**tags):
            _, [(props, _)] = match_stations([
                ("n1", {"railway": "station", "name": "Moorgate", "station": "subway", **tags}, [0.0, 51.5]),
                ("n2", {"railway": "station", "name": "Liverpool Street", "train": "yes"}, [0.004, 51.5]),
            ], [(10, {"railway": "platform", "train": "yes"}, [[0.0, 51.50002], [0.002, 51.50002]])], [self.LINE])
            return props["stn"]

        self.assertEqual(station_of_platform(network="National Rail;London Underground", **{"ref:crs": "MOG"}), "Moorgate")
        self.assertEqual(station_of_platform(network="London Underground"), "Liverpool Street")

    def test_a_deep_platform_with_only_a_level(self):
        for tags, layer in (({"level": "-9"}, -9), ({"level": "-1;-2"}, -2), ({"level": "0;-1"}, 0), ({"level": "1"}, 0),
                            ({"level": "-9", "layer": "-3"}, -3), ({"level": "low"}, 0), ({}, 0)):
            with self.subTest(tags=tags):
                self.assertEqual(platform_layer(tags), layer)
        deep = ({"id": 1, "kind": "rail", "owner": "tfl"}, self.LINE[1])
        above = ({"id": 2, "kind": "rail", "owner": "network_rail"}, self.LINE[1])
        [(_, _, variants)], [(props, _)] = match_stations(
            [("n1", {"railway": "station", "name": "S"}, [0.0, 51.5])],
            [(10, {"railway": "platform", "level": "-9"}, [[-0.001, 51.50002], [0.001, 51.50002]])],
            [above, deep], {1: -4})
        self.assertEqual((variants, props["owner"]), ([{"kind": "rail", "owner": "tfl"}], "tfl"))

    def test_a_station_mapped_twice_is_kept_once(self):
        stations, _ = match_stations([
            ("n1", {"railway": "station", "name": "Twice"}, [0.0, 51.5]),
            ("w2", {"railway": "station", "name": "Twice", "ref:crs": "TWC"}, [0.001, 51.5]),
        ], [], [self.LINE])
        self.assertEqual([p["id"] for p, _, _ in stations], ["w2"])  # the one with more tags

    def test_platforms_go_with_the_nearest_station_of_their_kind(self):
        metro = ({"id": 2, "kind": "subway"}, [[-0.01, 51.5002], [0.01, 51.5002]])
        square = lambda lon: [[lon, 51.5001], [lon + 0.0005, 51.5001], [lon + 0.0005, 51.50015], [lon, 51.50015], [lon, 51.5001]]
        stations, platforms = match_stations([
            ("n1", {"railway": "station", "name": "Main"}, [0.0, 51.5]),
            ("n2", {"railway": "station", "name": "Metro", "station": "subway"}, [0.003, 51.5]),
        ], [
            (10, {"railway": "platform", "ref": "1"}, square(0.0)),
            (11, {"railway": "platform", "ref": "2;3"}, square(0.0)),
            (12, {"railway": "platform", "ref": "A", "subway": "yes"}, square(0.0)),  # nearer Main
            (13, {"railway": "platform", "ref": "9"}, square(0.1)),                   # ~7 km away
        ], [self.LINE, metro])
        self.assertEqual({p["id"]: p["stn"] for p, _ in platforms}, {10: "Main", 11: "Main", 12: "Metro"})
        self.assertEqual({p["name"]: p.get("plats") for p, _, _ in stations}, {"Main": 3, "Metro": 1})
        self.assertEqual(platform_feature(*platforms[0])["geometry"]["type"], "Polygon")
        self.assertEqual(platform_feature({"id": 5}, [[0.0, 51.5], [0.001, 51.5]])["geometry"]["type"], "LineString")

    def test_stations_and_platforms_take_their_lines_values(self):
        fast = ({"id": 1, "kind": "rail", "mph": 100, "elec": "ac_overhead", "name": "Main"}, self.LINE[1])
        slow = ({"id": 2, "kind": "rail", "mph": 40}, [[-0.01, 51.5003], [0.01, 51.5003]])        # ~33 m
        same = ({"id": 3, "kind": "rail", "mph": 100, "elec": "ac_overhead"}, [[-0.01, 51.4999], [0.01, 51.4999]])
        siding = ({"id": 4, "kind": "rail", "service": "siding", "mph": 10}, [[-0.01, 51.5001], [0.01, 51.5001]])
        far = ({"id": 5, "kind": "rail", "mph": 125}, [[-0.01, 51.5015], [0.01, 51.5015]])        # ~170 m
        stations, platforms = match_stations(
            [("n1", {"railway": "station", "name": "S"}, [0.0, 51.50005])],
            [(10, {"railway": "platform", "ref": "1"}, [[-0.001, 51.50028], [0.001, 51.50028]]),   # beside slow
             (11, {"railway": "platform", "ref": "2"}, [[-0.001, 51.50002], [0.001, 51.50002]])],  # and fast
            [fast, slow, same, siding, far])
        [(props, _, variants)] = stations
        # One set of values for each different line through it; not the siding, nor a line well beyond.
        self.assertCountEqual(variants, [{"kind": "rail", "mph": 100, "elec": "ac_overhead"}, {"kind": "rail", "mph": 40}])
        self.assertNotIn("mph", props)
        platform = platforms[0][0]
        self.assertEqual(platform["mph"], 40)
        self.assertNotIn("elec", platform)
        # A station with only sidings near it takes theirs.
        [(_, _, variants)] = match_stations([("n1", {"railway": "station"}, [0.0, 51.5001])], [], [siding])[0]
        self.assertEqual(variants, [{"kind": "rail", "mph": 10}])

    def test_a_station_leaves_out_lines_that_only_pass_it(self):
        main = ({"id": 1, "kind": "rail", "owner": "network_rail"}, self.LINE[1])
        passing = ({"id": 2, "kind": "rail", "owner": "hs1"}, [[-0.01, 51.5002], [0.01, 51.5002]])     # ~20 m away
        tunnel = ({"id": 3, "kind": "rail", "owner": "hs1"}, [[-0.01, 51.50002], [0.01, 51.50002]])    # right under
        crossing = ({"id": 4, "kind": "rail", "owner": "tfl"}, [[0.0, 51.49], [0.0, 51.51]])           # over it
        tram = ({"id": 5, "kind": "light_rail", "owner": "metro"}, [[-0.01, 51.4995], [0.01, 51.4995]])
        railways = [main, passing, tunnel, crossing, tram]
        station = [("n1", {"railway": "station", "name": "S"}, [0.0, 51.5])]
        platform = [(10, {"railway": "platform", "ref": "1"}, [[-0.001, 51.50002], [0.001, 51.50002]]),
                    (11, {"railway": "platform", "tram": "yes"}, [[-0.001, 51.49952], [0.001, 51.49952]])]
        [(_, _, variants)], [(props, _), _] = match_stations(station, platform, railways, {3: -5, 4: 1})
        self.assertEqual(variants, [{"kind": "rail", "owner": "network_rail"}])
        self.assertEqual(props["owner"], "network_rail")
        # With no platforms mapped, any line near enough may be one of its own.
        [(_, _, variants)] = match_stations(station, [], [main, passing])[0]
        self.assertEqual(variants, [{"kind": "rail", "owner": "network_rail"}, {"kind": "rail", "owner": "hs1"}])

    def test_heritage_and_main_line_stations_take_only_their_own_lines(self):
        main = ({"id": 1, "kind": "rail", "owner": "network_rail", "mph": 90}, self.LINE[1])
        heritage = ({"id": 2, "kind": "rail", "owner": "other", "usage": "tourism"},
                    [[-0.01, 51.5003], [0.01, 51.5003]])  # ~33 m away
        stations, _ = match_stations([
            ("n1", {"railway": "station", "name": "Junction", "usage": "tourism"}, [0.0, 51.50025]),
            ("n2", {"railway": "station", "name": "Main"}, [0.0, 51.50005]),
        ], [], [main, heritage])
        variants = {p["name"]: v for p, _, v in stations}
        self.assertEqual(variants["Junction"], [{"kind": "rail", "owner": "other"}])
        self.assertEqual(variants["Main"], [{"kind": "rail", "mph": 90, "owner": "network_rail"}])

    def test_platform_count_on_the_station(self):
        refs = [(n, {"railway": "platform", "ref": str(n)}, [[0.0, 51.5001], [0.001, 51.5001]]) for n in range(6)]
        [(props, _, _)] = match_stations([("n1", {"railway": "station", "name": "Six"}, [0.0, 51.5])], refs, [self.LINE])[0]
        self.assertEqual(props["plats"], 6)
