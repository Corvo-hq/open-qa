import { appendFile, copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

/**
 * Deterministic fake run: independent browser clocks, navigation, scroll and sparse cursors.
 * `extras.fifth` adds a fifth view (carol.web) and an after screenshot to every action, so focus
 * mode shows the other views as screenshots instead of live previews. `extras.unrecorded` names a
 * view that was open and acted on but never recorded.
 *
 * `extras.clock` is what the run says about its stage's clock; without it, it is an old run.
 * `extras.late` places the last frames of every view that much after they arrived, and
 * `extras.missing` are gaps in every recording. `extras.live` is a run that has not finished, and
 * `extras.unread` one whose recordings nobody can read yet: see `commitEvent` and `showRecordings`.
 * `extras.bounds` gives the times to log for a view's opening and closing (null: still open), and
 * `extras.end` the run's end.
 */
export async function multiViewFixture(root, id = "multi", extras = {}) {
  const directory = join(root, "runs", id),
    stage = join(directory, extras.unread ? UNREAD : "stage");
  await mkdir(join(stage, "assets"), { recursive: true });
  if (extras.fifth) {
    await mkdir(join(stage, "shots"), { recursive: true });
    await copyFile(
      new URL("./demo-assets/after.png", import.meta.url),
      join(stage, "shots/after.png")
    );
  }
  await writeFile(join(stage, "assets/index.json"), "{}");
  const events = [
    {
      kind: "run_phase",
      by: "conductor",
      t: 0,
      phase: "queued",
      runtime: "codex",
      modelAccess: "login",
    },
    ...(extras.clock ? [{ kind: "stage_clock", by: "conductor", t: 0, clock: extras.clock }] : []),
  ];
  const anchors = [],
    views = [];
  const descriptors = [
    { view: "alice.web", actor: "alice", type: "page", start: 50, offset: 0, base: 100000 },
    {
      view: "alice.email",
      actor: "alice",
      type: "rendered",
      start: 600,
      offset: 170,
      base: 900000,
    },
    { view: "bob.web", actor: "bob", type: "page", start: 1000, offset: 310, base: 500000 },
    ...(extras.fifth
      ? [
          {
            view: "carol.web",
            actor: "carol",
            type: "page",
            start: 1200,
            offset: 400,
            base: 700000,
          },
        ]
      : []),
    { view: "observer", actor: null, type: "page", start: 1500, offset: 500, base: 1200000 },
  ];
  const text = (id, textContent) => ({ id, type: 3, textContent });
  const element = (id, tagName, attributes = {}, childNodes = []) => ({
    id,
    type: 2,
    tagName,
    attributes,
    childNodes,
  });
  for (const d of descriptors) {
    const dir = join(stage, "views", d.view);
    await mkdir(dir, { recursive: true });
    const end = d.actor ? 30000 : 24000;
    const { opened, closed } = extras.bounds?.(d, end) ?? {
      opened: d.start - 20,
      closed: d.actor ? null : end,
    };
    if (d.actor)
      events.push({
        kind: "view_opened",
        by: "conductor",
        t: opened,
        actor: d.actor,
        view: d.view,
        type: d.type,
        url: "https://fixture.invalid/clock",
      });
    const anchor = {
      kind: "record_started",
      by: "conductor",
      t: d.start,
      view: d.view,
      format: "rrweb",
      index: `views/${d.view}/index.json`,
    };
    events.push(anchor);
    anchors.push({ ...anchor, t: d.start - d.offset });
    const index = { schemaVersion: 1, view: d.view, calibrations: [], checkpoints: [], blocks: [] };
    let seq = 0,
      chunk = 0;
    for (let cp = d.start; cp < end; cp += 5000) {
      const base = cp < 15000 ? d.base + cp : d.base - 70000 + cp;
      const doc = cp < 15000 ? "before" : "after";
      const late = cp + 5000 >= end ? (extras.late ?? 0) : 0;
      index.calibrations.push({
        document: doc,
        seq: seq + 1,
        browserTime: base,
        t: cp - d.offset + late,
      });
      const row = (t, type, data) => ({
        seq: ++seq,
        t: t - d.offset,
        view: d.view,
        event: { type, timestamp: base + t - cp, data },
      });
      const scroll = cp >= 10000 ? 320 : 0;
      const snapshots = [
        row(cp, 4, { href: "https://fixture.invalid/clock", width: 800, height: 460 }),
        row(cp + 1, 2, {
          initialOffset: { top: extras.pageScroll && chunk > 0 ? 100 : 0, left: 0 },
          node: {
            type: 0,
            id: 1,
            childNodes: [
              element(2, "html", {}, [
                element(3, "head", {}, [
                  element(4, "style", {}, [
                    text(
                      5,
                      "body{margin:0;padding:28px;font:18px system-ui;background:#f4f5f7;color:#20242a}h1{font-size:28px}#clock{font:42px monospace}#scroll{height:120px;overflow:auto;border:1px solid #aaa;border-radius:8px;padding:12px;background:white}"
                    ),
                  ]),
                ]),
                element(6, "body", extras.pageScroll ? { style: "min-height:1000px" } : {}, [
                  element(7, "h1", {}, [text(8, d.view)]),
                  element(9, "p", {}, [text(10, "Run clock")]),
                  element(11, "output", { id: "clock" }, [text(12, String(cp))]),
                  element(13, "div", { id: "scroll", rr_scrollTop: scroll }, [
                    element(14, "div", { style: "height:700px" }, [
                      text(15, "Recorded scroll region"),
                    ]),
                  ]),
                  element(16, "script", {}, [
                    text(17, 'window.pwned=true;top.location="https://escape.invalid"'),
                  ]),
                  element(18, "img", {
                    src: "https://exfil.invalid/private",
                    alt: "",
                    onerror: "window.pwned=true",
                  }),
                ]),
              ]),
            ],
          },
        }),
      ];
      const checkpoint = {
        meta: { block: `${String(chunk + 1).padStart(6, "0")}.ndjson.gz`, seq: snapshots[0].seq },
        snapshot: {
          block: `${String(chunk + 1).padStart(6, "0")}.ndjson.gz`,
          seq: snapshots[1].seq,
        },
      };
      index.checkpoints.push(checkpoint);
      const updates = [];
      for (let t = cp + 50; t < Math.min(cp + 5000, end); t += 50) {
        updates.push(
          row(t, 3, {
            source: 0,
            texts: [{ id: 12, value: String(t) }],
            attributes: [],
            adds: [],
            removes: [],
          })
        );
        if (d.view === "alice.web" && (t - cp) % 500 === 0)
          updates.push(
            row(t, 3, {
              source: 1,
              positions: [{ x: 80 + (t % 2000) / 10, y: 160, id: 11, timeOffset: 0 }],
            })
          );
        if (extras.pageScroll && t === d.start + 1000)
          updates.push(row(t, 3, { source: 3, id: 1, x: 0, y: 120 }));
        if (t === d.start + 10050) updates.push(row(t, 3, { source: 3, id: 13, x: 0, y: 320 }));
      }
      for (const rows of [snapshots, updates]) {
        const raw = Buffer.from(rows.map((r) => JSON.stringify(r)).join("\n") + "\n"),
          bytes = gzipSync(raw),
          path = `${String(++chunk).padStart(6, "0")}.ndjson.gz`;
        await writeFile(join(dir, path), bytes);
        index.blocks.push({
          path,
          bytes: bytes.length,
          rawBytes: raw.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          seq: { first: rows[0].seq, last: rows.at(-1).seq },
          t: { first: rows[0].t, last: rows.at(-1).t },
          timestamp: { first: rows[0].event.timestamp, last: rows.at(-1).event.timestamp },
          checkpoint,
        });
      }
    }
    await writeFile(join(dir, "index.json"), JSON.stringify(index));
    if (d.view !== extras.unrecorded)
      views.push({
        view: d.view,
        index: `views/${d.view}/index.json`,
        browser: "chromium",
        viewport: { width: 800, height: 460 },
        segments: [
          {
            document: "before",
            firstSeq: 1,
            lastSeq: seq,
            missing: extras.missing ?? [],
          },
        ],
      });
    if (closed !== null)
      events.push({ kind: "view_closed", by: "conductor", t: closed, view: d.view });
    if (d.actor)
      for (const [t, x] of [
        [2000, 80],
        [4000, 280],
        [6000, 160],
      ])
        events.push({
          kind: "action",
          by: "agent",
          actor: d.actor,
          view: d.view,
          t,
          tool: "web_click",
          args: {},
          ok: true,
          ms: 0,
          ...(extras.fifth && { shot: "shots/after.png", ...(d.actor !== "carol" && { shotMasked: d.actor === "alice" }) }),
          target:
            d.actor === "bob"
              ? {
                  layer: "pixel",
                  x: x * 2,
                  y: 360,
                  viewport: { width: 800, height: 460 },
                  image: { width: 1600, height: 920 },
                  path: [],
                }
              : { layer: "semantic", point: { x, y: 180 } },
        });
  }
  events.push(
    { kind: "step_started", by: "conductor", actor: "alice", step: "review-order", t: 1800 },
    { kind: "step_started", by: "conductor", actor: "bob", step: "confirm-delivery", t: 1900 },
    // Parallel narration: each actor's words belong to that actor's view and step.
    ...[
      ["alice", "review-order", 2500, "Alice checks the order total."],
      ["bob", "confirm-delivery", 3000, "Bob looks for the delivery note."],
    ].map(([actor, step, t, text]) => ({ kind: "agent_text", by: "agent", actor, step, t, text })),
    {
      kind: "expect_result",
      by: "conductor",
      actor: "bob",
      step: "confirm-delivery",
      view: "bob.web",
      t: 18100,
      condition: { type: "web.visible", text: "Delivered" },
      result: { passed: false, evidence: {}, reason: "Delivery confirmation missing" },
    },
    {
      kind: "step_finished",
      by: "conductor",
      actor: "bob",
      step: "confirm-delivery",
      t: 18125,
      status: "failed",
      reason: "Delivery confirmation missing",
    },
    {
      kind: "step_finished",
      by: "conductor",
      actor: "alice",
      step: "review-order",
      t: 20000,
      status: "passed",
    },
    ...(extras.live
      ? []
      : [
          {
            kind: "run_finished",
            by: "conductor",
            t: extras.end ?? 30000,
            verdict: "failed",
            reason: "Delivery confirmation missing",
          },
        ])
  );
  events.sort((a, b) => a.t - b.t);
  const rows = events.map((e, i) => ({ ...e, seq: i + 1 })),
    log = rows.map((e) => JSON.stringify(e)).join("\n") + "\n";
  anchors.sort((a, b) => a.t - b.t);
  await writeFile(
    join(stage, "events.ndjson"),
    anchors.map((e, i) => JSON.stringify({ ...e, seq: i + 1 })).join("\n") + "\n"
  );
  await writeFile(
    join(stage, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      format: "rrweb",
      recorder: { name: "@rrweb/record", version: "2.1.7" },
      player: { name: "@rrweb/replay", version: "2.1.7" },
      assets: "assets/index.json",
      views,
      warnings: [],
    })
  );
  await writeFile(join(directory, "events.ndjson"), log);
  await writeFile(
    join(directory, "run.json"),
    JSON.stringify({
      run: { id, flow: "Multi-view delivery", startedAt: 1792978200000 },
      eventIndex: {
        bytes: Buffer.byteLength(log),
        count: rows.length,
        lastSeq: rows.length,
        lastT: rows.at(-1).t,
      },
      ...(!extras.live && {
        result: {
          verdict: "failed",
          finishedAt: 1792978200000 + (extras.end ?? 30000),
          reason: "Delivery confirmation missing",
        },
      }),
    })
  );
  return { directory, stage, descriptors };
}

const UNREAD = "stage-unread";
/** The recordings of an `unread` run become readable, all at once like the real ones. */
export const showRecordings = (directory) =>
  rename(join(directory, UNREAD), join(directory, "stage"));

/** Commits one more event to a run's log, at the time of the last one. */
export async function commitEvent(directory, fields) {
  const [log, metadata] = ["events.ndjson", "run.json"].map((name) => join(directory, name));
  const stored = JSON.parse(await readFile(metadata, "utf8"));
  const { eventIndex } = stored;
  const event = { ...fields, seq: eventIndex.lastSeq + 1, t: eventIndex.lastT };
  const line = JSON.stringify(event) + "\n";
  await appendFile(log, line);
  eventIndex.bytes += Buffer.byteLength(line);
  eventIndex.count++;
  eventIndex.lastSeq++;
  // Studio reads this at any moment, so it is replaced whole.
  await writeFile(`${metadata}.next`, JSON.stringify(stored));
  await rename(`${metadata}.next`, metadata);
}
