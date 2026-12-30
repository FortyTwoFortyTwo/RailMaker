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

Commands run through `manage.py` use debug mode unless `DEBUG` is set in the environment. The production server (`wsgi.py`) does not, and needs `SECRET_KEY` set.

## Environment variables

| Variable | Purpose |
|---|---|
| `DEBUG` | `True` or `False`. Defaults to `True` through `manage.py`, otherwise `False` |
| `SECRET_KEY` | Required when `DEBUG` is off |
| `ALLOWED_HOSTS` | Comma-separated hostnames to serve, on top of localhost |
| `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD` | Use MySQL. When `MYSQL_HOST` is unset, SQLite is used (`db.sqlite3` in the repo root) |

Run the tests with `py manage.py test`.
