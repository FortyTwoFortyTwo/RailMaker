"""How likely people are to commute between places, and what that makes of homes and jobs.

The likelihood by distance is measured from the 2011 census's flows between homes and
workplaces, not assumed: the trips made at each distance, over the trips there'd be if distance
made no difference. (2011, as the 2021 census was taken in a lockdown.)

(Files starting with "_" in a commands folder are not management commands.)
"""

import os
from concurrent.futures import ThreadPoolExecutor

import numpy as np

# Distance bands (km). Trips shorter than the first are ignored, as they're walkable: homes and
# jobs that close don't count towards each other. Beyond the last, few people travel there and
# back in a day; what the census has there is mostly people who gave their employer's head office.
BAND_EDGES = np.array([1.5, 2, 3, 4, 5, 6, 8, 10, 12.5, 15, 20, 25, 30, 40, 50, 60, 80, 100.0])
STEP_KM = 0.1  # the likelihood is looked up to the nearest step
CHUNK = 250  # areas measured from at a time
STRIP = 20_000  # metres across


def distances(points, area_km2, start, stop, near=None):
    """km (straight line) from points[start:stop] to every point, or to those numbered in near,
    in order, which must include them; points are in metres.

    Within an area it's the mean distance from the middle of a circle of its size.
    """
    others = points if near is None else points[near]
    km = np.hypot(points[start:stop, None, 0] - others[:, 0], points[start:stop, None, 1] - others[:, 1]) / 1000
    own = np.arange(start, stop)
    km[own - start, own if near is None else np.searchsorted(near, own)] = 2 / 3 * np.sqrt(area_km2[start:stop] / np.pi)
    return km


def likelihood_by_distance(points, area_km2, homes, workplaces, trips):
    """The likelihood of commuting for each STEP_KM of distance: 1 at its highest, 0 before the
    first band and past the last. homes and workplaces index points, with trips between each pair
    of them."""
    count = len(points)
    leaving = np.bincount(homes, trips, count)
    arriving = np.bincount(workplaces, trips, count)
    bands = len(BAND_EDGES) - 1
    made = np.zeros(bands)
    expected = np.zeros(bands)
    order = np.argsort(homes)
    homes, workplaces, trips = homes[order], workplaces[order], trips[order]
    for start in range(0, count, CHUNK):
        stop = min(start + CHUNK, count)
        band = np.searchsorted(BAND_EDGES, distances(points, area_km2, start, stop), "right") - 1
        inside = (band >= 0) & (band < bands)
        expected += np.bincount(band[inside], (leaving[start:stop, None] * arriving)[inside], bands)
        flows = slice(*np.searchsorted(homes, (start, stop)))
        flow_band = band[homes[flows] - start, workplaces[flows]]
        inside = (flow_band >= 0) & (flow_band < bands)
        made += np.bincount(flow_band[inside], trips[flows][inside], bands)

    known = expected > 0
    ratio = made[known] / expected[known]
    # Never more likely further away: any rise is noise in a band.
    ratio = np.minimum.accumulate(ratio)
    middles = ((BAND_EDGES[:-1] + BAND_EDGES[1:]) / 2)[known]
    steps = np.arange(0, BAND_EDGES[-1] + STEP_KM, STEP_KM)
    curve = np.exp(np.interp(steps, middles, np.log(np.maximum(ratio, 1e-300))))
    curve[steps < BAND_EDGES[0] - STEP_KM / 2] = 0
    return np.append(curve / curve.max(), 0.0)


def likely_commuters(points, area_km2, residents, jobs, curve):
    """(commuters from the homes in each zone, commuters to the jobs in each).

    Every commute has a home at one end and a job at the other, so residents are first scaled
    to as many workers as there are jobs. Each end is then weighted by how much there is to
    travel to (or from) at the other end, itself weighted by the likelihood of going that far:
    reach / (reach + typical reach). That's half for a typical worker or job, nearing 1 where a
    great deal is in reach, and 0 where nothing is.
    """
    workers = residents * (jobs.sum() / residents.sum())
    jobs_in_reach, workers_in_reach = in_reach(points, area_km2, np.stack([jobs, workers], axis=1), curve).T
    return (workers * share_of_reach(jobs_in_reach, workers), jobs * share_of_reach(workers_in_reach, jobs))


def in_reach(points, area_km2, counts, curve):
    """The total of counts (a row for each point) around each point, each weighted by the
    likelihood of going that far."""
    # Up one strip of the country after another, so that each chunk is of neighbours, and only
    # points in the box that could be in reach of any of them need measuring.
    order = np.lexsort((points[:, 1], points[:, 0] // STRIP))
    points, area_km2, counts = points[order], area_km2[order], counts[order]
    furthest = len(curve) * STEP_KM * 1000
    totals = np.empty(counts.shape)

    def add_up(start):
        stop = min(start + CHUNK, len(points))
        low, high = points[start:stop].min(axis=0) - furthest, points[start:stop].max(axis=0) + furthest
        near = np.flatnonzero(((points >= low) & (points <= high)).all(axis=1))
        step = np.rint(distances(points, area_km2, start, stop, near) / STEP_KM)
        weight = np.take(curve, step.astype(np.intp), mode="clip")  # past the end is the last: 0
        totals[order[start:stop]] = weight @ counts[near]

    with ThreadPoolExecutor(os.cpu_count()) as pool:  # NumPy lets threads work side by side
        list(pool.map(add_up, range(0, len(points), CHUNK)))
    return totals


def share_of_reach(reach, people):
    """reach / (reach + the median person's reach)."""
    order = np.argsort(reach)
    running = np.cumsum(people[order])
    typical = reach[order][np.searchsorted(running, running[-1] / 2)]
    return reach / (reach + typical)
