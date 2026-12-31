"""Reading the railways, stations and platforms from the OpenStreetMap extract."""

import pickle

from .categories import RAILWAY_TAG_VALUES
from .lifecycle import READ_KEYS, line_tags, place_of
from .railway_tags import railway_properties
from .stations import is_platform, layer_of, middle

READ_FORMAT = 3  # what read_extract keeps; a change makes it read the extract again


def read_extract(pbf_path, log, cache=False):
    """What the map needs from the extract: {"railways": [(properties, [[lon, lat], ...]),
    ...] for every railway way, "stations": [(id, tags, [lon, lat]), ...], "platforms":
    [(way id, tags, [[lon, lat], ...]), ...], "layers": {way id: OSM layer} for the railway
    ways not on layer 0}.

    With cache, what's read (ids, tags and coordinates, before they're turned into
    properties) is kept beside the extract, and used again while it's the same file: reading
    it takes a minute or two, the rest a few seconds.
    """
    cache_path = pbf_path.with_name(pbf_path.name + ".railways.pickle")
    stat = pbf_path.stat()
    key = (stat.st_size, stat.st_mtime_ns, RAILWAY_TAG_VALUES, READ_FORMAT)
    read = None
    if cache and cache_path.exists():
        with cache_path.open("rb") as f:
            cached_key, cached = pickle.load(f)
        if cached_key == key:
            read = cached
            log(f"  {len(read['ways']):,} railway ways, {len(read['stations']):,} stations and "
                f"{len(read['platforms']):,} platforms, as read before ({cache_path.name})")
    if read is None:
        read = _read(pbf_path, log)
        if cache:
            with cache_path.open("wb") as f:
                pickle.dump((key, read), f, protocol=pickle.HIGHEST_PROTOCOL)
    return {
        "railways": [(railway_properties(osm_id, tags), coords) for osm_id, tags, coords in read["ways"]],
        "stations": read["stations"],
        "platforms": read["platforms"],
        "layers": {osm_id: layer_of(tags) for osm_id, tags, _ in read["ways"] if layer_of(tags)},
    }


def _read(pbf_path, log):
    """{"ways", "platforms": [(id, tags, [[lon, lat], ...]), ...] for every railway way and
    platform with two or more located nodes, "stations": [(id, tags, [lon, lat]), ...] for
    every station or other place, node or outline}. Ways first, noting the nodes they use, then
    those nodes, so only theirs are held in memory; then the station nodes."""
    import osmium  # only needed for building, so imported here

    ways, platforms, areas = [], [], []
    tracker = osmium.IdTracker()
    way_filter = osmium.filter.KeyFilter("public_transport", *READ_KEYS)
    for way in osmium.FileProcessor(str(pbf_path), osmium.osm.WAY).with_filter(way_filter):
        tags = {tag.k: tag.v for tag in way.tags}
        if line_tags(tags) is not None:
            found = ways
        elif is_platform(tags):
            found = platforms
        elif place_of(tags) is not None:
            found = areas
        else:
            continue
        found.append((way.id, tags, [n.ref for n in way.nodes]))
        tracker.add_references(way)
    log(f"  {len(ways):,} railway ways and {len(platforms):,} platforms; reading their nodes")

    locations = {}
    for node in osmium.FileProcessor(str(pbf_path), osmium.osm.NODE).with_filter(tracker.id_filter()):
        if node.location.valid():
            locations[node.id] = (node.location.lon, node.location.lat)

    def located(found):
        out = []
        for osm_id, tags, refs in found:
            coords = [locations[r] for r in refs if r in locations]
            if len(coords) >= 2:
                out.append((osm_id, tags, coords))
        return out

    stations = [(f"w{osm_id}", tags, middle(coords)) for osm_id, tags, coords in located(areas)]
    station_filter = osmium.filter.KeyFilter(*READ_KEYS)
    for node in osmium.FileProcessor(str(pbf_path), osmium.osm.NODE).with_filter(station_filter):
        tags = {tag.k: tag.v for tag in node.tags}
        if node.location.valid() and place_of(tags) is not None:
            stations.append((f"n{node.id}", tags, [node.location.lon, node.location.lat]))
    log(f"  {len(stations):,} stations and other places")
    return {"ways": located(ways), "platforms": located(platforms), "stations": stations}


def osm_timestamp(pbf_path):
    import osmium

    header = osmium.FileProcessor(str(pbf_path), osmium.osm.NOTHING).header
    return header.get("osmosis_replication_timestamp") or None
