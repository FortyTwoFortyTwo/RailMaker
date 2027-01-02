# RailMaker

A Django website, laid out the same way as the Website project.

## Layout

```
src/
  manage.py
  railmaker/      project settings, urls, wsgi/asgi
  templates/      base.html
  vendor/         third-party static files (Bootstrap, jQuery, Font Awesome Free)
  public/         home page
    management/commands/   builds the map's data
    map_data/              what those commands share, and the map's colours: railway_categories.json
                           (needs build_railways run again) and colour_maps.json (just a reload),
                           and structures.json, how far from the ground a track is marked as a
                           tunnel, cutting, embankment or viaduct (just a reload)
    static/public/js/      the map's scripts: map.js starts the page, and the folders have
      common/              the street map, panels, page link and helpers the others share
      colouring/           the coloured areas and heights, and distances to stations
      railways/            the railway lines and stations, their legend and hover text
      editing/             changing the railways
```

New features go in their own app next to `public/`, with their own `templates/<app>/` and `static/<app>/` folders. Add each app to `INSTALLED_APPS` and `railmaker/urls.py`.

## Running locally

From the repo root, in any terminal:

```
py -m pip install -r requirements.txt
cd src
py manage.py migrate
py manage.py createsuperuser
py manage.py runserver
```

The home page map needs its data built once after cloning (see below).

## Map data

The map's data files are generated, not kept in git. Build them with:

```
cd src
py manage.py build_map_data
```

This downloads the latest published data (about 2.3 GB, most of it the OpenStreetMap extract for the railways) and writes the files to `src/public/static/public/data/`. It takes a while, mostly for that download. Run it after cloning, on deploy before `collectstatic`, and again whenever you want newer data.

| Data | Source |
|---|---|
| Great Britain outline | Newest ONS Countries boundaries (Open Geography Portal) |
| Census output areas and LSOAs, England & Wales | Newest ONS output area boundaries, with Census tables TS001 and TS006 from Nomis |
| Census output areas and data zones, Scotland | Newest output area boundaries, populations and lookup to data zones from National Records of Scotland |
| Jobs by place of work | Newest Business Register and Employment Survey (BRES, ONS) from Nomis, for LSOAs (England & Wales) and data zones (Scotland): all jobs, offices, shopping, food and hotels, leisure, health, education, and industry and transport. Counts are rounded, leave out farms, and count people at their workplace even if they mostly work from home |
| Likely commuting | Worked out from the residents and jobs above. Each is weighted by how many jobs, or workers, are in reach, using how likely commutes of each distance were in the 2011 census, by every way of travelling (Nomis; the 2021 census was taken in a lockdown). Trips under 1.5 km are left out, as people can walk them. Distances are straight lines, so it doesn't know about roads, railways or water in the way |
| Railways | Newest Great Britain OpenStreetMap extract from Geofabrik (© OpenStreetMap contributors, ODbL): every track with its line speed, electrification, operator, train protection, loading gauge, track name (Up Fast, Down Slow, ...), running direction and bridges and tunnels, also grouped into one line per route with its number of tracks; lines under construction (HS2), proposed, disused and closed; trams, miniature railways, monorails and funiculars; and every station (with its code, operator and number of platforms), platform (with its length and width, measured from its outline, and how many coaches fit), tram stop, metro station, closed station, signal box, depot and turntable |

