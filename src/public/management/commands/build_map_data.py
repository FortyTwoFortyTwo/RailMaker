"""Build all the data files the home page map needs, from the latest published sources.

Runs, in order:
    build_gb_outline     GB outline, for limiting elevation colours to GB
    build_output_areas   census output area population density blocks
    build_railways       railway lines, with tracks, line speed and electrification

The output goes to public/static/public/data/, which is generated and not kept in git.
Run this after cloning, before collectstatic on deploy, and whenever you want newer data.

Usage:
    python manage.py build_map_data [--cache-dir DIR]
"""

from django.core.management import call_command
from django.core.management.base import BaseCommand

from ._sources import CACHE_DIR_HELP


class Command(BaseCommand):
    help = "Build all map data (GB outline, census output areas and railways) from the latest sources."

    def add_arguments(self, parser):
        parser.add_argument("--cache-dir", help=CACHE_DIR_HELP)

    def handle(self, *args, **options):
        call_command("build_gb_outline", stdout=self.stdout, stderr=self.stderr)
        call_command("build_output_areas", cache_dir=options["cache_dir"], stdout=self.stdout, stderr=self.stderr)
        call_command("build_railways", cache_dir=options["cache_dir"], stdout=self.stdout, stderr=self.stderr)
        self.stdout.write(self.style.SUCCESS("Map data is up to date."))
