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
                           (needs build_railways run again) and colour_maps.json (just a reload)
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

**Edit railways**, on the map, lets anyone change the lines: click one (or, zoomed out, a whole route section) and change its speed, electrification, number of tracks, status, operator and so on, or remove it. Picking a single track shows its points, to drag, add to or take out, and the bends of any curves drawn in it. A station picked can be dragged, and lines drawn or changed to meet it go with it. Right-clicking a point of a line deletes it, or splits the line into two there. Where two lines meet at an angle, or a line has a corner, it can have the curves either side go smoothly into each other instead, without moving or adding any points. A line's ends snap to each other to make a loop, which can have its corner taken out the same way, and stays a loop when it's dragged, unless Alt is held. **Continue line** carries on the way the line picked is going, from the point clicked last or either end, or the way the lines at the station picked go: from the end of a line it's made longer, and from anywhere else, or where another goes on already, it's a new line. Del removes the point clicked last, or else all that's picked. **Height profile** shows the height of the ground along the line picked, or the longest stretch of several that meet, with where it's steeper than 1 in 100 and 1 in 40 marked. For a line that's been drawn, moved or is being fitted to the terrain, it shows the best height for its track instead, never steeper than the gradient chosen there, and where that needs cuttings, tunnels, embankments or viaducts. **Fit to terrain**, also in the menu for right-clicking a line, looks for an easier way for a single line: one that needs less digging, tunnelling and building up to keep to a gradient, with curves its speed allows, no further from where it is than you choose (shaded on the map: drag its edge to change it), and around the sea and lakes. Its stations, junctions and ends stay where they are, though it can go through a station at another angle. It's shown on the map, compared with the line now, before it's used. It knows nothing of towns, roads or rivers, and what it takes to build is only a rough guide. New lines can be drawn, in curves (click the start, where it bends towards and where it goes through, then how curvy it is next, carrying on the way it was going, where that goes through, and so on) or straight, and stations added, changed, moved and removed; places snap to lines nearby, and a line's points to stations, unless Alt is held. Right-clicking the map gives a menu of the same things for that spot, and dragging with the right button picks all the tracks and stations in a box. **New** starts another project, either with the existing railways or from scratch, without any lines or stations. **Delete everything** empties the one that's open. Either way, the existing railways can be brought back. The changes are a project, drawn over the OpenStreetMap data, which is never modified. **Download** saves it as a `.railmaker.json` file, and **Upload** (or dropping the file on the map) opens it again. Nothing is stored on the server; the browser keeps a backup copy, so a reload brings it back.

It's all in the browser, in `static/public/js/editing/`: `project.js` has the file's format and checks it, `project-lines.js` works out the route sections and overview from the changed tracks, `parallel-tracks.js` draws as many tracks as a route is given (zoomed in), `edit-shapes.js` draws and moves things on the map, `curves.js` works out the curves, `geometry.js` has the measuring they share, `edit-menu.js` is the right-click menu, `box-select.js` the box, `profile.js` works out the height profile, `profile-panel.js` draws it, `survey.js` says what the ground is like, `terrain-route.js` finds an easier way through it, `fit-panel.js` shows that and `fit-limits.js` how far it can go, and `edit-panel.js` is the panel. Map data built before this needs `build_railways` run again for changes to show when zoomed out.

## Environment variables

| Variable | Purpose |
|---|---|
| `DEBUG` | `True` or `False`. Defaults to `True` through `manage.py`, otherwise `False` |
| `SECRET_KEY` | Required when `DEBUG` is off |
| `ALLOWED_HOSTS` | Comma-separated hostnames to serve, on top of localhost |
| `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD` | Use MySQL. When `MYSQL_HOST` is unset, SQLite is used (`db.sqlite3` in the repo root) |

Run the tests with `py manage.py test`.
