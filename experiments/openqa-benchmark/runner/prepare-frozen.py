"""Build isolated lane roots and a disposable overlay of the public harness."""

import argparse
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile

import yaml

RUNNER = Path(__file__).resolve().parent
SUITE = Path("experiments/openqa-benchmark")
APPS = {"bookstack": 8100, "invoiceninja": 8200}
HARNESS = "d2513219126d04a7ded37258d19bed3a9de37636"
RUNTIME_TREE = "f074aee08dda9d1b47ce2d3710bcc2453acbf422"


def git(repo, *args):
    return subprocess.check_output(["git", "-C", repo, *args])


def archive(repo, revision, path, target):
    with tarfile.open(fileobj=BytesIO(git(repo, "archive", revision, str(path)))) as tar:
        tar.extractall(target, filter="data")


def freeze(repo, revision, runtime, work):
    manifest = {}
    for line in (RUNNER / "flow-sha256.txt").read_text().splitlines():
        digest, name = line.split()
        blob = git(repo, "show", f"{revision}:{SUITE / name}")
        if sha256(blob).hexdigest() != digest:
            raise SystemExit(f"Unexpected flow SHA-256 for {name}")
        manifest[name] = digest

    definitions = [
        str(SUITE / item) for item in (
            "bookstack", "invoiceninja", "yaml", "config.yaml", "hooks",
            "package.json", "tsconfig.json",
        )
    ]
    for app, port in APPS.items():
        for lane in (0, 1):
            for mode in ("agent", "replay"):
                dest = work / "frozen" / revision / f"{app}-{lane}" / mode
                root = dest / SUITE
                dest.mkdir(parents=True)
                with tarfile.open(fileobj=BytesIO(git(repo, "archive", revision, *definitions))) as tar:
                    tar.extractall(dest, filter="data")
                for name, source in {
                    "apps": runtime / "apps",
                    "packages": runtime / "packages",
                    "node_modules": runtime / "apps/qa/node_modules",
                }.items():
                    (dest / name).symlink_to(source, target_is_directory=True)
                config = root / "config.yaml"
                data = yaml.safe_load(config.read_text())
                data["targets"][app]["url"] = f"http://localhost:{port + lane}"
                config.write_text(yaml.safe_dump(data, sort_keys=False))

                directory = root / "yaml" / app if mode == "replay" else root / app
                flows = {}
                for flow in sorted(directory.glob("*.flow.*")):
                    rel = flow.relative_to(root).as_posix()
                    if mode == "replay":
                        definition = yaml.safe_load(flow.read_text())
                        if definition.get("heal") not in (None, "review"):
                            raise SystemExit(f"Unexpected heal override in {rel}")
                    if sha256(flow.read_bytes()).hexdigest() != manifest[rel]:
                        raise SystemExit(f"Frozen flow changed at {rel}")
                    scenario = f"{app}/{flow.name.split('.')[0]}"
                    flows[scenario] = {"path": rel, "sha256": manifest[rel]}
                if len(flows) != 6:
                    raise SystemExit(f"Expected six frozen flows for {app}/{mode}")
                plan = {"flowSha": revision, "lanes": {f"{app}-{lane}": {
                    "root": str(root), "flows": flows,
                }}}
                (dest / "plan.json").write_text(json.dumps(plan, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("publication_repo", type=Path)
    parser.add_argument("runtime_repo", type=Path)
    parser.add_argument("--revision", default="HEAD")
    args = parser.parse_args()
    work = Path(os.environ["OQA_WORKDIR"]).resolve()
    repo = args.publication_repo.resolve()
    runtime = args.runtime_repo.resolve()
    tree = git(runtime, "rev-parse", "HEAD^{tree}").decode().strip()
    if tree != RUNTIME_TREE:
        raise SystemExit(f"Expected runtime tree {RUNTIME_TREE}, found {tree}")
    if git(runtime, "status", "--porcelain", "--untracked-files=no"):
        raise SystemExit("The runtime worktree has modified tracked files")
    if work.exists() and any(work.iterdir()):
        raise SystemExit("Use an empty directory for OQA_WORKDIR")
    work.mkdir(mode=0o700, parents=True, exist_ok=True)
    revision = git(repo, "rev-parse", "--verify", f"{args.revision}^{{commit}}").decode().strip()
    freeze(repo, revision, runtime, work)
    archive(repo, HARNESS, Path("experiments/e2e-comparison"), work)
    harness = work / "owen"
    (work / "experiments/e2e-comparison").rename(harness)
    (work / "experiments").rmdir()
    for path in (RUNNER / "harness").glob("*.mjs"):
        shutil.copyfile(path, harness / "harness" / path.name)
    for folder in ("audits", "author", "reservations", "tmp"):
        (work / folder).mkdir()
    (work / "prepared.json").write_text(json.dumps({"revision": revision, "runtime": str(runtime)}))
    print(harness)


if __name__ == "__main__":
    main()
