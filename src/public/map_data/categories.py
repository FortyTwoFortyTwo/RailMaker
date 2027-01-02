"""The properties a railway way gets straight from its OSM tags, and how a route section gets
them from its tracks:

  the categories (electrification, operator, kind of railway and so on), from
  railway_categories.json: what values each can have and which tags give a way each one;
  the copied tags (name, ELR and so on), from railway_tags.json: kept as tagged.

(Track counts, line speeds and opening years need parsing, so they're worked out in
build_railways. The rules see a line's tags as lifecycle.line_tags gives them: a closed or
planned line's as if it were open, with its status in railmaker:status.)
"""

import json
import re
from collections import Counter
from functools import lru_cache
from pathlib import Path

NOT_RECORDED = "#a0a0a0"
CATEGORIES_PATH = Path(__file__).with_name("railway_categories.json")
TAGS_PATH = Path(__file__).with_name("railway_tags.json")


def load_categories(path=CATEGORIES_PATH):
    """Every category property a line can have, from railway_categories.json, in the map's
    picker order: the one list of their values for the build, the map (which gets them in
    index.json) and the tests. Its when rules are checked here, so a mistake stops the build
    at once.

    Fields of a category:
      label, title  its name in the picker, and its legend's title
      values        in legend order: {value, label, colour, and optionally typical (the
                    usual voltage, shown in the legend), mixed: true (the value a route
                    section gets where its tracks differ, for a cut or merge category),
                    and when (the OSM tags that give a way this value, see classify; kept
                    out of index.json)}
      stops, unit   instead of values, for a number blended between colours (mph):
                    [[number, colour], ...], lowest first
      steps         instead of values, for a number in bands (route_tracks): [{from, label,
                    colour}, ...], lowest first
      missing       [label, colour] for a line without one (default "Not recorded")
      missing_after the value it comes after in the legend (default last)
      filter        on a value or step: "only" or "hide", how the map's legend filters its
                    lines until the user changes that category's rows (or after a hard
                    refresh); missing_filter does the same for the missing row
      sections      how a route section gets it from its tracks: cut (sections are cut where
                    it changes), most (what most of them have), first (the first value, in
                    legend order, any of them has), or merge (the value they all have, else
                    the mixed one if any of them has a value); absent if sections don't have it
      per_track     true for one that's about a single track, not its route: stations don't
                    have it, nor do route sections unless it has sections, and the map
                    doesn't filter those without it by it
      picker        false for one the map doesn't colour by, only names in hover
      hover         the hover row it's named in: infra or about; with hover_prefix (put before
                    its label) and hover_tag (a copied tag shown instead, where the way has it)
    place is the odd one out: the kinds of place (stations, signal boxes, ...) the legend can
    hide. Lines don't have it, so its values have no when; lifecycle.place_of gives them.
    """
    categories = json.loads(path.read_text(encoding="utf-8"))
    for prop, c in categories.items():
        c.setdefault("missing", ["Not recorded", NOT_RECORDED])
        for entry in [*c.get("values", ()), *c.get("steps", ()), {"filter": c.get("missing_filter")}]:
            if entry.get("filter") not in (None, "only", "hide"):
                raise ValueError(f'{path.name}: {prop} has filter {entry["filter"]!r}; use "only" or "hide"')
        if "missing_after" in c and c["missing_after"] not in [v["value"] for v in c.get("values", ())]:
            raise ValueError(f'{path.name}: {prop} has missing_after {c["missing_after"]!r}, which isn\'t one of its values')
    _compile_rules(categories, path)
    return categories


def _first_number(value):
    """The first number in an OSM value ("750;25000" -> 750.0), or None."""
    try:
        return float(value.split(";")[0])
    except ValueError:
        return None


@lru_cache(maxsize=4096)  # the same few values ("W6A, W7", "contact_line") come up again and again
def _list_items(value):
    """The items of an OSM list value ("W6A, W7*; W8"), lowercased, without footnote stars."""
    return frozenset(item.strip().rstrip("*").lower() for item in re.split(r"[,;]", value))


def _compile_test(test, path):
    """A when rule's test of one tag, as a function of the tag's value (None if the way hasn't
    it): true (set, and not "no"), false (not set, or "no"), "*" (set at all), a string
    (exactly that), a list (any of them), {"contains": [words]} (any word in it, any case),
    {"words": "up fast"} (all those as whole words in it, in any order and case; or a list, for
    any of them; and with "without": "loop goods", none of those),
    {"has": item or [items]} (that item, or all those items, in its comma- or semicolon-
    separated list, any case), {"below": number} (its first number less than that), or
    {"except": [values]} (set, and not "no" or any of them)."""
    if test is True:
        return lambda value: value not in (None, "", "no")
    if test is False:
        return lambda value: value in (None, "", "no")
    if test == "*":
        return lambda value: value is not None
    if isinstance(test, str):
        return lambda value: value == test
    if isinstance(test, list):
        return lambda value: value in test
    if isinstance(test, dict) and "words" in test and set(test) <= {"words", "without"}:
        phrases = test["words"] if isinstance(test["words"], list) else [test["words"]]
        wanted_sets, unwanted = [set(phrase.split()) for phrase in phrases], set(test.get("without", "").split())

        def has_words(value):
            found = set(re.findall(r"[a-z]+", (value or "").lower()))
            return any(words <= found for words in wanted_sets) and not unwanted & found
        return has_words
    if isinstance(test, dict) and len(test) == 1:
        (op, arg), = test.items()
        if op == "contains":
            words = tuple(word.lower() for word in arg)
            return lambda value: value is not None and any(word in value.lower() for word in words)
        if op == "has":
            wanted = {item.lower() for item in (arg if isinstance(arg, list) else [arg])}
            return lambda value: value is not None and wanted <= _list_items(value)
        if op == "except":
            return lambda value: value not in (None, "", "no", *arg)
        if op == "below":
            def below(value):
                number = None if value is None else _first_number(value)
                return number is not None and number < arg
            return below
    raise ValueError(f"unknown tag test in {path.name}: {test!r}")


