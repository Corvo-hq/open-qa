import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProgramContext } from "@corvo/qa-engine";
import { runProgram } from "./program-runner";
import { createProgramScratch, removeProgramScratch } from "./program-scratch";

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock("./program-scratch", () => ({
  createProgramScratch: vi.fn(),
  removeProgramScratch: vi.fn(),
}));
const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
let directory: string;
const context = {
  signal: new AbortController().signal,
  expect: {},
  together: async () => [],
} as unknown as ProgramContext;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "program-startup-"));
  vi.mocked(createProgramScratch).mockResolvedValue(directory);
  vi.mocked(removeProgramScratch).mockImplementation(async () => {
    await rm(directory, { recursive: true, force: true });
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  await rm(directory, { recursive: true, force: true });
});

it.each(["20.20.0", "22.12.0"])(
  "rejects unsupported Node %s before allocating a worker",
  async (version) => {
    vi.stubGlobal("process", { ...process, versions: { ...process.versions, node: version } });
    await expect(runProgram("", context)).rejects.toThrow(
      `Program flows require Node.js 22.13 or newer; found ${version}`
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(createProgramScratch).not.toHaveBeenCalled();
  }
);

it("fails closed on non-Linux hosts", async () => {
  vi.stubGlobal("process", { ...process, platform: "darwin" });
  await expect(runProgram("", context)).rejects.toThrow("Program flows require Linux with seccomp");
  expect(spawn).not.toHaveBeenCalled();
});

it("reports a missing Python executable and still cleans scratch", async () => {
  vi.mocked(spawn).mockImplementationOnce((_file, _args, options) =>
    actual.spawn("/missing-python-test", [], options)
  );
  await expect(runProgram("", context)).rejects.toThrow(/Program worker could not start:.*ENOENT/);
  expect(removeProgramScratch).toHaveBeenCalledWith(directory);
});

it("includes bounded startup stderr and fails closed when the launcher cannot install restrictions", async () => {
  vi.mocked(spawn).mockImplementationOnce((_file, _args, options) =>
    actual.spawn(
      process.execPath,
      [
        "-e",
        'process.stderr.write("Program sandbox unavailable: seccomp denied " + "x".repeat(10000));',
      ],
      options
    )
  );
  const error: unknown = await runProgram("", context).catch((error: unknown) => error);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("Program sandbox unavailable: seccomp denied");
  expect((error as Error).message.length).toBeLessThan(2150);
  expect(removeProgramScratch).toHaveBeenCalledWith(directory);
});
