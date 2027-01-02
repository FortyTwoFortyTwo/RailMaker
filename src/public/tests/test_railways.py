"""Railway lines: their tags, categories, status and track names."""

import json
import pickle
import tempfile
from pathlib import Path

from django.test import SimpleTestCase

from public.map_data.categories import (
    _RULES, CATEGORIES, CUT_CATEGORIES, FILTERED_PROPS, RAILWAY_TAG_VALUES, SECTION_PROPS, TAGS,
    category_values, classify, copied_tags, cut_values, load_categories, map_categories, section_values,
)
from public.map_data.extract import READ_FORMAT, read_extract
from public.map_data.lifecycle import line_tags, place_of
from public.map_data.parallel import parallel_map
from public.map_data.railway_tags import (
    parse_route_tracks, parse_speed_mph, parse_tracks, parse_year, railway_properties,
)
from public.map_data.stations import match_stations
from public.map_data.track_groups import group_tracks
from public.management.commands.build_railways import blocks_touched, simplify, write_railways


class RailwayTagTests(SimpleTestCase):
    """How OSM railway tags become the map's track count, line speed and electrification."""

    def test_speed_in_mph(self):
        self.assertEqual(parse_speed_mph("75 mph"), 75)
        self.assertEqual(parse_speed_mph("125mph"), 125)
        self.assertEqual(parse_speed_mph("160"), 99)        # plain numbers are km/h in OSM
        self.assertEqual(parse_speed_mph("200 km/h"), 124)
        self.assertEqual(parse_speed_mph("40 mph;60 mph"), 60)
        for value in (None, "", "signals", "none", "0"):
            with self.subTest(value=value):
                self.assertIsNone(parse_speed_mph(value))

    def test_tracks(self):
        self.assertEqual(parse_tracks("2"), 2)
        self.assertEqual(parse_tracks(None), 1)
        self.assertEqual(parse_tracks("two"), 1)
        self.assertEqual(parse_tracks("0"), 1)

    def test_route_tracks(self):
        self.assertEqual(parse_route_tracks("4", None), 4)
        self.assertEqual(parse_route_tracks("2", "1"), 2)      # one track of a double-track line
        self.assertEqual(parse_route_tracks(None, "2"), 2)     # one way for both tracks
        self.assertEqual(parse_route_tracks("1", None), 1)     # single-track line
        self.assertIsNone(parse_route_tracks(None, "1"))       # tracks=1 alone doesn't say
        self.assertIsNone(parse_route_tracks(None, None))
        self.assertIsNone(parse_route_tracks("lots", None))

    def test_electrification(self):
        def elec(electrified, voltage=None, frequency=None):
            tags = {"electrified": electrified, "voltage": voltage, "frequency": frequency}
            return classify("elec", {k: v for k, v in tags.items() if v is not None})

        self.assertEqual(elec("contact_line", "25000", "50"), "ac_overhead")
        self.assertEqual(elec("contact_line", "25000"), "ac_overhead")
        self.assertEqual(elec("contact_line"), "ac_overhead")  # the GB norm when untagged
        self.assertEqual(elec("contact_line", "750"), "dc_overhead")
        self.assertEqual(elec("contact_line", "1500", "0"), "dc_overhead")
        self.assertEqual(elec("rail", "750", "0"), "dc_third_rail")
        self.assertEqual(elec("4th_rail", "630", "0"), "dc_fourth_rail")
        self.assertEqual(elec("contact_line;rail", "25000;750", "50;0"), "dual")
        self.assertEqual(elec("yes"), "other")
        self.assertEqual(elec("no"), "none")
        self.assertEqual(elec("contact_line;4th_rail", "630"), "dual")
        self.assertEqual(elec("contact_line", "25000;750"), "ac_overhead")  # the first number
        self.assertIsNone(elec(None))

    def test_owner(self):
        self.assertEqual(classify("owner", {"operator": "Network Rail"}), "network_rail")
        self.assertEqual(classify("owner", {"operator": "HS1 Ltd"}), "hs1")
        self.assertEqual(classify("owner", {"operator": "GetLink"}), "channel_tunnel")
        self.assertEqual(classify("owner", {"operator": "London Underground"}), "london_underground")
        self.assertEqual(classify("owner", {"operator": "Keolis Amey Docklands"}), "tfl")
        self.assertEqual(classify("owner", {"operator": "KeolisAmey Metrolink"}), "metro")
        self.assertEqual(classify("owner", {"operator": "Ffestiniog Railway"}), "other")
        self.assertIsNone(classify("owner", {}))

    def test_protection(self):
        self.assertEqual(classify("protection", {"railway:etcs": "2", "railway:aws": "yes"}), "etcs")
        self.assertEqual(classify("protection", {"railway:atp": "yes", "railway:aws": "yes"}), "atp")
        self.assertEqual(classify("protection", {"railway:aws": "yes", "railway:tpws": "yes"}), "aws_tpws")
        self.assertEqual(classify("protection", {"railway:aws": "yes", "railway:tpws": "no"}), "aws")
        self.assertEqual(classify("protection", {"railway:aws": "no", "railway:tpws": "no"}), "none")
        self.assertEqual(classify("protection", {"railway:etcs": "no"}), "none")
        self.assertIsNone(classify("protection", {}))

    def test_loading_gauge(self):
        self.assertEqual(classify("lgauge", {"loading_gauge": "W6A, W7, W8, W9, W10, W12"}), "W12")
        self.assertEqual(classify("lgauge", {"loading_gauge": "W6A*, W7"}), "W7")
        self.assertEqual(classify("lgauge", {"loading_gauge": "W6A, W7, W8, W9, W9Plus"}), "W9Plus")
        self.assertEqual(classify("lgauge", {"loading_gauge": "W10"}), "W10")
        self.assertIsNone(classify("lgauge", {"loading_gauge": "UIC GC"}))
        self.assertIsNone(classify("lgauge", {}))

    def test_structure(self):
        self.assertEqual(classify("struct", {"bridge": "yes"}), "bridge")
        self.assertEqual(classify("struct", {"bridge": "viaduct"}), "viaduct")
        self.assertEqual(classify("struct", {"bridge": "movable"}), "movable")
        self.assertEqual(classify("struct", {"tunnel": "yes"}), "tunnel")
        self.assertEqual(classify("struct", {"tunnel": "building_passage"}), "covered")
        self.assertEqual(classify("struct", {"covered": "yes"}), "covered")
        self.assertIsNone(classify("struct", {"bridge": "no", "tunnel": "no"}))
        self.assertEqual(classify("struct", {"tunnel": "yes", "covered": "yes"}), "tunnel")
        self.assertEqual(classify("struct", {"bridge": "yes", "tunnel": "yes"}), "bridge")
        # Whichever order they're listed in, what carries or covers the track comes before its earthworks.
        self.assertEqual(classify("struct", {"bridge": "viaduct", "embankment": "yes"}), "viaduct")
        self.assertEqual(classify("struct", {"tunnel": "yes", "cutting": "yes"}), "tunnel")
        self.assertEqual(classify("struct", {"covered": "yes", "cutting": "yes"}), "covered")
        self.assertEqual(classify("struct", {"embankment": "yes", "cutting": "yes"}), "embankment")
        self.assertEqual(classify("struct", {"bridge": "no", "cutting": "yes"}), "cutting")

    def test_section_values_from_tracks(self):
        tracks = [
            {"owner": "network_rail", "protection": "aws_tpws", "dir": "one_way", "struct": "bridge", "elec": "dc_third_rail"},
            {"owner": "network_rail", "dir": "both_signalled", "elec": "ac_overhead"},
            {"owner": "other", "protection": "tpws"},
        ]
        # most: what most tracks have; first: the first in legend order; struct: not given.
        self.assertEqual(section_values(tracks), {"owner": "network_rail", "protection": "aws_tpws", "dir": "both_signalled"})
        self.assertEqual(cut_values(tracks), ("mixed",))
        self.assertEqual(cut_values(tracks[:1]), ("dc_third_rail",))
        self.assertEqual(cut_values([{}]), (None,))

    def test_categories_are_complete(self):
        """Every colour valid, numbers rising, and what the map and grouping rely on present."""
        colour = r"^#[0-9a-f]{6}$"
        for prop, c in CATEGORIES.items():
            with self.subTest(prop):
                self.assertRegex(c["missing"][1], colour)
                if "stops" in c or "steps" in c:
                    pairs = c.get("stops") or [(st["from"], st["colour"]) for st in c["steps"]]
                    self.assertEqual([n for n, _ in pairs], sorted(n for n, _ in pairs))
                    for _, col in pairs:
                        self.assertRegex(col, colour)
                    continue
                for v in c["values"]:
                    if c.get("picker") is not False:  # the others only name things in hover
                        self.assertRegex(v["colour"], colour)
                if prop in CUT_CATEGORIES:
                    self.assertEqual(sum(bool(v.get("mixed")) for v in c["values"]), 1)
        for c in map_categories().values():
            for v in c.get("values", ()):
                self.assertNotIn("when", v)

    def test_default_filters(self):
        """The operator legend starts with leisure lines, other operators and unrecorded lines hidden."""
        owner = map_categories()["owner"]
        self.assertEqual([v["value"] for v in owner["values"] if v.get("filter") == "hide"], ["leisure", "other"])
        self.assertEqual(owner["missing_filter"], "hide")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "railway_categories.json"
            path.write_text(json.dumps({"x": {"values": [{"value": "a", "filter": "hidden"}]}}), encoding="utf-8")
            with self.assertRaises(ValueError):
                load_categories(path)

    def test_kinds_usage_and_service(self):
        self.assertIn("rail", RAILWAY_TAG_VALUES)
        self.assertEqual(set(RAILWAY_TAG_VALUES), set(category_values("kind")))
        self.assertEqual(classify("kind", {"railway": "subway"}), "subway")
        self.assertEqual(classify("usage", {"usage": "tourism"}), "tourism")
        self.assertEqual(classify("usage", {"usage": "something_new"}), "other")
        self.assertEqual(classify("service", {"service": "siding"}), "siding")
        self.assertEqual(classify("service", {"service": "irrigation"}), "other")  # still not a running line
        self.assertIsNone(classify("service", {}))

    def test_copied_tags(self):
        self.assertEqual(copied_tags({"name": "Hastings Line", "ref": "TTH", "voltage": "750", "foo": "bar"}),
                         {"name": "Hastings Line", "elr": "TTH", "volts": "750"})
        self.assertNotIn("track", SECTION_PROPS)  # one track's, not the route's
        self.assertIn("name", SECTION_PROPS)
        self.assertTrue(set(TAGS).isdisjoint(CATEGORIES))

    def test_ways_read_before_are_used_again(self):
        with tempfile.TemporaryDirectory() as tmp:
            pbf = Path(tmp) / "extract.osm.pbf"
            pbf.write_bytes(b"not really an extract")
            stat = pbf.stat()
            ways = [(5, {"railway": "rail", "name": "Test Line"}, [[0.0, 51.0], [0.01, 51.0]])]
            stations = [("n1", {"railway": "station", "name": "Test"}, [0.005, 51.0])]
            cache = pbf.with_name(pbf.name + ".railways.pickle")
            read = {"ways": ways, "stations": stations, "platforms": []}
            cache.write_bytes(pickle.dumps(((stat.st_size, stat.st_mtime_ns, RAILWAY_TAG_VALUES, READ_FORMAT), read)))
            found = read_extract(pbf, lambda message: None, cache=True)
        [(props, coords)] = found["railways"]
        self.assertEqual((props["id"], props["name"], props["kind"]), (5, "Test Line", "rail"))
        self.assertEqual(coords, ways[0][2])
        self.assertEqual(found["stations"], stations)

    def test_parallel_map_keeps_order(self):
        self.assertEqual(parallel_map(abs, [-3, 1, -2], min_items=10), [3, 1, 2])  # in this process
        self.assertEqual(parallel_map(abs, range(-50, 0), min_items=10, chunksize=4), list(range(50, 0, -1)))

    def test_unknown_tag_test_is_refused_on_load(self):
        bad = {"x": {"label": "X", "title": "X", "values": [
            {"value": "a", "label": "A", "colour": "#000000", "when": [{"tag": {"near": 1}}]}]}}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "categories.json"
            path.write_text(json.dumps(bad), encoding="utf-8")
            with self.assertRaises(ValueError):
                load_categories(path)

    def test_direction(self):
        self.assertEqual(classify("dir", {"railway:preferred_direction": "forward"}), "one_way")
        self.assertEqual(classify("dir", {"railway:preferred_direction": "both"}), "both_regular")
        self.assertEqual(classify("dir", {"railway:preferred_direction": "forward", "railway:bidirectional": "signals"}),
                         "both_signalled")
        self.assertEqual(classify("dir", {"railway:bidirectional": "regular"}), "both_regular")
        self.assertIsNone(classify("dir", {}))

    def test_properties(self):
        props = railway_properties(42, {
            "railway": "rail", "name": "West Coast Main Line", "usage": "main", "maxspeed": "125 mph",
            "electrified": "contact_line", "voltage": "25000", "frequency": "50",
            "ref": "LEC1", "railway:track_ref": "Up Fast", "passenger_lines": "4",
        })
        self.assertEqual(props, {
            "id": 42, "kind": "rail", "tracks": 1, "route_tracks": 4, "elec": "ac_overhead", "mph": 125,
            "name": "West Coast Main Line", "usage": "main", "volts": "25000", "elr": "LEC1", "track": "Up Fast",
            "line": "up_fast", "status": "open",
        })
        # A named track tagged with the route's count is still one track, on a 4-track route.
        named = railway_properties(43, {"railway": "rail", "railway:track_ref": "Down Main", "tracks": "4"})
        self.assertEqual((named["tracks"], named["route_tracks"]), (1, 4))
        siding = railway_properties(7, {"railway": "rail", "service": "siding", "maxspeed:forward": "15 mph"})
        self.assertEqual(siding["service"], "siding")
        self.assertEqual(siding["mph"], 15)
        self.assertNotIn("elec", siding)

    def test_simplify_keeps_ends_and_corners(self):
        straight = [[-1.0, 52.0], [-0.99995, 52.0], [-0.9999, 52.0]]  # ~3 m apart, in a line
        self.assertEqual(simplify(straight, 1.0), [straight[0], straight[-1]])
        corner = [[-1.0, 52.0], [-0.999, 52.0], [-0.999, 52.001]]
        self.assertEqual(simplify(corner, 1.0), corner)

    def test_blocks_touched(self):
        self.assertEqual(blocks_touched([[-0.1, 51.5], [-0.05, 51.6]]), ["-1_206"])
        self.assertEqual(sorted(blocks_touched([[-0.1, 51.5], [0.1, 51.6]])), ["-1_206", "0_206"])


