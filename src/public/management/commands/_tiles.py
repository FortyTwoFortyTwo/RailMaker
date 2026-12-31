"""Cutting areas into vector tiles (Mapbox Vector Tile, .pbf) for MapLibre to draw.

The areas cover the country with no gaps, neighbours sharing their edges exactly, and that's
kept at every zoom: corners are snapped to a grid, so shared corners move together, and an edge
two parts of one shape share is left out, which merges them.

(Files starting with "_" in a commands folder are not management commands.)
"""

import os
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

import numpy as np

EXTENT = 4096  # units across a tile, which MapLibre draws 512 pixels wide
BUFFER = 64    # units drawn past a tile's edge, so nothing shows where tiles meet
CHUNK = 500    # shapes drawn at a time by each process
SNAP = 2       # units between grid lines: a quarter of a pixel. The last zoom, drawn enlarged, uses 1.


def bng_to_mercator(easting, northing):
    """Web Mercator x and y, 0-1 across the world and down it, of British National Grid metres.

    The Ordnance Survey's method ("A Guide to Coordinate Systems in Great Britain"), with the
    Helmert datum shift: accurate to a few metres.
    """
    a, b = 6377563.396, 6356256.909  # Airy 1830
    f0, lat0, lon0, e0, n0 = 0.9996012717, np.radians(49), np.radians(-2), 400000, -100000
    e2 = 1 - (b / a) ** 2
    n = (a - b) / (a + b)

    def meridian(lat):
        d, s = lat - lat0, lat + lat0
        return b * f0 * ((1 + n + 5 / 4 * n**2 + 5 / 4 * n**3) * d
                         - (3 * n + 3 * n**2 + 21 / 8 * n**3) * np.sin(d) * np.cos(s)
                         + (15 / 8 * n**2 + 15 / 8 * n**3) * np.sin(2 * d) * np.cos(2 * s)
                         - 35 / 24 * n**3 * np.sin(3 * d) * np.cos(3 * s))

    lat = lat0 + (northing - n0) / (a * f0)
    for _ in range(6):
        lat = lat + (northing - n0 - meridian(lat)) / (a * f0)
    sin, cos, tan = np.sin(lat), np.cos(lat), np.tan(lat)
    nu = a * f0 / np.sqrt(1 - e2 * sin**2)
    rho = a * f0 * (1 - e2) / (1 - e2 * sin**2) ** 1.5
    eta2 = nu / rho - 1
    d = easting - e0
    phi = (lat - tan / (2 * rho * nu) * d**2
           + tan / (24 * rho * nu**3) * (5 + 3 * tan**2 + eta2 - 9 * tan**2 * eta2) * d**4
           - tan / (720 * rho * nu**5) * (61 + 90 * tan**2 + 45 * tan**4) * d**6)
    lam = (lon0 + d / (cos * nu) - d**3 / (6 * cos * nu**3) * (nu / rho + 2 * tan**2)
           + d**5 / (120 * cos * nu**5) * (5 + 28 * tan**2 + 24 * tan**4))

    # Airy 1830 -> cartesian -> shifted to WGS84 -> latitude and longitude
    nu = a / np.sqrt(1 - e2 * np.sin(phi) ** 2)
    x, y, z = nu * np.cos(phi) * np.cos(lam), nu * np.cos(phi) * np.sin(lam), (1 - e2) * nu * np.sin(phi)
    scale = 1 - 20.4894e-6
    rx, ry, rz = np.radians(np.array([0.1502, 0.2470, 0.8421]) / 3600)
    x, y, z = (446.448 + x * scale - y * rz + z * ry,
               -125.157 + x * rz + y * scale - z * rx,
               542.060 - x * ry + y * rx + z * scale)
    a, b = 6378137, 6356752.314245
    e2 = 1 - (b / a) ** 2
    p = np.hypot(x, y)
    lat = np.arctan2(z, p * (1 - e2))
    for _ in range(4):
        lat = np.arctan2(z + e2 * a / np.sqrt(1 - e2 * np.sin(lat) ** 2) * np.sin(lat), p)
    return np.arctan2(y, x) / (2 * np.pi) + 0.5, 0.5 - np.arcsinh(np.tan(lat)) / (2 * np.pi)


