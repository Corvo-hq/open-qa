// L2 Midscene: each natural-language step becomes aiAct(action) then aiAssert(expectation).
// The test text is the requirement itself, so authoring is a mechanical translation.
import { test as base } from "@playwright/test";
import { PlaywrightAiFixture, type PlayWrightAiFixtureType } from "@midscene/web/playwright";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const test = base.extend<PlayWrightAiFixtureType>(PlaywrightAiFixture({ waitForNetworkIdleTimeout: 2000 }));
const file = process.env.REQUIREMENT_FILE!;
const requirement = parse(readFileSync(file, "utf8")) as {
  name: string;
  steps: { action: string; expectation: string }[];
};

test(requirement.name, async ({ page, agentForPage }) => {
  await page.goto("/");
  const agent = await agentForPage(page);
  try {
    for (const [i, step] of requirement.steps.entries()) {
      await test.step(`${i + 1}. ${step.action.trim()}`, async () => {
        await agent.aiAct(step.action.trim());
        await agent.aiAssert(step.expectation.trim(), `Step ${i + 1} expectation failed`);
      });
    }
  } finally {
    if (process.env.CTRF_DIR)
      writeFileSync(join(process.env.CTRF_DIR, "usage.json"), JSON.stringify(agent.metrics, null, 2));
  }
});