class OverviewIdsTests(SimpleTestCase):
    """The lookup that lets the map take a changed line out of the overview."""

    def test_each_part_of_the_overview_has_its_lines_id(self):
        def line(lat, lat_to=None):
            return [[-1.5, lat], [-1.4, lat_to or lat]]

        track = {"id": 10, "tracks": 1, "status": "open", "kind": "rail"}
        railways = [
            (track, line(52.1)),
            ({**track, "id": 11, "struct": "viaduct"}, line(52.2)),
            ({**track, "id": 12, "status": "abandoned"}, line(52.3)),
            ({**track, "id": 13, "status": "abandoned"}, line(52.4)),
            ({**track, "id": 14, "service": "siding"}, line(52.5)),
        ]
        section = {"sec": 1, "tracks": 1, "status": "open", "kind": "rail"}
        sections = [({**section, "ways": [10]}, line(52.1)), ({**section, "ways": [11]}, line(52.2))]
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder) / "railways"
            write_railways(railways, sections, [], [], out, "test")
            index = json.loads((out / "index.json").read_text(encoding="utf-8"))
            overview = json.loads((out / "overview.geojson").read_text(encoding="utf-8"))["features"]
            ids = json.loads((out / index["overview_ids"]).read_text(encoding="utf-8"))
        lats = {fid: coords[0][1] for f, fids in zip(overview, ids, strict=True)
                for fid, coords in zip(fids, f["geometry"]["coordinates"], strict=True)}
        # The sections, the closed lines and the viaduct; not the siding, nor the plain track.
        self.assertEqual(lats, {-1: 52.1, -2: 52.2, 11: 52.2, 12: 52.3, 13: 52.4})