class Shapes:
    """The edges of every area's rings, ready to be cut into tiles at any zoom."""

    def __init__(self, areas_rings):
        """areas_rings: for each area, its rings as flat [e, n, e, n, ...], first point again
        last, outer ones clockwise and holes anticlockwise."""
        rings = [(i, ring) for i, area in enumerate(areas_rings) for ring in area]
        lengths = np.array([len(ring) // 2 for _, ring in rings])
        self.points = np.concatenate([np.asarray(ring) for _, ring in rings]).reshape(-1, 2)
        with ThreadPoolExecutor(os.cpu_count()) as pool:  # NumPy lets threads work side by side
            parts = pool.map(lambda part: bng_to_mercator(*part.T), np.array_split(self.points, 200))
            self.x, self.y = np.concatenate(list(parts), axis=1)
        starts = np.ones(len(self.points), bool)
        starts[np.cumsum(lengths) - 1] = False  # a ring's last point starts no edge
        self.starts = np.flatnonzero(starts)
        self.area = np.repeat([i for i, _ in rings], lengths)[self.starts]

    def square_metres(self):
        """Each area's size (holes run the other way, so they subtract)."""
        (ax, ay), (bx, by) = self.points[self.starts].T, self.points[self.starts + 1].T
        return np.bincount(self.area, bx * ay - ax * by) / 2

    def middles(self):
        """The (easting, northing) of the middle of each area's bounding box."""
        first = np.flatnonzero(np.r_[True, np.diff(self.area) != 0])  # each area's first edge
        points = self.points[self.starts]
        return (np.minimum.reduceat(points, first) + np.maximum.reduceat(points, first)) / 2

    def snapped(self, zoom, snap, shape_of):
        """The edges around each shape at a zoom, with each area part of the shape shape_of
        gives, as arrays: (shape, start, end), in shape order. A point is its x and y, in tile
        units across the world, in one number (see unpacked)."""
        size = EXTENT * 2**zoom // snap
        x, y = (np.rint(v * size).astype(np.int64) * snap for v in (self.x, self.y))
        point = x << 32 | y
        a, b = point[self.starts], point[self.starts + 1]
        shape = shape_of[self.area]
        moved = a != b
        a, b, shape = a[moved], b[moved], shape[moved]
        # An edge used both ways by one shape is inside it (or has closed up): only what's left
        # over one way is its outline.
        low, high, way = np.minimum(a, b), np.maximum(a, b), np.where(a < b, 1, -1)
        order = np.lexsort((high, low, shape))
        low, high, shape, way = low[order], high[order], shape[order], way[order]
        first = np.flatnonzero(np.r_[True, (np.diff(shape) != 0) | (np.diff(low) != 0) | (np.diff(high) != 0)])
        net = np.add.reduceat(way, first)
        # (More than one, if simplifying has laid edges on top of each other: all are needed for
        # every ring to close.)
        first, net = np.repeat(first, np.abs(net)), np.repeat(net, np.abs(net))
        low, high = low[first], high[first]
        return shape[first], np.where(net > 0, low, high), np.where(net > 0, high, low)


def unpacked(point):
    return point >> 32, point & 0xFFFFFFFF


def outline(edges):
    """The polygons [[outer ring, hole, ...], ...] a shape's edges make, rings as [(x, y), ...]."""
    following = defaultdict(list)
    for a, b in edges:
        following[a].append(b)
    rings = []
    for start in list(following):
        while following[start]:
            path, place = [start], {start: 0}
            while following[path[-1]]:
                point = following[path[-1]].pop()
                if point not in place:
                    place[point] = len(path)
                    path.append(point)
                    continue
                # Back where the path has been: that loop is a ring, and the path goes on.
                loop = path[place[point]:]
                for passed in loop[1:]:
                    del place[passed]
                del path[place[point] + 1:]
                if len(loop) > 2:
                    rings.append([unpacked(p) for p in loop])
    outers, holes = [], []
    for ring in rings:
        area = doubled_area(ring)
        if area > 0:
            outers.append([ring])
        elif area < 0:
            holes.append(ring)
    for hole in holes:
        around = [polygon for polygon in outers if any(inside(p, polygon[0]) for p in hole[:3])]
        if around:
            min(around, key=lambda polygon: doubled_area(polygon[0])).append(hole)
    return outers


def doubled_area(ring):
    """Twice the area inside a ring: positive when clockwise, as y goes down."""
    return sum(ax * by - bx * ay for (ax, ay), (bx, by) in zip(ring, ring[1:] + ring[:1]))


def inside(point, ring):
    """Whether a point is inside a ring (either answer, if it's on it)."""
    x, y = point
    odd = False
    for (ax, ay), (bx, by) in zip(ring, ring[1:] + ring[:1]):
        if (ay > y) != (by > y) and x < (bx - ax) * (y - ay) / (by - ay) + ax:
            odd = not odd
    return odd


def clip(ring, low, high):
    """The part of a ring inside the square from low to high (x, y)."""
    for axis in (0, 1):
        for limit, sign in ((low[axis], 1), (high[axis], -1)):
            kept = []
            for a, b in zip(ring[-1:] + ring[:-1], ring):
                a_in, b_in = (a[axis] - limit) * sign >= 0, (b[axis] - limit) * sign >= 0
                if a_in != b_in:
                    other = round(a[1 - axis] + (b[1 - axis] - a[1 - axis]) * (limit - a[axis]) / (b[axis] - a[axis]))
                    kept.append((limit, other) if axis == 0 else (other, limit))
                if b_in:
                    kept.append(b)
            if len(kept) < 3:
                return []
            ring = kept
    return ring


def cut(polygons):
    """{(x, y): polygons in that tile's own units}, for each tile the polygons touch."""
    tiles = defaultdict(list)
    for polygon in polygons:
        xs, ys = zip(*polygon[0])
        left, top, right, bottom = min(xs), min(ys), max(xs), max(ys)
        for tx in range((left - BUFFER) // EXTENT, (right + BUFFER) // EXTENT + 1):
            for ty in range((top - BUFFER) // EXTENT, (bottom + BUFFER) // EXTENT + 1):
                ox, oy = tx * EXTENT, ty * EXTENT
                low, high = (ox - BUFFER, oy - BUFFER), (ox + EXTENT + BUFFER, oy + EXTENT + BUFFER)
                rings = polygon
                if left < low[0] or top < low[1] or right > high[0] or bottom > high[1]:
                    rings = [clip(ring, low, high) for ring in polygon]
                    if not rings[0]:
                        continue
                tiles[tx, ty].append([[(x - ox, y - oy) for x, y in ring] for ring in rings if ring])
    return tiles


def draw(edges):
    """[(tile, shape, drawing commands)] for some shapes, from their edges as Shapes.snapped
    gives them."""
    shape, start, end = edges
    bounds = [*np.flatnonzero(np.r_[True, np.diff(shape) != 0]).tolist(), len(shape)]
    start, end = start.tolist(), end.tolist()
    return [(tile, int(shape[i]), geometry(polygons))
            for i, j in zip(bounds, bounds[1:])
            for tile, polygons in cut(outline(zip(start[i:j], end[i:j]))).items()]


# ---------------------------------------------------------------- the .pbf format
def varint(n):
    out = bytearray()
    while n > 127:
        out.append(n & 127 | 128)
        n >>= 7
    out.append(n)
    return bytes(out)


def field(number, data):
    """A length-delimited protobuf field."""
    return varint(number << 3 | 2) + varint(len(data)) + data


# The varint of each step a line can make within a tile, by the step, negative ones included (they
# count from the end of the list): zigzagged, so that small steps either way are small numbers.
LONGEST = EXTENT + 2 * BUFFER
STEPS = [varint(d * 2) for d in range(LONGEST + 1)] + [varint(-d * 2 - 1) for d in range(-LONGEST, 0)]


def geometry(polygons):
    """A feature's drawing commands: move to each ring's first point, line to the rest, close."""
    out = []
    px = py = 0
    for polygon in polygons:
        for ring in polygon:
            for i, (x, y) in enumerate(ring):
                if i < 2:
                    out.append(varint(1 << 3 | 1 if i == 0 else len(ring) - 1 << 3 | 2))
                out.append(STEPS[x - px])
                out.append(STEPS[y - py])
                px, py = x, y
            out.append(b"\x0f")  # close: 1 << 3 | 7
    return b"".join(out)


def encode(layer, features):
    """A tile of one layer. features: [(id, drawing commands, {property: text or whole number})]."""
    keys, values, body = {}, {}, bytearray()
    for number, commands, properties in features:
        tags = b"".join(varint(keys.setdefault(k, len(keys))) + varint(values.setdefault(v, len(values)))
                        for k, v in properties.items())
        body += field(2, varint(1 << 3) + varint(number) + (field(2, tags) if tags else b"")
                      + varint(3 << 3) + varint(3) + field(4, commands))
    for key in keys:
        body += field(3, key.encode())
    for value in values:
        body += field(4, field(1, value.encode()) if isinstance(value, str) else varint(5 << 3) + varint(value))
    body += varint(5 << 3) + varint(EXTENT)
    return field(3, varint(15 << 3) + varint(2) + field(1, layer.encode()) + bytes(body))


def write_tile(path, layer, features):
    """Writes a tile, and returns its size in bytes."""
    data = encode(layer, features)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return len(data)


def in_chunks(edges):
    """Edges as Shapes.snapped gives them, split into the same for CHUNK shapes at a time."""
    cuts = np.searchsorted(edges[0], np.arange(CHUNK, edges[0][-1] + 1, CHUNK))
    return zip(*(np.split(part, cuts) for part in edges))


def write_tiles(pool, out_dir, layer, shapes, shape_of, zooms, properties=None):
    """Write out_dir/{z}/{x}/{y}.pbf for each zoom, features numbered from 1 in shape order,
    sharing the work out between a pool of processes.

    shape_of is the shape each of the Shapes' areas is part of, and properties a list of each
    shape's. Returns the tiles written, as "z/x/y", and their total size in bytes.
    """
    # The pool draws one zoom while the next is snapped here.
    drawings = [pool.map(draw, in_chunks(shapes.snapped(zoom, 1 if zoom == zooms[-1] else SNAP, shape_of)))
                for zoom in zooms]
    written, sizes = [], []
    for zoom, drawing in zip(zooms, drawings):
        tiles = defaultdict(list)
        for drawn in drawing:
            for tile, shape, commands in drawn:
                tiles[tile].append((shape + 1, commands, properties[shape] if properties else {}))
        names = [f"{zoom}/{x}/{y}" for x, y in sorted(tiles)]
        sizes.append(pool.map(write_tile, [out_dir / f"{name}.pbf" for name in names],
                              [layer] * len(names), [tiles[tile] for tile in sorted(tiles)]))
        written += names
    return written, sum(map(sum, sizes))
