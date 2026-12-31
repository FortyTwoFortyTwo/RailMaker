"""Finding and downloading the latest map source data.

Nothing here pins a dataset version. Each build looks up the newest matching boundary
service on the ONS Open Geography Portal and the newest matching files on the National
Records of Scotland site, so re-running a build picks up new releases.

(Files starting with "_" in a commands folder are not management commands.)
"""

import functools
import json
import re
import shutil
import time
import urllib.parse
import urllib.request
from html.parser import HTMLParser
from pathlib import Path

from django.core.management.base import CommandError

ARCGIS_ROOT = "https://services1.arcgis.com/ESMARspQHYMw9BZ9/arcgis/rest/services"
USER_AGENT = "Mozilla/5.0 (RailMaker map data build)"

# Where the generated map data goes (served as static files, not kept in git).
DATA_DIR = Path(__file__).resolve().parents[1] / "static" / "public" / "data"

# Where the railway build keeps the GB extract between runs (not kept in git).
RAIL_CACHE_DIR = Path(__file__).resolve().parents[3] / "cache"

CACHE_DIR_HELP = (
    "Keep downloaded source files here between runs (default: a temporary folder, deleted "
    "afterwards, so the latest data is always fetched)."
)


def _request(url, params=None):
    if params:
        url = f"{url}?{urllib.parse.urlencode(params)}"
    return urllib.request.Request(url, headers={"User-Agent": USER_AGENT})


def fetch(url, params=None):
    with urllib.request.urlopen(_request(url, params), timeout=300) as response:
        return response.read()


def fetch_json(url, params=None):
    data = json.loads(fetch(url, params))
    if isinstance(data, dict) and "error" in data:
        raise CommandError(f"{url} returned an error: {data['error']}")
    return data


def download(url, path, params=None, attempts=4):
    """Download url to path, unless path already exists (a cached earlier download)."""
    if path.exists() and path.stat().st_size > 0:
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".part")
    for attempt in range(1, attempts + 1):
        try:
            with urllib.request.urlopen(_request(url, params), timeout=300) as response, open(tmp, "wb") as f:
                shutil.copyfileobj(response, f)
            tmp.replace(path)
            return path
        except OSError:
            if attempt == attempts:
                raise
            time.sleep(2 * attempt)


MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]


def month_number(name):
    """1-12 for a month name or abbreviation ("December", "Dec", "Sept"); 0 if none."""
    return MONTHS.index(name[:3].lower()) + 1 if name and name[:3].lower() in MONTHS else 0


def _version_key(match):
    """How new a matched release is.

    Patterns with named groups are ranked by year, then month (any month; none counts as
    earliest), then version. Other patterns are ranked by their numeric groups in order.
    """
    named = match.groupdict()
    if "year" in named:
        return (
            int(named["year"]),
            month_number(named.get("month")),
            int(named.get("version") or 0),
        )
    return tuple(int(g) for g in match.groups() if g is not None and g.isdigit())


def latest_arcgis_service(pattern, description):
    """The newest ONS FeatureServer whose name fully matches pattern.

    Give the pattern named groups "year" and optionally "month" and "version" to rank
    releases by year, then month, then version.
    Returns (service_name, query_url, layer_info, match).
    """
    services = fetch_json(ARCGIS_ROOT, {"f": "json"})["services"]
    regex = re.compile(pattern)
    candidates = []
    for service in services:
        match = regex.fullmatch(service["name"])
        if match and service.get("type") == "FeatureServer":
            candidates.append((_version_key(match), service["name"], match))
    if not candidates:
        raise CommandError(f"No ONS service found for {description} (pattern {pattern}).")
    _, name, match = max(candidates, key=lambda c: (c[0], c[1]))
    layer_url = f"{ARCGIS_ROOT}/{name}/FeatureServer/0"
    return name, f"{layer_url}/query", fetch_json(layer_url, {"f": "json"}), match


def field_matching(layer_info, pattern, description):
    """The first field of an ArcGIS layer whose name fully matches pattern (e.g. OA21CD)."""
    regex = re.compile(pattern)
    for field in layer_info["fields"]:
        if regex.fullmatch(field["name"]):
            return field["name"]
    raise CommandError(f"No {description} field matching {pattern} in {[f['name'] for f in layer_info['fields']]}.")


class _Links(HTMLParser):
    def __init__(self):
        super().__init__()
        self.hrefs = []

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            href = dict(attrs).get("href")
            if href:
                self.hrefs.append(href)


@functools.cache
def links_on(page_url):
    """Absolute URLs of every link on a page (fetched once per build)."""
    parser = _Links()
    parser.feed(fetch(page_url).decode("utf-8", "replace"))
    return tuple(urllib.parse.urljoin(page_url, href) for href in parser.hrefs)


def latest_link(page_url, pattern, description):
    """The link on page_url whose file name matches pattern, newest by its numeric groups.

    Returns (absolute_url, file_name, match).
    """
    regex = re.compile(pattern, re.IGNORECASE)
    candidates = []
    for url in links_on(page_url):
        name = urllib.parse.urlparse(url).path.rsplit("/", 1)[-1]
        match = regex.fullmatch(name)
        if match:
            candidates.append((_version_key(match), url, name, match))
    if not candidates:
        raise CommandError(f"No link for {description} (pattern {pattern}) on {page_url}.")
    _, url, name, match = max(candidates, key=lambda c: (c[0], c[1]))
    return url, name, match
