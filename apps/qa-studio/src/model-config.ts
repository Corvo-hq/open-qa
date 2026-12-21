import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { once } from "node:events";
import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual, parseEnv } from "node:util";
import { z } from "zod";
import {
  type ModelSettings,
  modelMatchesProvider,
  modelSettingsSchema,
  validateModel,
} from "@corvo/qa-engine/model-settings";
import { assertDirectory, readSafeFile } from "./files.mjs";

const settings = modelSettingsSchema
  .omit({ keyEnv: true })
  .required({ provider: true, auth: true });
const update = settings.extend({ key: z.string().min(12).max(512).optional() });
async function read(root: string): Promise<string> {
  try {
    return await readSafeFile(root, ".env");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}
export async function modelSummary(root: string, project?: ModelSettings) {
  const env = parseEnv(await read(root));
  const parsed = settings.safeParse({
    provider: env.QA_MODEL_PROVIDER || "anthropic",
    auth: env.QA_MODEL_AUTH || "subscription",
    model: env.QA_MODEL_ID || undefined,
  });
  const provider = project?.provider ?? parsed.data?.provider ?? "anthropic";
  const model =
    project?.model ??
    (!env.QA_MODEL_PROVIDER || provider === parsed.data?.provider ? parsed.data?.model : undefined);
  const invalid =
    !parsed.success ||
    (!!model && (!!env.QA_MODEL_PROVIDER || !!project) && !modelMatchesProvider(provider, model));
  const mask = (key?: string) =>
    !key ? null : key.length < 12 ? "Configured" : "…" + key.slice(-4);
  return {
    ...(!invalid && parsed.success
      ? { provider, auth: project?.auth ?? parsed.data.auth, model }
      : { provider: "anthropic", auth: "subscription", model: undefined, invalid: true }),
    masks: { anthropic: mask(env.ANTHROPIC_API_KEY), openai: mask(env.OPENAI_API_KEY) },
  };
}

// Consume complete assignments, including multiline quoted values. Refuse unknown
// syntax before replacing the file. Only replace the value span of owned names.
function edit(source: string, fields: Record<string, string>) {
  const seen = new Set<string>();
  const records =
    /([ \t]*(?:export[ \t]+)?([A-Za-z_][\w]*)[ \t]*=[ \t]*)("[^"]*"|'[^']*'|[^#\r\n]*?)([ \t]*(?:#[^\r\n]*)?(?:\r?\n|$))|[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/gy;
  let result = "";
  while (records.lastIndex < source.length) {
    const m = records.exec(source);
    if (!m || !m[0]) throw new Error("Unsupported dotenv syntax");
    if (m[2] && Object.hasOwn(fields, m[2])) {
      result += m[1] + fields[m[2]] + m[4];
      seen.add(m[2]);
    } else result += m[0];
  }
  const nl = source.includes("\r\n") ? "\r\n" : "\n";
  for (const [name, value] of Object.entries(fields))
    if (!seen.has(name)) {
      if (result && !result.endsWith("\n")) result += nl;
      result += name + "=" + value + nl;
    }
  return result;
}
export class ModelSettingsError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}
export async function saveModelConfig(root: string, input: unknown) {
  const parsed = update.safeParse(input);
  if (!parsed.success)
    throw new ModelSettingsError(
      "Invalid provider, authentication, model identifier or key format."
    );
  const { provider, auth, model, key } = parsed.data;
  try {
    validateModel(provider, model);
  } catch {
    throw new ModelSettingsError("Model does not match the selected provider.");
  }
  if (key && !(provider === "anthropic" ? /^sk-ant-api[\w-]+$/ : /^sk-(?!ant-)[\w-]+$/).test(key))
    throw new ModelSettingsError("Key format does not match provider.");
  await assertDirectory(root);
  const path = join(root, ".env");
  // Linux flock holds the directory inode until our descriptor closes, including on process exit.
  const lock = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const temp = path + ".open-qa.pending";
  try {
    const child = spawn("flock", ["-n", "-E", "75", "3"], {
      stdio: ["ignore", "ignore", "ignore", lock.fd],
      env: { PATH: "/usr/bin:/bin", NODE_ENV: "production" },
    });
    const [code] = await once(child, "exit").catch(() => {
      throw new ModelSettingsError(
        "Cannot start flock. Install util-linux with flock in /usr/bin or /bin.",
        503
      );
    });
    if (code === 75)
      throw new ModelSettingsError("Another project write is in progress. Try again.", 409);
    if (code !== 0) throw new Error("Could not lock project directory");
    // Only the lock holder may recover the previous interrupted write.
    await rm(temp, { force: true });
    try {
      const source = await read(root);
      const fields = {
        QA_MODEL_PROVIDER: provider,
        QA_MODEL_AUTH: auth,
        QA_MODEL_ID: model ?? "",
        ...(key && { [provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"]: key }),
      };
      const content = edit(source, fields);
      if (Buffer.byteLength(content) > 65536) throw new Error("Environment file too large");
      if (!isDeepStrictEqual({ ...parseEnv(content) }, { ...parseEnv(source), ...fields }))
        throw new Error("Unsupported dotenv syntax");
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(content);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, path);
      return await modelSummary(root);
    } finally {
      await rm(temp, { force: true });
    }
  } finally {
    await lock.close();
  }
}
