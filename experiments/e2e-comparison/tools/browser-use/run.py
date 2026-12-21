"""L3 Browser Use: hand the whole requirement to the agent; its own verdict is the oracle.

Run by harness/run.mjs, which starts a signed-in Chromium and passes its CDP URL.
Writes ctrf.json and usage.json into --out.
"""

import argparse
import asyncio
import json
import os
import time
from pathlib import Path

os.environ.setdefault("ANONYMIZED_TELEMETRY", "false")
os.environ.setdefault("BROWSER_USE_NO_UPDATE_CHECK", "1")

import yaml  # noqa: E402
from importlib.metadata import version  # noqa: E402
from pydantic import BaseModel  # noqa: E402
from browser_use import Agent, Browser, ChatOpenAI  # noqa: E402


class Verdict(BaseModel):
    passed: bool
    failed_step: int | None = None
    reason: str


def task_text(requirement: dict, base_url: str) -> str:
    steps = "\n".join(
        f"{i}. {s['action'].strip()}\n   Expected: {s['expectation'].strip()}"
        for i, s in enumerate(requirement["steps"], 1)
    )
    return (
        f"You are a QA tester checking the web app at {base_url}. You are already signed in and the "
        "app's start page is open in the current tab. Work only in this tab: do not open new tabs.\n"
        "Perform the steps below in order. After each step, check its expected result against "
        "what the page shows. Do not work around problems: if an expected result does not hold, "
        "stop and report passed=false with the step number and what you saw. Report passed=true "
        "only if every expected result held.\n\n"
        f"Test: {requirement['name']}\n{steps}"
    )


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--requirement", required=True)
    parser.add_argument("--cdp-url", required=True)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--max-steps", type=int, default=80)
    args = parser.parse_args()

    requirement = yaml.safe_load(Path(args.requirement).read_text())
    llm = ChatOpenAI(
        args.model,
        api_key=os.environ["OPENAI_API_KEY"],
        base_url=os.environ["OPENAI_BASE_URL"],
    )
    agent = Agent(
        task_text(requirement, args.base_url),
        llm=llm,
        browser=Browser(cdp_url=args.cdp_url),
        output_model_schema=Verdict,
        judge=False,  # the agent's own verdict is the oracle; no second LLM call
    )
    start = int(time.time() * 1000)
    result = await agent.run(max_steps=args.max_steps)
    stop = int(time.time() * 1000)

    verdict = getattr(result, "structured_output", None)
    if verdict is not None:
        passed, message = verdict.passed, verdict.reason
        if verdict.failed_step:
            message = f"step {verdict.failed_step}: {message}"
    else:
        passed = result.status == "completed" and result.success is True
        message = f"status={result.status} success={result.success} error={result.error}"

    status = "passed" if passed else "failed"
    if result.status in ("error", "timeout", "max_steps") and verdict is None:
        status = "other"  # the tool did not reach a verdict
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    ctrf = {
        "reportFormat": "CTRF",
        "specVersion": "0.3.0",
        "results": {
            "tool": {"name": "browser-use", "version": version("browser-use")},
            "summary": {
                "tests": 1,
                "passed": int(status == "passed"),
                "failed": int(status == "failed"),
                "skipped": 0,
                "pending": 0,
                "other": int(status == "other"),
                "start": start,
                "stop": stop,
            },
            "tests": [
                {
                    "name": requirement["name"],
                    "status": status,
                    "duration": stop - start,
                    "message": message,
                    "extra": {"agentStatus": result.status, "steps": result.steps},
                }
            ],
        },
    }
    (out / "ctrf.json").write_text(json.dumps(ctrf, indent=2))
    (out / "usage.json").write_text(json.dumps(dict(result.usage or {}), indent=2))
    print(f"browser-use {status}: {message}")


if __name__ == "__main__":
    asyncio.run(main())
