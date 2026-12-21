"use client";
import { useEffect, useState } from "react";
import {
  openaiApiKeyPresets,
  modelPresets,
  type ModelProvider,
} from "@corvo/qa-engine/model-settings";
import { Input } from "@/ui/components/input";
import { Button } from "@/ui/components/button";

interface Settings {
  provider: ModelProvider;
  auth: string;
  model?: string;
  masks: Record<ModelProvider, string | null>;
  writable: boolean;
  invalid?: boolean;
}
export function ModelForm({ projectId }: { projectId: string }) {
  const url = "/api/projects/" + encodeURIComponent(projectId) + "/model-settings";
  const [data, set] = useState<Settings>();
  const [status, message] = useState("");
  const [busy, saving] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch(url, { signal: controller.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error();
        set(await r.json());
      })
      .catch(() => {
        if (!controller.signal.aborted) message("Could not read model settings.");
      });
    return () => controller.abort();
  }, [url]);
  return (
    <section className="border-hairline mt-8 border-t pt-6">
      <h2 className="text-title-s mb-4 font-semibold">Local model defaults</h2>
      {data && (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const field = form.elements.namedItem("key") as HTMLInputElement;
            saving(true);
            try {
              const r = await fetch(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  provider: data.provider,
                  auth: data.auth,
                  model: data.model || undefined,
                  key: field.value || undefined,
                }),
              });
              if (!r.ok) {
                const body = await r.json();
                message(body.error ?? "Could not save model settings.");
                return;
              }
              field.value = "";
              set(await r.json());
              message("Saved local model defaults.");
            } catch {
              message("Could not save. Check the provider, model and key format.");
            } finally {
              saving(false);
            }
          }}
        >
          {data.invalid && <p>Invalid defaults in .env. Choose new defaults to repair them.</p>}
          {data.auth === "api-key" && !data.masks[data.provider] && (
            <p>Enter a key or supply it in the CLI environment before running.</p>
          )}
          <fieldset disabled={!data.writable || busy} className="grid max-w-lg gap-3">
            <div>
              <label htmlFor="qa-model-provider">Provider</label>
              <select
                id="qa-model-provider"
                value={data.provider}
                onChange={(e) =>
                  set({ ...data, provider: e.target.value as ModelProvider, model: "" })
                }
              >
                <option value="anthropic">Anthropic</option>
                <option value="openai">OpenAI</option>
              </select>
            </div>
            <div>
              <label htmlFor="qa-model-auth">Authentication</label>
              <select
                id="qa-model-auth"
                value={data.auth}
                onChange={(e) => set({ ...data, auth: e.target.value })}
              >
                <option value="subscription">Subscription login</option>
                <option value="api-key">API key</option>
              </select>
            </div>
            <label>
              Model{" "}
              <Input
                list="model-presets"
                value={data.model ?? ""}
                placeholder="Runtime default"
                onChange={(e) => set({ ...data, model: e.target.value })}
              />
            </label>
            <datalist id="model-presets">
              {(data.provider === "openai" && data.auth === "api-key"
                ? openaiApiKeyPresets
                : modelPresets[data.provider]
              ).map((id) => (
                <option key={id} value={id} />
              ))}
            </datalist>
            <label>
              API key{" "}
              <Input
                key={data.provider}
                type="password"
                name="key"
                autoComplete="new-password"
                placeholder={data.masks[data.provider] ?? "No key in project .env"}
              />
            </label>
            {data.writable && <Button type="submit">Save model settings</Button>}
          </fieldset>
          {!data.writable && <p>Open Studio with --allow-run to edit local defaults.</p>}
        </form>
      )}
      <p role="status">{status}</p>
    </section>
  );
}
