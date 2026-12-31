"""How likely people are to commute between places, and what that makes of homes and jobs.

The likelihood by distance is measured from the 2011 census's flows between homes and
workplaces, not assumed: the trips made at each distance, over the trips there'd be if distance
made no difference. (2011, as the 2021 census was taken in a lockdown.)

(Files starting with "_" in a commands folder are not management commands.)
"""

import numpy as np

# Distance bands (km). Trips shorter than the first are ignored, as they're walkable: homes and
# jobs that close don't count towards each other. Beyond the last, few people travel there and back in a day; what the
# census has there is mostly people who gave their employer's head office.
BAND_EDGES = np.array([1.5, 2, 3, 4, 5, 6, 8, 10, 12.5, 15, 20, 25, 30, 40, 50, 60, 80, 100.0])
STEP_KM = 0.1  # the likelihood is looked up to the nearest step
CHUNK = 1000


def distances(points, area_km2, start, stop):
    """km (straight line) from points[start:stop] to every point; points are in metres.

    Within an area it's the mean distance from the middle of a circle of its size.
    """
    delta = points[start:stop, None, :] - points[None, :, :]
    km = np.hypot(delta[..., 0], delta[..., 1]) / 1000
    rows = np.arange(stop - start)
    km[rows, rows + start] = 2 / 3 * np.sqrt(area_km2[start:stop] / np.pi)
    return km


def likelihood_by_distance(points, area_km2, homes, workplaces, trips):
    """The likelihood of commuting for each STEP_KM of distance: 1 at its highest, 0 before the
    first band and past the last. homes and workplaces index points, with trips between each pair of them."""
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
    jobs_in_reach = np.empty(len(points))
    workers_in_reach = np.empty(len(points))
    for start in range(0, len(points), CHUNK):
        stop = min(start + CHUNK, len(points))
        step = np.rint(distances(points, area_km2, start, stop) / STEP_KM)
        weight = curve[np.minimum(step, len(curve) - 1).astype(np.int32)]
        jobs_in_reach[start:stop] = weight @ jobs
        workers_in_reach[start:stop] = weight @ workers
    return (workers * share_of_reach(jobs_in_reach, workers), jobs * share_of_reach(workers_in_reach, jobs))


def share_of_reach(reach, people):
    """reach / (reach + the median person's reach)."""
    order = np.argsort(reach)
    running = np.cumsum(people[order])
    typical = reach[order][np.searchsorted(running, running[-1] / 2)]
    return reach / (reach + typical)
