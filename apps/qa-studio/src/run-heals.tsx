"use client";
import { useState } from "react";
import { modelAccessLabel } from "@corvo/qa-inspect";
import { ScreenshotMaskWarning } from "./screenshot-mask-warning";
import { QA_STATUS } from "@corvo/qa-inspect/vocabulary";
import type { RunDetail } from "./run-types";
export function Shot({
  src,
  label,
  recorded,
  masked,
}: {
  src: string;
  label: string;
  recorded: boolean;
  masked?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  return (
    <figure className="min-w-0 space-y-2">
      <figcaption className="text-small text-fg-2">
        {label}
        <ScreenshotMaskWarning recorded={recorded} masked={masked} />
      </figcaption>
      {!recorded || failed ? (
        <p className="text-small text-fg-2 border-hairline rounded-lg border p-4">
          {recorded ? "Screenshot unavailable." : "Not recorded"}
        </p>
      ) : (
        // Local authenticated artifacts must not pass through Next's public image optimizer.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt={label}
          loading="lazy"
          ref={(image) => {
            // A local response can fail before React hydrates the server-rendered image.
            if (image?.complete && image.naturalWidth === 0) setFailed(true);
          }}
          onError={() => setFailed(true)}
          className="border-hairline w-full rounded-lg border"
        />
      )}
    </figure>
  );
}
export function RunHeals({ heals, base }: { heals: RunDetail["heals"]; base: string }) {
  if (!heals.length) return null;
  return (
    <section aria-labelledby="heals-title" className="space-y-4">
      <h2 id="heals-title" className="text-title-s font-semibold">
        Self-heal
      </h2>
      {heals.map((heal) => (
        <article key={heal.seq} className="border-hairline space-y-4 rounded-lg border p-4">
          <div className="space-y-1 wrap-anywhere">
            <h3 className="text-body font-medium">
              {heal.step}
              <span className="ml-4">{QA_STATUS[heal.outcome].word}</span>
            </h3>
            <div className="text-small text-fg-2 flex flex-wrap gap-x-4 gap-y-1">
              <span>Actor {heal.actor}</span>
              <span>Mode {heal.mode}</span>
              <span>Source v{heal.sourceVersion}</span>
              <span>
                Cache {heal.cache}
                {heal.version ? ` v${heal.version}` : ""}
              </span>
            </div>
            {heal.cacheId && <p className="text-caption text-fg-3">{heal.cacheId}</p>}
          </div>
          <dl className="text-small grid gap-3 sm:grid-cols-3">
            <div>
              <dt className="text-fg-2">Heal runtime</dt>
              <dd>{heal.runtime ?? "Not recorded"}</dd>
            </div>
            <div className="min-w-0 wrap-anywhere">
              <dt className="text-fg-2">Heal model</dt>
              <dd>{heal.model ?? "Not recorded"}</dd>
            </div>
            <div>
              <dt className="text-fg-2">Heal access</dt>
              <dd>{modelAccessLabel(heal.modelAccess)}</dd>
            </div>
          </dl>
          <div className="grid gap-4 sm:grid-cols-2">
            <Shot
              src={`${base}/shot?seq=${heal.seq}&side=before`}
              label={`Before healing: ${heal.step}`}
              masked={heal.beforeShotMasked}
              recorded={heal.before}
            />
            <Shot
              src={`${base}/shot?seq=${heal.seq}&side=after`}
              label={`After healing: ${heal.step}`}
              masked={heal.shotMasked}
              recorded={heal.after}
            />
          </div>
        </article>
      ))}
    </section>
  );
}
