"""Running a function over many items in worker processes, one per CPU."""

import os
from concurrent.futures import ProcessPoolExecutor


def parallel_map(fn, items, min_items, chunksize=64):
    """fn over items, in order, as a list. With min_items or more (and more than one CPU)
    they're shared out between worker processes; with fewer, starting the workers would cost
    more than it saves, so they're run here. fn must be a module-level function and items
    picklable."""
    items = list(items)
    workers = os.cpu_count() or 1
    if len(items) < min_items or workers < 2:
        return [fn(item) for item in items]
    with ProcessPoolExecutor(workers) as pool:
        return list(pool.map(fn, items, chunksize=chunksize))