class LifecycleTests(SimpleTestCase):
    """Lines and stations that are planned or closed, and the categories they get."""

    def props(self, **tags):
        return railway_properties(1, {k.replace("__", ":"): v for k, v in tags.items()})

    def test_status_and_kind(self):
        for tags, status, kind in (
            ({"railway": "tram"}, "open", "tram"),
            ({"railway": "construction", "construction": "rail"}, "construction", "rail"),
            ({"railway": "proposed", "proposed:railway": "light_rail"}, "proposed", "light_rail"),
            ({"railway": "disused", "disused:railway": "narrow_gauge"}, "disused", "narrow_gauge"),
            ({"railway": "rail", "disused": "yes"}, "disused", "rail"),
            ({"railway": "abandoned"}, "abandoned", None),
            ({"highway": "cycleway", "abandoned:railway": "rail"}, "abandoned", "rail"),
            ({"railway": "dismantled"}, "razed", None),
        ):
            with self.subTest(tags=tags):
                props = railway_properties(1, tags)
                self.assertEqual((props["status"], props.get("kind")), (status, kind))

    def test_what_is_not_a_line(self):
        for tags in ({"railway": "platform"}, {"railway": "disused", "disused:railway": "platform"},
                     {"railway": "construction", "construction": "station"}, {"abandoned:railway": "signal_box"},
                     {"railway": "abandoned", "area": "yes"}, {"highway": "path"},
                     {"railway": "signal_box", "disused:railway": "rail"}):
            with self.subTest(tags=tags):
                self.assertIsNone(line_tags(tags))

    def test_hs2_has_what_it_will_have(self):
        props = self.props(railway="construction", construction="rail", name="HS2", maxspeed="320",
                           construction__electrified="contact_line", construction__voltage="25000", highspeed="yes")
        self.assertEqual((props["owner"], props["elec"], props["mph"], props["highspeed"]), ("hs2", "ac_overhead", 199, "yes"))
        self.assertNotIn("elec_plan", props)

    def test_network_rail_lines_tagged_with_their_train_operator(self):
        """Such as the Island Line: Network Rail's by its owner tag, unless it isn't open."""
        tags = {"operator": "South Western Railway", "owner": "Network Rail"}
        self.assertEqual(self.props(railway="rail", **tags)["owner"], "network_rail")
        self.assertEqual(self.props(railway="rail", owner="Network Rail")["owner"], "network_rail")
        self.assertEqual(self.props(railway="rail", operator="South Western Railway")["owner"], "other")
        self.assertEqual(self.props(railway="disused", disused__railway="rail", **tags)["owner"], "not_open")

    def test_trams_and_lines_not_open_have_an_owner(self):
        """So the operator legend, which starts with unrecorded and other ones hidden, shows them."""
        self.assertEqual(self.props(railway="tram")["owner"], "metro")
        self.assertEqual(self.props(railway="miniature", operator="A Club")["owner"], "leisure")
        self.assertEqual(self.props(railway="abandoned", abandoned__railway="tram")["owner"], "not_open")

    def test_only_open_lines_are_shown_at_first(self):
        status = map_categories()["status"]["values"]
        self.assertEqual({v["value"]: v["filter"] for v in status if "filter" in v}, {"open": "only"})

    def test_years_tilt_and_planned_electrification(self):
        self.assertEqual([parse_year(v) for v in ("1848", "1863-01-10", "~1850", "C19", None)], [1848, 1863, 1850, None, None])
        props = self.props(railway="rail", start_date="1848", maxspeed="110 mph", maxspeed__tilting="125 mph",
                           electrified="no", proposed__electrified="contact_line")
        self.assertEqual((props["opened"], props["tilt"], props["elec"], props["elec_plan"]), (1848, 125, "none", "proposed"))
        self.assertNotIn("tilt", self.props(railway="rail", maxspeed="125 mph", maxspeed__tilting="125 mph"))

    def test_places(self):
        for tags, place in (
            ({"railway": "tram_stop"}, ("tram_stop", "open")),
            ({"railway": "engine_shed"}, ("depot", "open")),
            ({"abandoned:railway": "station"}, ("closed", "abandoned")),
            ({"historic:railway": "station"}, ("closed", "abandoned")),
            ({"railway": "proposed", "proposed": "station"}, None),
            ({"railway": "station", "historic:railway": "station"}, ("station", "open")),
            ({"railway": "signal"}, None),
        ):
            with self.subTest(tags=tags):
                self.assertEqual(place_of(tags), place)

    def test_lines_not_open_are_not_grouped(self):
        line = [[0.0, 52.0], [0.05, 52.0]]
        sections, _ = group_tracks([({"id": 1, "kind": "rail", "tracks": 1, "status": "abandoned"}, line)])
        self.assertEqual(sections, [])

    def test_stations_beside_other_kinds_of_line(self):
        rail = ({"id": 1, "kind": "rail"}, [[-0.01, 51.5], [0.01, 51.5]])
        tram = ({"id": 2, "kind": "tram"}, [[-0.01, 51.5003], [0.01, 51.5003]])
        lifted = ({"id": 3, "kind": "rail", "status": "abandoned"}, [[-0.01, 51.6], [0.01, 51.6]])
        found, _ = match_stations([
            ("n1", {"railway": "station", "name": "Main"}, [0.0, 51.5002]),       # nearer the tram
            ("n2", {"railway": "tram_stop", "name": "Main"}, [0.0, 51.5001]),     # nearer the railway
            ("n3", {"disused:railway": "station", "name": "Main"}, [0.0, 51.5]),  # still open
            ("n4", {"disused:railway": "station", "name": "Gone"}, [0.0, 51.7]),  # needs no line
            ("n5", {"railway": "station", "name": "Lifted"}, [0.0, 51.6]),        # no open line
        ], [], [rail, tram, lifted])
        self.assertEqual({p["id"]: (p["place"], p.get("kind"), v) for p, _, v in found}, {
            "n1": ("station", "rail", [{"kind": "rail"}]),
            "n2": ("tram_stop", "tram", [{"kind": "tram"}]),
            "n4": ("closed", None, [{"status": "disused", "owner": "not_open"}]),
        })


