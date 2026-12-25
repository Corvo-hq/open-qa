"""Launch the patched open-qa CLI adapter with process-local model credentials."""

import json
import os
from pathlib import Path
import sys

work = Path(os.environ["OQA_WORKDIR"]).resolve()
runner = Path(__file__).resolve().parent
runtime_repo = Path(json.loads((work / "prepared.json").read_text())["runtime"])
root, flow, state, runtime, mode, out = sys.argv[1:]
env = {name: os.environ[name] for name in (
    "PATH", "HOME", "TZ", "LANG", "LC_ALL", "USER", "XDG_RUNTIME_DIR",
    "PLAYWRIGHT_BROWSERS_PATH",
) if name in os.environ}
env.update(
    OQA_WORKDIR=str(work),
    BENCH_STORAGE_STATE=state,
    TMPDIR=str(work / "tmp"),
    OPENAI_API_KEY=os.environ["OPENAI_API_KEY"],
    OPENAI_BASE_URL=os.environ["OPENAI_URL"].rstrip("/"),
)
command = [
    "node", "--import", str(runtime_repo / "apps/qa/node_modules/tsx/dist/loader.mjs"),
    str(runner / "active-openqa.mjs"), str(runtime_repo), root, flow, state, runtime, mode, out,
]
os.execvpe("node", command, env)
