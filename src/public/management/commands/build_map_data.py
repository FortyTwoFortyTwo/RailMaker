"""Build all the data files the home page map needs, from the latest published sources.

Runs, in order:
    build_gb_outline     GB outline, for limiting elevation colours to GB
    build_output_areas   census output area population density blocks
    build_jobs           jobs by place of work and industry
    build_railways       railway lines, with tracks, line speed and electrification

The output goes to public/static/public/data/, which is generated and not kept in git.
Run this after cloning, before collectstatic on deploy, and whenever you want newer data
(with --refresh for newer railways: the GB OpenStreetMap extract is kept between runs).

Usage:
    python manage.py build_map_data [--cache-dir DIR] [--refresh]
"""

import tempfile
from contextlib import nullcontext

from django.core.management import call_command
from django.core.management.base import BaseCommand

from ._sources import CACHE_DIR_HELP


class Command(BaseCommand):
    help = "Build all map data (GB outline, census output areas, jobs and railways) from the latest sources."

    def add_arguments(self, parser):
        parser.add_argument("--cache-dir", help=CACHE_DIR_HELP + " The railway build keeps its extract there too.")
        parser.add_argument("--refresh", action="store_true",
                            help="Download the latest GB OpenStreetMap extract, replacing the one kept from an earlier run.")

    def handle(self, *args, **options):
        call_command("build_gb_outline", stdout=self.stdout, stderr=self.stderr)
        # Both use the output area boundaries: share one download of them.
        cache_dir = options["cache_dir"]
        with nullcontext(cache_dir) if cache_dir else tempfile.TemporaryDirectory(prefix="railmaker-") as folder:
            call_command("build_output_areas", cache_dir=folder, stdout=self.stdout, stderr=self.stderr)
            call_command("build_jobs", cache_dir=folder, stdout=self.stdout, stderr=self.stderr)
        call_command("build_railways", cache_dir=options["cache_dir"], refresh=options["refresh"], stdout=self.stdout, stderr=self.stderr)
        self.stdout.write(self.style.SUCCESS("Map data is up to date."))
