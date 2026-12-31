"""The water too wide to ignore when measuring how far a place is from a station: the sea, and
harbours and estuaries, but not a river like the Thames in central London.

It's what the areas leave out, as they stop at the coast and at tidal water, so it's read back
from the zones' tiles (see tiles.py). Water narrower than NARROW_M is then filled in.
"""

import json
import math
import os
from concurrent.futures import ProcessPoolExecutor

import numpy as np

from public.map_data.tiles import EXTENT

ZOOM = 10         # the zones' most detailed tiles
FINE = 512        # cells across a tile while working: about 45 m each
CELLS = 256       # and as written
NARROW_M = 400.0  # water narrower than this is ignored
EQUATOR_M = 40_075_017


def tile_edges(data):
    """Every edge in a tile of one layer, as tiles.encode writes them: an array of
    [x1, y1, x2, y2], in the tile's units."""
    edges = []

    def varint(at):
        value = shift = 0
        while True:
            byte = data[at]
            at += 1
            value |= (byte & 127) << shift
            if byte < 128:
                return value, at
            shift += 7

    def fields(at, end):
        """(number, start, end) of each length-delimited field, passing over the others."""
        while at < end:
            key, at = varint(at)
            size, at = varint(at)
            if key & 7 == 2:
                yield key >> 3, at, at + size
                at += size

    def draw(at, end):
        x = y = 0
        ring = []
        while at < end:
            command, at = varint(at)
            if command & 7 == 7:  # close
                edges.extend((*a, *b) for a, b in zip(ring, ring[1:] + ring[:1]))
                continue
            if command & 7 == 1:
                ring = []
            for _ in range(command >> 3):
                dx, at = varint(at)
                dy, at = varint(at)
                x += (dx >> 1) ^ -(dx & 1)
                y += (dy >> 1) ^ -(dy & 1)
                ring.append((x, y))

    def inside(outer, wanted):
        """The (start, end) of each field of one number, inside others."""
        return ((start, end) for at in outer for number, start, end in fields(*at) if number == wanted)

    layers = inside([(0, len(data))], 3)
    features = inside(layers, 2)
    for start, end in inside(features, 4):  # their drawing commands
        draw(start, end)
    return np.array(edges, float).reshape(-1, 4)


def land_in(edges, cells):
    """Which cells of a tile have their middle on land, from its areas' edges. Going along a row,
    each edge crossed goes in or out of an area; those between two areas are there twice, and
    so change nothing."""
    x1, y1, x2, y2 = edges.T * cells / EXTENT
    low, high = np.minimum(y1, y2), np.maximum(y1, y2)
    first = np.clip(np.ceil(low - 0.5), 0, cells).astype(int)  # the rows whose middles it crosses
    last = np.clip(np.ceil(high - 0.5), 0, cells).astype(int)
    count = last - first
    edge = np.repeat(np.arange(len(count)), count)
    row = np.arange(count.sum()) - np.repeat(np.cumsum(count) - count, count) + first[edge]
    x = x1[edge] + (row + 0.5 - y1[edge]) * (x2 - x1)[edge] / (y2 - y1)[edge]
    column = np.clip(np.ceil(x - 0.5), 0, cells).astype(int)
    crossings = np.bincount(row * (cells + 1) + column, minlength=cells * (cells + 1))
    return np.cumsum(crossings.reshape(cells, cells + 1), axis=1)[:, :cells] % 2 == 1


def widened(cells, radius):
    """Every cell within a radius (in cells) of one that's set."""
    out = np.zeros_like(cells)
    height, width = cells.shape
    total = np.pad(np.cumsum(cells, axis=1, dtype=np.int32), ((0, 0), (1, 0)))
    for dy in range(-int(radius), int(radius) + 1):
        reach = int(math.sqrt(radius**2 - dy**2))
        left = np.clip(np.arange(width) - reach, 0, width)
        right = np.clip(np.arange(width) + reach + 1, 0, width)
        row = total[:, right] > total[:, left]
        out[max(dy, 0):height + min(dy, 0)] |= row[max(-dy, 0):height + min(-dy, 0)]
    return out


def wide_water(land, radius):
    """The water a circle of a radius (in cells) fits in."""
    return widened(~widened(land, radius), radius)


def cell_metres(tile_y, cells):
    """How far it is across a cell, in a row of tiles."""
    return EQUATOR_M / 2**ZOOM / cells / math.cosh(math.pi * (1 - 2 * (tile_y + 0.5) / 2**ZOOM))


def tile_land(path):
    return land_in(tile_edges(path.read_bytes()), FINE)


def water_runs(land, margin, radius):
    """The rows of water.json for a row of tiles, given its land with a margin above and below."""
    water = wide_water(land, radius)[margin:-margin]
    step = FINE // CELLS
    height, width = (size // step for size in water.shape)
    water = water.reshape(height, step, width, step).sum(axis=(1, 3)) * 2 >= step * step
    return [np.diff(np.r_[0, np.flatnonzero(np.diff(np.r_[False, row])), len(row)]).tolist() for row in water]


def write_water(areas_dir, narrow_m=NARROW_M):
    """Write areas_dir/water.json from its zones' tiles: {"zoom", "cells" (across a tile), "x", "y"
    (the first tile), "width", "rows"}, each row the lengths in cells of its runs of land and
    water, land first, down and across from the first tile. Returns the file's path."""
    paths = {(int(p.parent.name), int(p.stem)): p for p in (areas_dir / "zones" / str(ZOOM)).glob("*/*.pbf")}
    xs, ys = zip(*paths)
    left, top, across, down = min(xs), min(ys), max(xs) - min(xs) + 1, max(ys) - min(ys) + 1
    with ProcessPoolExecutor(os.cpu_count()) as pool:
        # Sea all round, so every row of tiles has a margin above and below.
        land = np.zeros(((down + 2) * FINE, across * FINE), bool)
        for (x, y), tile in zip(paths, pool.map(tile_land, paths.values(), chunksize=8)):
            at_x, at_y = (x - left) * FINE, (y - top + 1) * FINE
            land[at_y:at_y + FINE, at_x:at_x + FINE] = tile
        drawn = []
        for row in range(1, down + 1):
            radius = narrow_m / 2 / cell_metres(top + row - 1, FINE)
            margin = 2 * math.ceil(radius) + 1
            part = land[row * FINE - margin:(row + 1) * FINE + margin]
            drawn.append(pool.submit(water_runs, part, margin, radius))
        rows = [run for part in drawn for run in part.result()]
    path = areas_dir / "water.json"
    path.write_text(json.dumps({"zoom": ZOOM, "cells": CELLS, "x": left, "y": top, "width": across * CELLS,
                                "rows": rows}, separators=(",", ":")), encoding="utf-8")
    return path
