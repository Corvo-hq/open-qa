#!/usr/bin/env node
import { CommanderError } from "commander";
import { createCli } from "./cli-program.ts";

try {
  await createCli().parseAsync();
} catch (error) {
  if (error instanceof CommanderError) process.exitCode = error.exitCode === 0 ? 0 : 2;
  else {
    console.error(error instanceof Error ? error.message : "QA command failed");
    process.exitCode = 2;
  }
}
