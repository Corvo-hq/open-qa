"""Run the recorded YAML and same-host Playwright timing phases in order."""

from pathlib import Path
import subprocess
import sys

phase = Path(__file__).with_name("phase-run.py")
for tool in ("replay", "playwright"):
    for repetition in (1, 2, 3):
        subprocess.run([sys.executable, str(phase), tool, str(repetition)], check=True)
