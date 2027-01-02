"""The map's scripts, those parts that don't need the map: runs the tests in js/ with Node.js."""

import re
import shutil
import subprocess
from pathlib import Path
from unittest import skipUnless

from django.test import SimpleTestCase

NODE = shutil.which("node")
OLDEST_NODE = (22, 7)  # the first to read the scripts as modules without being told


def node_version():
    """Node's version as (major, minor), or (0, 0) if it isn't installed."""
    if not NODE:
        return 0, 0
    found = re.match(r"v(\d+)\.(\d+)", subprocess.run([NODE, "--version"], capture_output=True, text=True).stdout)
    return tuple(map(int, found.groups())) if found else (0, 0)


class ScriptTests(SimpleTestCase):
    @skipUnless(node_version() >= OLDEST_NODE, "needs Node.js {}.{} or newer".format(*OLDEST_NODE))
    def test_scripts(self):
        tests = sorted(str(path) for path in (Path(__file__).parent / "js").glob("*.test.mjs"))
        self.assertTrue(tests)
        ran = subprocess.run([NODE, "--test", *tests], capture_output=True, text=True, encoding="utf-8", timeout=120)
        self.assertEqual(ran.returncode, 0, ran.stdout + ran.stderr)