Each source is looked up fresh on every run, so a new release is picked up without code changes. Each part can also be built separately with `build_gb_outline`, `build_output_areas`, `build_water` (the wide water that distances to stations don't cross, worked out from the output areas already built, with no download; `build_output_areas` runs it too), `build_jobs` (which needs the output areas built first) and `build_railways`. The railway build keeps the GB OpenStreetMap extract (about 2 GB) in `cache/` and reuses it, along with the railways, stations and platforms read from it, so a railway rebuild takes about a minute after the first download; pass `--refresh` to download the latest extract. When working on the output area or jobs builds, pass `--cache-dir <folder>` to reuse its downloads between runs too.

The map's data tests are skipped until the data has been built.

Commands run through `manage.py` use debug mode unless `DEBUG` is set in the environment. The production server (`wsgi.py`) does not, and needs `SECRET_KEY` set.

## Changing the railways

**Edit railways**, on the map, opens a panel for changing lines and stations. Changes are kept as a project, drawn over the OpenStreetMap data, which is never modified.

### Picking and changing

- **Click** a line to pick it, or a whole route section when zoomed out. Drag a box with the right mouse button to pick everything in it.
- Change its speed, electrification, number of tracks, status, operator and so on, or remove it.
- **Right-click** the map for a menu of what can be done at that spot.
- **Del** removes the point clicked last, or else everything picked.

### Drawing

- **Curved lines:** click the start, where it bends towards, then where it goes through. After that, take turns between how curvy the next bend is and where it goes through. Each curve carries straight on from the last.
- **Straight lines:** each click is a point.
- **Continue line** carries on from the point clicked last, either end, or a station. From the end of a line it makes it longer, unless another line already goes on from there. Anywhere else, it starts a new line.
- **Stations** can be added, changed, moved and removed. Lines drawn or changed to meet a station move with it.

### Shaping a line

Picking a single track shows its points and the bends of its curves, to drag. Drag a faint point to add one. Right-click a point to:

- delete it
- split the line in two there
- join the curves smoothly, where two lines meet at an angle or a line has a corner (no points are moved or added)

Points snap to stations, and ends to other lines. A line's two ends also snap together to make a loop, which stays closed when dragged. Hold **Alt** to stop snapping, or to pull a loop open.

### Height profile

Shows the height of the ground along the line picked, or the longest stretch of several that meet, and marks where it's steeper than 1 in 100 and 1 in 40.

For lines that have been drawn or moved, or one being fitted to the terrain, it shows the best height for the track too, and where that needs cuttings, tunnels, embankments or viaducts. The track is coloured the same as on the map, by whatever's chosen under **Railways**.

### Fit to terrain

Looks for a route for a line that's easier to build, and compares it with the line now before you use it.

- It needs less digging, tunnelling and building up to keep to the gradient you choose, and avoids the sea and lakes.
- Curves suit the line's speed, where there's room.
- It stays within the distance you choose, shaded on the map. Drag the edge of the shading to change it.
- Using it marks where the line needs bridges, viaducts, tunnels, cuttings and embankments, splitting it into a line for each. They're all picked afterwards, and one undo puts the line back. How far from the ground each one starts is set in `map_data/structures.json`. If there's no easier route, a line you've drawn or moved can still be marked as it is.
- A route that's been split like that is fitted as one again, from any of its tunnels, bridges and so on, or by picking several of its lines.
- Ends, stations and junctions stay where they are, but it can go through a station at a different angle.
- It doesn't know about towns, roads or rivers, and how hard a route is to build is only a rough guide.

### Projects

- **New** starts another project, with the existing railways or from scratch.
- **Delete everything** empties the open project. The existing railways can be brought back.
- **Download** saves it as a `.railmaker.json` file. **Upload**, or dropping the file on the map, opens it again.

Nothing is stored on the server. The browser keeps a backup copy, so a reload brings the project back.

### Code

It all runs in the browser, from `static/public/js/editing/`:

| File | What it does |
|---|---|
| `edit-panel.js` | The panel, and what its buttons and menus do |
| `edit-shapes.js` | Drawing and moving things on the map |
| `edit-menu.js` | The right-click menu |
| `box-select.js` | Picking with a box |
| `project.js` | The project file's format, and checking it |
| `project-lines.js` | Route sections and the overview, from the changed tracks |
| `parallel-tracks.js` | Drawing as many tracks as a route is given, when zoomed in |
| `curves.js` | Curves, smooth joins and loops |
| `routes.js` | Which lines are parts of one route |
| `geometry.js` | Measuring, shared by the others |
| `survey.js` | The height of the ground, and where there's water |
| `profile.js`, `profile-panel.js` | Working out the height profile, and drawing it |
| `terrain-route.js` | Finding an easier route through the terrain |
| `structures.js` | How far from the ground is a tunnel, viaduct and so on, from `map_data/structures.json` |
| `fit-panel.js`, `fit-limits.js` | Showing that route, and how far it can go |

If the map data was built before editing was added, run `build_railways` again for changes to show when zoomed out.

## Environment variables

| Variable | Purpose |
|---|---|
| `DEBUG` | `True` or `False`. Defaults to `True` through `manage.py`, otherwise `False` |
| `SECRET_KEY` | Required when `DEBUG` is off |
| `ALLOWED_HOSTS` | Comma-separated hostnames to serve, on top of localhost |
| `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD` | Use MySQL. When `MYSQL_HOST` is unset, SQLite is used (`db.sqlite3` in the repo root) |

Run the tests with `py manage.py test`. Those for the map's scripts need [Node.js](https://nodejs.org) 22.7 or newer, and are skipped without it.
