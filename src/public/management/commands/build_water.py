"""Work out the water that's too wide to ignore when measuring how far places are from a station.

Reads the zones' tiles that build_output_areas writes, which runs this too, and adds water.json
beside them (see map_data/water.py). Nothing is downloaded.

Usage:
    python manage.py build_water
"""

from django.core.management.base import BaseCommand, CommandError

from public.map_data.sources import DATA_DIR
from public.map_data.water import write_water


class Command(BaseCommand):
    help = "Work out the wide water between places and stations, from the output areas already built."

    def handle(self, *args, **options):
        if not (DATA_DIR / "oa" / "index.json").exists():
            raise CommandError("Build the output areas first: python manage.py build_output_areas")
        path = write_water(DATA_DIR / "oa")
        self.stdout.write(self.style.SUCCESS(f"Wrote {path} ({path.stat().st_size / 1024:.0f} KB)"))