def _compile_rules(categories, path):
    """prop -> [(value, [[(tag, test function), ...] for each when rule]), ...]."""
    return {
        prop: [(v["value"], [[(tag, _compile_test(test, path)) for tag, test in rule.items()] for rule in v["when"]])
               for v in c["values"] if "when" in v]
        for prop, c in categories.items() if "values" in c
    }


def load_tags(path=TAGS_PATH):
    """The OSM tags copied onto ways as they are, from railway_tags.json: property -> {tag,
    and sections: most (route sections get the value most of their tracks have), or none}."""
    return json.loads(path.read_text(encoding="utf-8"))


def category_values(prop):
    """The keys a category property can have, in legend order."""
    return tuple(v["value"] for v in CATEGORIES[prop]["values"])


CATEGORIES = load_categories()
TAGS = load_tags()
_RULES = _compile_rules(CATEGORIES, CATEGORIES_PATH)
# The categories classify gives a way from its tags (not the numbers).
CLASSIFIED = tuple(_RULES)
# The properties the map's legend filters lines by (those it colours by), which stations and
# platforms take from their tracks, so they're hidden with them: all but the per_track ones
# (bridges and tunnels, track names), which a station doesn't share with its line.
FILTERED_PROPS = tuple(prop for prop, c in CATEGORIES.items() if c.get("picker") is not False and not c.get("per_track"))
# The kinds of railway line there are in OSM (railway=*): those the kind category's rules name.
RAILWAY_TAG_VALUES = tuple(test for v in CATEGORIES["kind"]["values"] for rule in v["when"]
                           for tag, test in rule.items() if tag == "railway")


def _mixed_value(prop):
    """The value a route section gets for a category where its tracks differ."""
    return next(v["value"] for v in CATEGORIES[prop]["values"] if v.get("mixed"))


# How route sections get each property from their tracks: (prop, most, first or merge, and
# the legend order for first or the mixed value for merge).
_SECTION_RULES = tuple((prop, spec["sections"], category_values(prop) if spec["sections"] == "first"
                        else _mixed_value(prop) if spec["sections"] == "merge" else None)
                       for prop, spec in {**TAGS, **CATEGORIES}.items()
                       if spec.get("sections") in ("most", "first", "merge"))
# The categories a route is cut into sections on, and the value a section gets where its
# tracks differ.
CUT_CATEGORIES = tuple(prop for prop, c in CATEGORIES.items() if c.get("sections") == "cut")
_MIXED = tuple(_mixed_value(prop) for prop in CUT_CATEGORIES)
# Everything a route section has from its tracks, which is also what the overview keeps.
SECTION_PROPS = CUT_CATEGORIES + tuple(prop for prop, _, _ in _SECTION_RULES)


def map_categories():
    """The categories as index.json gives them to the map: without the when rules, which only
    the build uses."""
    def for_map(c):
        if "values" not in c:
            return c
        return {**c, "values": [{k: v for k, v in val.items() if k != "when"} for val in c["values"]]}

    return {prop: for_map(c) for prop, c in CATEGORIES.items()}


def copied_tags(tags):
    """The copied tags a way has, as properties."""
    return {prop: tags[spec["tag"]] for prop, spec in TAGS.items() if tags.get(spec["tag"])}


def classify(prop, tags):
    """A category's value for a way, from its OSM tags (a dict): the first of its values with
    a when rule whose tests all pass. Or None."""
    for value, rules in _RULES[prop]:
        for rule in rules:
            if all(test(tags.get(tag)) for tag, test in rule):
                return value
    return None


def mode(values):
    """The most common of values, or None if there are none."""
    return Counter(values).most_common(1)[0][0] if values else None


def section_values(members, tracks=None):
    """A route section's copied tags and categories, from its tracks' (the property dicts
    members), as each one's sections says: most (the value most of its tracks have), first
    (the first, in legend order, any of them has) or merge (the value they all have, else the
    mixed one). On a single-track section (tracks: its track count) the members follow one
    another, so merge gives what most of those with a value have. cut categories are left out:
    the section is cut where they change, so they're part of its key (see cut_values)."""
    out = {}
    for prop, how, arg in _SECTION_RULES:
        found = [m[prop] for m in members if m.get(prop)]
        if found:
            if how == "first":
                out[prop] = next(v for v in arg if v in found)
            elif how == "merge" and tracks != 1 and (len(found) < len(members) or len(set(found)) > 1):
                out[prop] = arg
            else:
                out[prop] = mode(found)
    return out


def cut_values(members):
    """The cut categories' values for the tracks at one point of a route: the value they all
    have, its mixed value where they differ, or None where none has one."""
    out = []
    for prop, mixed in zip(CUT_CATEGORIES, _MIXED):
        found = {m.get(prop) for m in members} - {None}
        out.append(None if not found else found.pop() if len(found) == 1 else mixed)
    return tuple(out)
