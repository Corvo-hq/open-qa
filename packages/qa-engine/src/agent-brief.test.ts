import { describe, expect, it } from "vitest";
import { buildAgentSystem, buildStepInstruction } from "./agent-brief";

const plan = { name: "訪客看 changelog", story: "身為訪客，我想知道 Sample app 最近改了什麼。\n" };
const qaMd = "# Sample app\nSample app 是事故調查助手。";

describe("buildAgentSystem", () => {
  it("combines the QA role, qa.md, story and actor in a fixed order", () => {
    const system = buildAgentSystem({
      plan,
      lane: { actor: "visitor", spec: { role: "還沒註冊的訪客" } },
      qaMd,
    });
    const order = [
      "You are a QA tester.",
      "## Product context\n\n# Sample app\nSample app 是事故調查助手。",
      "## Flow: 訪客看 changelog\n\n身為訪客，我想知道 Sample app 最近改了什麼。",
      "## You\n\nvisitor: 還沒註冊的訪客",
    ].map((part) => system.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(system).not.toContain("## Persona");
  });

  it("uses persona text when available and the name otherwise", () => {
    const lane = { actor: "visitor", spec: { persona: "impatient" } };
    expect(
      buildAgentSystem({ plan, lane, qaMd, personas: { impatient: "會連按按鈕。" } })
    ).toContain("## Persona\n\n會連按按鈕。");
    expect(buildAgentSystem({ plan, lane, qaMd })).toContain("## Persona\n\nimpatient");
  });

  it("is deterministic", () => {
    const input = { plan, lane: { actor: "visitor", spec: {} }, qaMd };
    expect(buildAgentSystem(input)).toBe(buildAgentSystem(structuredClone(input)));
  });
});

describe("buildStepInstruction", () => {
  it("gives only the current step", () => {
    expect(buildStepInstruction({ id: "step-1", do: "從首頁找到 changelog" })).toBe(
      "Step step-1:\n從首頁找到 changelog"
    );
  });

  it("asks the agent to save the step's values on the blackboard", () => {
    expect(
      buildStepInstruction({ id: "code", do: "產生綁定碼", save: { bind_code: "畫面上的綁定碼" } })
    ).toBe(
      "Step code:\n產生綁定碼\nBefore you finish, save these values with vars_set, one call per name:\n- bind_code: 畫面上的綁定碼"
    );
  });

  it("rejects a step without an instruction", () => {
    expect(() => buildStepInstruction({ id: "check" })).toThrow(
      "Step check has no instruction for the agent"
    );
  });
});
