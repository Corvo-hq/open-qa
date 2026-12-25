"""Run one benchmark phase on the separately prepared local SUT lanes."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import fcntl
import json
import os
from pathlib import Path
import subprocess

RUNNER = Path(__file__).resolve().parent
APPS = ("bookstack", "invoiceninja")
TOOLS = {
    "agent": "open-qa",
    "record": "open-qa-recording",
    "replay": "open-qa-replay",
    "playwright": "playwright",
    "browser-use": "browser-use",
    "browser-use-retry": "browser-use",
}


def run_batch(work, action, rep, app, lane, scenarios=()):
    env = {**os.environ, "OQA_RUNNER": str(RUNNER), "TMPDIR": str(work / "tmp")}
    args = ["node", "harness/run.mjs", "--tool", TOOLS[action],
            "--rep-start", str(rep), "--reps", str(rep), "--lane-start", str(lane)]
    args += ["--variant", "original" if action in ("record", "browser-use", "browser-use-retry") else "all"]
    if action in ("agent", "record", "replay"):
        revision = json.loads((work / "prepared.json").read_text())["revision"]
        mode = "agent" if action == "agent" else "replay"
        plan_file = work / "frozen" / revision / f"{app}-{lane}" / mode / "plan.json"
        plan = json.loads(plan_file.read_text())
        env["OPEN_QA_PLAN"] = str(plan_file)
        scenarios = sorted(plan["lanes"][f"{app}-{lane}"]["flows"])
        if action in ("record", "replay"):
            scenarios = scenarios[lane::2]
        if action == "record":
            env["OQA_RUNS"] = str(work / "recordings/runs")
    elif action.startswith("browser-use"):
        subdir = "retries" if action == "browser-use-retry" else "runs"
        env["OQA_RUNS"] = str(work / "browser-use-timing" / subdir)
    args += [arg for scenario in scenarios for arg in ("--scenario", scenario)]
    subprocess.run(args, env=env, cwd=work / "owen", check=True)


def scenarios_for(work, action, app):
    if action == "browser-use-retry":
        paths = (work / "browser-use-timing/runs/browser-use" / app).glob("*/original/1/meta.json")
        retry = []
        for path in sorted(paths):
            meta = json.loads(path.read_text())
            if meta["observed"] == "error" and (meta.get("usage") or {}).get("requests") == 0:
                tests = json.loads(path.with_name("ctrf.json").read_text())["results"]["tests"]
                if tests and "socket path" in tests[0].get("message", ""):
                    retry.append(meta["scenario"])
        return retry
    import yaml

    config = yaml.safe_load((work / "owen/scenarios.yaml").read_text())
    return [entry["id"] for entry in config["scenarios"] if entry["id"].startswith(app + "/")]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=TOOLS)
    parser.add_argument("rep", type=int, choices=(1, 2, 3), nargs="?", default=1)
    args = parser.parse_args()
    work = Path(os.environ["OQA_WORKDIR"]).resolve()
    action, rep = args.action, args.rep
    if (action in ("record", "browser-use", "browser-use-retry") and rep != 1) or (action == "agent" and rep > 2):
        parser.error("That phase/repetition is outside the published run schedule")

    with (work / "phase.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == "replay" and len(list((work / "recordings/cache").glob("*/*/capture.json"))) != 12:
            raise SystemExit("Finish recording all 12 scenarios before replay")
        # Same-app replay lanes run sequentially. The two apps can run in parallel.
        with ThreadPoolExecutor(max_workers=2) as pool:
            if action in ("record", "replay"):
                for lane in (1, 0):
                    jobs = [pool.submit(run_batch, work, action, rep, app, lane) for app in APPS]
                    for job in jobs:
                        job.result()
            else:
                lane = 0 if action == "agent" else 1
                batches = [(app, scenarios_for(work, action, app)) for app in APPS]
                jobs = [pool.submit(run_batch, work, action, rep, app, lane, scenarios)
                        for app, scenarios in batches if scenarios]
                for job in jobs:
                    job.result()

        if action == "record":
            root, expected = work / "recordings/runs", 12
        elif action.startswith("browser-use"):
            root = work / "browser-use-timing" / ("retries" if action.endswith("-retry") else "runs")
            expected = sum(len(scenarios) for _, scenarios in batches)
        else:
            root, expected = work / "owen/results/runs", 36
        completed = len(list((root / TOOLS[action]).glob(f"*/*/*/{rep}/meta.json")))
        if completed != expected:
            raise SystemExit(f"Preserved partial phase with {completed}/{expected} receipts")


if __name__ == "__main__":
    main()
