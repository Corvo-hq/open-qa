import { randomUUID } from "node:crypto";
import { link, readdir, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { publicId } from "../public-id";
import {
  trialGroupSchema,
  trialReceiptKey,
  trialReceiptSchema,
  type TrialAuditStore,
  type TrialGroup,
  type TrialReceipt,
} from "../trial-audit";
import {
  assertDirectory,
  assertRegularFile,
  atomicWrite,
  ensureDirectory,
  hasCode,
  lockName,
} from "./local-files";

export async function readAuditFile(path: string): Promise<unknown> {
  await assertRegularFile(path);
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

export async function appendAuditFile(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.pending`;
  const encoded = JSON.stringify(value);
  await atomicWrite(temporary, encoded + "\n");
  try {
    await link(temporary, path);
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
    if (!isDeepStrictEqual(await readAuditFile(path), JSON.parse(encoded)))
      throw new Error("Conflicting immutable audit record", { cause: error });
  } finally {
    await unlink(temporary);
  }
}

export class FileTrialAudit implements TrialAuditStore {
  private readonly directory;
  constructor(
    root: string,
    private readonly projectId: string
  ) {
    this.directory = resolve(root, "trial-history", publicId.parse(projectId));
  }

  async create(input: TrialGroup) {
    const group = trialGroupSchema.parse(input);
    if (group.projectId !== this.projectId) throw new Error("Trial project mismatch");
    const directory = join(this.directory, lockName(group.groupId));
    await ensureDirectory(this.directory);
    await ensureDirectory(directory);
    await appendAuditFile(join(directory, "group.json"), group);
  }

  async append(groupId: string, input: TrialReceipt) {
    const receipt = trialReceiptSchema.parse(input);
    const directory = join(this.directory, lockName(groupId));
    const group = await this.readGroup(directory);
    if (!group) throw new Error("Trial group not found");
    const key = trialReceiptKey(group, receipt);
    await appendAuditFile(join(directory, `receipt-${lockName(key)}.json`), receipt);
  }

  async list(flow?: string) {
    let entries: string[];
    try {
      await assertDirectory(this.directory);
      entries = await readdir(this.directory);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    }
    const groups = [];
    for (const entry of entries) {
      if (!/^[a-f0-9]{64}$/.test(entry)) continue;
      const group = await this.readGroup(join(this.directory, entry));
      if (group && (!flow || group.flow === flow)) groups.push(group);
    }
    return groups.sort((a, b) => b.startedAt - a.startedAt || a.groupId.localeCompare(b.groupId));
  }

  async get(groupId: string) {
    const directory = join(this.directory, lockName(groupId));
    const group = await this.readGroup(directory);
    if (!group) return;
    const receipts = [];
    for (const entry of await readdir(directory)) {
      if (!/^receipt-[a-f0-9]{64}\.json$/.test(entry)) continue;
      receipts.push(trialReceiptSchema.parse(await readAuditFile(join(directory, entry))));
    }
    return { group, receipts };
  }

  private async readGroup(directory: string) {
    try {
      await assertDirectory(directory);
      const group = trialGroupSchema.parse(await readAuditFile(join(directory, "group.json")));
      if (
        group.projectId !== this.projectId ||
        join(this.directory, lockName(group.groupId)) !== directory
      )
        throw new Error("Trial history identity mismatch");
      return group;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return undefined;
      throw error;
    }
  }
}
