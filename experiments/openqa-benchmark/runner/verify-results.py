#!/usr/bin/env python3
"""Verify the published results against the per-run receipts and frozen scoring rule."""

import argparse
from collections import Counter
import json
from pathlib import Path

BENCHMARK = Path(__file__).resolve().parents[1]
EXPECTED = {
    "open-qa": (72, 24, 24, 0, 48, 0),
    "open-qa-replay": (108, 12, 36, 0, 70, 2),
    "playwright": (108, 36, 36, 0, 72, 0),
}
CATEGORIES = ("tp", "early", "fn", "tn", "fp", "error")
VERSIONS = {"original", "mutant", "benign"}


def load(path):
    return json.loads(path.read_text())


def category(version, observed, failed_step, bug_step):
    # Matches the frozen harness scorer, including the unknown-step convention.
    if observed == "error":
        return "error"
    if version != "mutant":
        return "tn" if observed == "pass" else "fp"
    if observed == "pass":
        return "fn"
    return "early" if failed_step and bug_step and failed_step < bug_step else "tp"


def counts(rows):
    return Counter(category(*row) for row in rows)


def headline(counter):
    tp, early, fn, tn, fp, errors = (counter[key] for key in CATEGORIES)
    return sum(counter.values()), tp, tp + early + fn, fp, tn + fp, errors


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def read_receipts(root):
    receipts = {}
    for path in sorted((root / "runs").glob("*/*/*/*/*/meta.json")):
        tool, app, scenario, version, rep, _ = path.relative_to(root / "runs").parts
        key = tool, f"{app}/{scenario}", version, int(rep)
        meta = load(path)
        require(key == (meta["tool"], meta["scenario"], meta["variant"], meta["rep"]),
                f"Receipt identity mismatch at {key}")
        require(meta["expected"] == ("fail" if version == "mutant" else "pass"),
                f"Unexpected fixture outcome at {key}")
        tests = load(path.with_name("ctrf.json"))["results"]["tests"]
        statuses = {test["status"] for test in tests}
        observed = "fail" if "failed" in statuses else "pass" if statuses == {"passed"} else "error"
        require(observed == meta["observed"], f"CTRF verdict mismatch at {key}")
        receipts[key] = (version, observed, meta.get("failedStep"), meta["bugStep"])
    return receipts


def verify(root):
    data = load(root / "openqa.json")
    receipts = read_receipts(root)
    rows = {}
    for row in data["runs"]:
        key = row["tool"], row["scenario"], row["version"], row["repetition"]
        require(key not in rows, f"Duplicate aggregate run at {key}")
        rows[key] = (row["version"], row["observed"], row["failed_step"], row["bug_step"])
    require(receipts.keys() == rows.keys(), "Receipt and aggregate run inventories differ")
    require(set(data["tools"]) == EXPECTED.keys(), "Unexpected tools in the aggregate")
    require({key[0] for key in receipts} == EXPECTED.keys(), "Unexpected tools in the receipts")
    for key, row in receipts.items():
        require(row == rows[key], f"Aggregate verdict or step mismatch at {key}")

    scenarios = {key[1] for key in receipts}
    require(len(scenarios) == 12, "Expected 12 scenarios")
    for tool, expected in EXPECTED.items():
        mine = {key: row for key, row in receipts.items() if key[0] == tool}
        rounds = range(1, expected[0] // 36 + 1)
        matrix = {(tool, scenario, version, rep)
                  for scenario in scenarios for version in VERSIONS for rep in rounds}
        require(mine.keys() == matrix, f"Incomplete test matrix for {tool}")
        computed = counts(mine.values())
        aggregate = data["tools"][tool]
        require(all(computed[key] == aggregate[key] for key in CATEGORIES),
                f"Aggregate confusion matrix mismatch for {tool}")
        runs, tp, bugs, fp, clean, errors = headline(computed)
        require(runs == aggregate["runs"] and headline(computed) == expected,
                f"Unexpected benchmark totals for {tool}: {headline(computed)}")
        print(f"{tool}: {runs} runs, detected {tp}/{bugs}, false alarms {fp}/{clean}, errors {errors}")

    print(f"Verified {len(receipts)} run receipts against CTRF and openqa.json.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("results", type=Path, nargs="?", default=BENCHMARK / "results")
    verify(parser.parse_args().results)