class TrackNameTests(SimpleTestCase):
    """Which line of its route a track is (Up Fast, Down Slow, ...), from its OSM name."""

    def line(self, name, **tags):
        return classify("line", {"railway:track_ref": name, **tags})

    def test_local_parts_of_the_name_are_left_out(self):
        for name, value in {
            "Up Trent Valley Fast": "up_fast", "Down Ditton Slow": "down_slow", "Up Relief Line": "up_slow",
            "Down Main": "down_main", "Up Main Slow": "up_slow", "Down Goods": "down_goods", "Up Goods Loop": "loop",
            "Up & Down Highland": "both", "Matlock Single": "both", "Up Chat Moss": "up_main", "Down Fife": "down_main",
            "UF": "up_fast", "DR": "down_slow", "UM": "up_main", "D&UM": "both",
        }.items():
            with self.subTest(name):
                self.assertEqual(self.line(name), value)

    def test_names_that_do_not_say(self):
        for name in ("3", "Platform 1", "Upminster", "Westbound"):
            with self.subTest(name):
                self.assertIsNone(self.line(name))
        self.assertIsNone(classify("line", {}))
        self.assertIsNone(self.line("Up Siding", service="siding"))  # only running lines have one

    def test_the_order_of_the_rows_does_not_matter(self):
        """No name passes two rows' rules, so the legend can be put in any order."""
        for name in ("Up Slow", "Down Trent Valley Fast", "Up Main Slow", "Down Relief Line", "Up Goods Loop", "Up Main",
                     "Up & Down Goods", "Down Single", "Up Chat Moss", "Down Freight", "DM", "UF", "D&UM"):
            with self.subTest(name):
                tags = {"railway:track_ref": name}
                passing = [value for value, rules in _RULES["line"]
                           if any(all(test(tags.get(tag)) for tag, test in rule) for rule in rules)]
                self.assertEqual(len(passing), 1, passing)

    def test_routes_say_when_their_tracks_are_named(self):
        up, down, both, unnamed = {"line": "up_main"}, {"line": "down_main"}, {"line": "both"}, {}
        self.assertEqual(section_values([up, down], 2), {"line": "several"})
        self.assertEqual(section_values([up, unnamed], 2), {"line": "several"})  # not all Up Main
        self.assertEqual(section_values([both, both], 2), {"line": "both"})
        self.assertEqual(section_values([both, unnamed], 1), {"line": "both"})   # one after the other
        self.assertEqual(section_values([unnamed, unnamed], 2), {})

    def test_stations_do_not_have_it(self):
        self.assertIn("line", SECTION_PROPS)
        self.assertNotIn("line", FILTERED_PROPS)
        self.assertNotIn("struct", FILTERED_PROPS)
        self.assertIn("elec", FILTERED_PROPS)
