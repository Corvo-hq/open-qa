"use client";
import { useId } from "react";
import type { Setting } from "./catalog-types";

export function Choice({
  label,
  value,
  options,
  onChange,
  all = "All",
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
  all?: string;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-caption text-fg-2">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="border-control-border bg-surface-2 text-body text-fg min-h-8 max-w-full min-w-0 rounded-md border px-2 max-md:min-h-11 max-md:text-title-s"
      >
        <option value="">{all}</option>
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    </div>
  );
}

export function EffectiveSettings({ settings }: { settings: Setting[] }) {
  return (
    <dl className="divide-hairline divide-y">
      {settings.map((setting) => (
        <div
          key={setting.label}
          className="grid gap-1 py-3 md:grid-cols-[160px_minmax(0,1fr)] md:gap-x-4"
        >
          <dt className="text-small text-fg-2">{setting.label}</dt>
          <dd className="text-body min-w-0 wrap-anywhere">
            <p>{setting.value}</p>
            <details className="text-caption text-fg-2 mt-1">
              <summary className="w-fit cursor-pointer">
                Source<span className="sr-only"> for {setting.label}</span>
              </summary>
              <p className="mt-1 wrap-anywhere">{setting.source}</p>
            </details>
          </dd>
        </div>
      ))}
    </dl>
  );
}
