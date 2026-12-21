# QA browser stage

The stage exposes page views over the existing conductor HTTP API and actor MCP gateway. Each view owns a nonpersistent Chromium BrowserContext. The stage can give each view a separate browser process or share a browser across views. Browser state is never written to the event log or artifact directory; still observations are written under `shots/`. Replay recording is a separate driver, with no Playwright trace or video.

## Browser isolation

Set `page.isolation` in stage configuration or `views.<name>.isolation` in a flow. A flow override takes precedence. Managed windows opened with `web_open_window` inherit the owner's mode.

| Mode | Browser lifetime | When to use it |
| --- | --- | --- |
| `process` (headed default) | One Chromium per view. Closing the view terminates its browser. | Independent headed windows, separate crash boundaries, or the strongest isolation offered by the stage. |
| `context` (headless default) | Views of the same actor with matching launch settings use one Chromium. Each gets its own context, routes, recorder, diagnostics and screenshots. | Headless runs where an actor needs multiple views. |

```json
{
  "page": {
    "target": "dev",
    "allowedOrigins": ["http://127.0.0.1:3000"],
    "isolation": "context",
    "browserIdleMs": 10000,
    "contextCloseTimeoutMs": 5000
  }
}
```

The pool groups launches by actor, engine, headed/headless mode, launch options and the values of the existing browser environment allowlist. Concurrent opens reserve the same pending launch. After the last view releases its reservation, the idle timeout defaults to 10 seconds. Reuse cancels eviction. Stage shutdown closes every browser immediately after view cleanup.

Each context has private cookies, local/session storage and permission grants. Page routing disables the HTTP cache, service workers are blocked and downloads are disabled. The managed window tool explicitly copies supported storage from its owner within the same actor. In headless mode each actor owns its Chromium clipboard. Views in the same browser share that clipboard. In headed mode even separate browsers on the same desktop can share the system clipboard; actors that need separate clipboards require separate display sessions. Within a browser the GPU and network service processes are shared, and DNS resolution can use shared caches, including the host resolver. A browser crash takes down every view it hosts. The next open starts a fresh browser. [Playwright browser contexts](https://playwright.dev/docs/browser-contexts) · [Chromium network service](https://chromium.googlesource.com/chromium/src/+/HEAD/services/network/README.md)

`view_opened.isolation` records the effective mode. A v2 rrweb manifest stores it on the recorded view. If a reopened ID uses a different mode, its new segments carry the override. Older flows, events and manifests may omit the field. Cancellation closes that view’s context. If context close exceeds `contextCloseTimeoutMs` (default 5 seconds), the stage evicts its browser and emits one `view_closed` per affected live view with `reason: "context_close_timeout"`. The eviction gives other recorders on that browser up to 1.5 seconds to flush before shutdown. If a recorder exceeds that deadline, its last segment can report `unflushed-tail` and `record_stopped` can arrive after `view_closed`. In either isolation mode a canceled action waits for context cleanup, including this escalation when needed. Unexpected browser loss uses `"browser_disconnected"`. New opens may reuse the IDs.

If a recording page closes during cancellation, timeout or browser loss, the stage emits one `record_stopped` and marks its last segment `unflushed-tail`. A hook can still call `recordStop` with the view ID once to retrieve its index before the ID is reused. Another named stop returns HTTP 409 (`not_recording`). A page that closes before `record_started` emits neither recording event.

### Isolation measurements

The headless default shares one browser per actor. With two actors and three views each on 2 vCPU, this reduced median open latency by 45% (84.7 to 46.9 ms) and cgroup peak memory by 27% (719.5 to 528.5 MiB). At one view per actor there is no browser reuse. Choose `process` when each view needs its own browser.

Figures are the median across five independent trials per cell, with trial min–max in parentheses.

| vCPU / GiB | Views | Mode | Open p50 ms | Open p95 ms | Cgroup peak MiB | Peak summed RSS MiB | Mean CPU % | Screenshot p50 ms | rrweb p95 ms |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 / 4 | 1 | process | 124.0 (106–169) | 124.0 (106–169) | 289.2 (284–305) | 677.9 (671–698) | 25.0 (21–35) | 36.6 (29–49) | 95.0 (92–98) |
| 2 / 4 | 1 | context | 130.1 (122–148) | 130.1 (122–148) | 290.2 (278–307) | 670.2 (660–700) | 32.3 (23–36) | 43.9 (33–52) | 97.0 (94–97) |
| 2 / 4 | 3 | process | 87.4 (82–99) | 129.0 (103–133) | 465.0 (460–466) | 1548.7 (1543–1559) | 68.8 (67–75) | 34.5 (32–36) | 97.0 (96–98) |
| 2 / 4 | 3 | context | 48.4 (48–51) | 129.6 (119–139) | 368.3 (361–386) | 937.6 (926–960) | 62.3 (52–66) | 33.0 (31–35) | 97.0 (96–98) |
| 2 / 4 | 6 | process | 84.7 (80–94) | 129.4 (129–133) | 719.5 (719–723) | 2869.3 (2857–2869) | 91.6 (81–99) | 32.4 (31–33) | 97.0 (94–100) |
| 2 / 4 | 6 | context | 46.9 (42–51) | 127.9 (120–140) | 528.5 (528–531) | 1628.5 (1619–1636) | 83.0 (74–88) | 32.2 (30–43) | 98.0 (94–99) |
| 8 / 8 | 1 | process | 78.4 (77–87) | 78.4 (77–87) | 290.6 (279–291) | 669.2 (668–674) | 32.4 (22–35) | 53.7 (29–57) | 97.0 (95–98) |
| 8 / 8 | 1 | context | 80.3 (78–95) | 80.3 (78–95) | 289.3 (278–290) | 670.2 (658–672) | 28.9 (23–32) | 33.9 (28–59) | 96.0 (95–97) |
| 8 / 8 | 3 | process | 57.2 (54–85) | 79.5 (76–92) | 461.7 (460–465) | 1545.0 (1539–1556) | 83.4 (59–88) | 48.9 (29–61) | 95.0 (95–96) |
| 8 / 8 | 3 | context | 34.6 (33–39) | 80.6 (76–88) | 368.7 (364–369) | 927.0 (920–936) | 60.1 (46–73) | 35.5 (29–45) | 97.0 (95–98) |
| 8 / 8 | 6 | process | 53.8 (53–57) | 79.2 (78–83) | 719.2 (718–738) | 2859.0 (2846–2879) | 110.7 (104–145) | 33.0 (32–41) | 97.0 (93–102) |
| 8 / 8 | 6 | context | 35.3 (33–36) | 77.8 (75–83) | 528.2 (528–532) | 1615.4 (1615–1621) | 97.1 (86–126) | 32.9 (32–39) | 94.0 (94–97) |

Each trial ran in a fresh local cgroup v2 scope on one i7-13700 host with Node 24.21.0 and Playwright 1.64.1. The benchmark alternated mode order by repetition. CPU affinity was pinned to one logical CPU per distinct physical core, in addition to a quota and memory cap. Other host workloads could run on those same cores. Initial host load averages were [3.29, 3.72, 3.67]; one-minute load at trial start ranged from 3.03 to 5.00. Cgroup memory.peak reports charged memory for the scope, including the harness. Summed per-process RSS is sampled every 50 ms and double-counts shared pages. CPU covers first open through recorder stop, with 100% equal to one occupied core. [Raw trials with CPU affinity, load and per-view scheduling](benchmarks/browser-isolation.ndjson)

The fixture opens 1 or 3 views for one actor, or 6 views split evenly between two actors. It opens sequentially on loopback at 1568×980, starts rrweb, runs CSS animation and 50 ms DOM mutations concurrently for two seconds, then takes a PNG per view. Nearest-rank p95 equals the largest open sample in these small runs. Stage receipt minus rrweb event timestamp includes the recorder's 100 ms batch timer. Across six-view headless context trials the minimum rAF rate was 59.9/s and the largest timer gap was 56.4 ms. Three additional 2 vCPU six-view Xvfb trials in context mode had a minimum of 59.9 rAF/s and a maximum gap of 52.8 ms. Headed process mode was not benchmarked.

On 8 vCPU the six-view screenshot medians were 33.0 and 32.9 ms. The one-view cold-launch control differed by 19.8 ms even though both modes used one browser. The earlier unpinned, cross-actor pool measured a 13 ms difference within this variability. Those trials also reported 54% lower summed RSS and 37% faster opens on 2 vCPU with six views, using a different pool boundary.

Run from `packages/qa-stage`, selecting distinct cores from `lscpu -p=CPU,CORE` on the host. The 8 vCPU trials used `CPUQuota=800%`, `MemoryMax=8G` and CPUs `0,2,4,6,8,10,12,14`. Add `--headed` after the view count for a headed trial.

```sh
systemd-run --user --scope -q -p CPUQuota=200% -p MemoryMax=4G -- \
  taskset -c 0,2 node --import tsx scripts/measure-isolation.mts context 6
```

Historical ADR 0003 (*E2B stage*, 300-second headed video recording) reported these values. The current trial uses headless rrweb, cgroup memory accounting and a median screenshot time. ADR CPU is percent of allocated CPU, so the local CPU column here is normalized by quota.

| Profile / views | ADR peak MB | Local context cgroup peak MiB | ADR CPU | Local context CPU / quota | ADR screenshot mean ms | Local context screenshot p50 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 / 4, 1 | 1273 | 290 | 80.7% | 16.2% | 224 | 43.9 |
| 2 / 4, 6 | 3547 | 529 | 100% | 41.5% | 1197 | 32.2 |
| 8 / 8, 6 | 3507–3607 | 528 | 83.2–86.7% | 12.1% | 170–196 | 32.9 |

ADR's shared-context trial used 4 vCPU / 8 GB with six mixed video views and reported 3047 MB peak, 94.9% CPU, 16.8 page rAF/s and a 635 ms mean screenshot.

## Run locally

Install dependencies and Chromium from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm --filter @corvo/qa-stage exec playwright install --with-deps chromium
```

Create a private stage configuration outside the artifact directory. Generate distinct random conductor/actor tokens of at least 32 characters; the values below are placeholders. Set `allowedOrigins` to the exact origin of the application under test.

```json
{
  "host": "127.0.0.1",
  "port": 4100,
  "dir": "/tmp/qa-page-run",
  "conductorToken": "<random-conductor-token-at-least-32-characters>",
  "actorTokens": {
    "alice": "<random-actor-token-at-least-32-characters>"
  },
  "page": {
    "target": "dev",
    "allowedOrigins": ["http://127.0.0.1:3000"],
    "timeoutMs": 10000,
    "permissions": {
      "alice": [
        "view_list",
        "view_snapshot",
        "view_text",
        "view_screenshot",
        "step_done",
        "step_blocked",
        "web_goto",
        "web_back",
        "web_reload",
        "web_click",
        "web_fill",
        "web_press",
        "web_select",
        "web_scroll",
        "web_wait_for",
        "web_open_window"
      ]
    }
  }
}
```

```bash
pnpm --filter @corvo/qa-stage start --config /tmp/qa-stage.json
# On a machine with a display server:
pnpm --filter @corvo/qa-stage start --config /tmp/qa-stage.json --headed
```

Use a new `dir` for each run: the event log refuses to overwrite an existing non-empty file. `page.headed: true` is equivalent to the CLI flag; the top-level `headed` setting from the executor overrides it, and `--headed` enables it in either configuration mode. The CLI also accepts JSON through `QA_STAGE_CONFIG` and deletes that variable before launching browsers. `page` is optional for stages with other injected surfaces; when present, an empty permissions map grants no tools.

The local-host stage environment preserves `PLAYWRIGHT_BROWSERS_PATH` to locate preinstalled Chromium. `NODE_EXTRA_CA_CERTS` is excluded from both stage and browser environments; Chromium private-CA trust requires separate configuration and is not implemented here. Proxy variables remain excluded: Chromium proxy routing requires explicit Playwright proxy configuration, which this driver does not expose. Browser children receive only the named `BROWSER_ENVIRONMENT_KEYS` runtime/display allowlist, never stage tokens. Headed mode is verified on X11/Xvfb; Wayland sessions can use XWayland with `DISPLAY`. `WAYLAND_DISPLAY` and `XDG_RUNTIME_DIR` are forwarded, but native Wayland is not verified.

The conductor sends `POST /views` with its bearer token and a body such as:

```json
{
  "actor": "alice",
  "view": "alice.web",
  "type": "page",
  "url": "http://127.0.0.1:3000",
  "viewport": { "width": 1568, "height": 980 },
  "storageState": { "cookies": [], "origins": [] }
}
```

Omit `storageState` for a fresh context, or provide the setup hook's Playwright cookie/localStorage state. It is accepted only by the control API, never a tool argument. `POST /views/close` takes `{ "view": "alice.web" }`. Actor MCP clients connect to `/mcp` with their own token.

## Rendered views

The bundled browser driver also provides read-only local views. It uses the same context lifecycle, actor/stage view limits, AI snapshots, screenshots and rrweb recording as a page. `page` configuration is required. The content comes from a trusted surface adapter, not from an agent; actual Discord/email API adapters are separate work.

Open a chat with the conductor token through `POST /views`:

```json
{ "actor": "alice", "view": "alice.chat", "type": "rendered", "template": "chat" }
```

Then push a complete replacement using the conductor-only `POST /views/render`:

```json
{
  "view": "alice.chat",
  "content": {
    "template": "chat",
    "title": "Incident channel",
    "messages": [
      {
        "id": "m1",
        "author": "被測產品",
        "time": "2026-10-25T12:00:00Z",
        "content": "Investigation complete. Latency < 100 ms.",
        "embeds": [
          {
            "title": "Database recovered",
            "description": "Latency is normal",
            "fields": [{ "name": "Status", "value": "Resolved" }],
            "footer": "Incident #42"
          }
        ],
        "buttons": [{ "label": "View incident" }]
      }
    ]
  }
}
```

For email, open with `template: "email"` and send:

```json
{
  "view": "alice.email",
  "content": {
    "template": "email",
    "from": "被測產品 <qa@example.test>",
    "subject": "Incident resolved",
    "html": "<h2>Recovered</h2><p>All checks passed.</p>"
  }
}
```

The response is `{ "view": "alice.chat", "rendered": true }`. Template mismatch returns 400; an absent/closed view returns 403. Actor tokens cannot push content. Adapters call `StageClient.renderView({ view, content }, signal?)`; `HttpStageClient` in `apps/qa` sends this request over HTTP. The shared `@corvo/qa-engine/protocol` exports `renderedContentSchema` and `controlSchemas.renderView` for request/response validation; in-process stage integrations can call `PageViews.render(request, context)`. Updates replace the entire content rather than append; a chat adapter includes whatever message history it wants to show. The template is fixed until the view closes.

Chat strings are escaped and buttons disabled. Email HTML keeps basic text, headings, lists and tables, strips every attribute, drops scripts/forms/embedded documents and entire non-HTML namespace subtrees (including SVG and MathML), and converts links to text; external images and original CSS are omitted. Browser routing permits only the local shell navigation, with other requests and WebSockets blocked. `GET /rendered` serves an unauthenticated, empty static shell with a restrictive CSP; content is inserted directly into the owning browser and is never available through that URL.

Content is bounded to 200 chat messages, 10 embeds and 25 buttons per message, 25 fields per embed, 16,000 characters per text field, and 256,000 characters for email HTML, within the existing 10 MiB control request limit. Rendered views accept only the built-in observation tools (`view_list`, `view_snapshot`, `view_text`, `view_screenshot`); surface tools return `read_only_view`, including semantic and pixel operations. Existing tool permissions and actor ownership still apply. Flow signals remain actor-scoped.

Start/stop recording and flush artifacts exactly as for page views. A pushed update becomes a DOM mutation on the shared stage clock; the offline report lists the view alongside pages and preserves run time when switching. Screenshots and replay retain the rendered content, under the same recording privacy rules as pages.

Verify locally (no external accounts or services):

```bash
QA_RENDERED_SCREENSHOT=/tmp/rendered-chat.png pnpm --filter @corvo/qa-stage test src/rendered-views.test.ts
pnpm --filter @corvo/qa test src/report/rendered.test.ts
```

The first test compares the chat screenshot with offline rrweb reconstruction (mean channel difference below 0.5/255), checks accessible embed/button text and rejects action calls and actor pushes. The second records page/chat/email through the real stage CLI, loads a standalone report offline, checks a 500 ms conductor/stage clock offset, seeks backward/forward and switches views without network access.

## Step boundaries and expectations

After writing `step_started` and before agent tool discovery, starting a turn or checking an expectation-only step, the conductor sends exactly one `StageClient.setStep` call, served at `POST /actor/step`, with its conductor bearer token:

```json
{ "actor": "alice", "step": "open-changelog", "level": "hybrid" }
```

The shared `controlSchemas.setStep` request/response is `{ actor, step?, level }`, where `level` is `semantic`, `pixel` or `hybrid`. The response echoes the request. Actor tokens receive 403; unknown tokens receive 401. Unknown actors and malformed bodies are rejected before changing state. A failed call is a port error that stops the run before agent discovery or the turn. It creates no additional `step_started` event; the conductor owns that event.

This single entry sets the gateway's trusted current step and operation level, and starts a new diagnostic scope in every existing view of that actor. `step_done`, `step_blocked` and subsequent actions use that trusted step. A newly opened window inherits it; other actors' scopes are unchanged. Console errors/assertions, uncaught page errors, failed requests and HTTP responses with status 400 or above are attributed when received, until the actor's next `setStep` call. An expectation-only step starts its own scope too. Omit `step` to clear the active step and reset its diagnostics; a check for the previous step then fails as stale. There is no inferred boundary from the first expect call or an agent-supplied step ID.

This extends the existing pixel-layer `setStep` boundary to diagnostics, without adding a second control call or endpoint. There is no `/steps/start` endpoint. Stage and conductor must both support these unified boundary semantics. The server composes the page, recording and extension `StageDrivers.setStep` handlers. One boundary updates tool level, expectation diagnostics and replay diagnostic scope without replacing any of them.

With `page` configured, `POST /expect` accepts the existing protocol request and returns `{ passed, evidence, reason?, condition? }`:

```json
{
  "actor": "alice",
  "view": "alice.web",
  "step": "open-changelog",
  "condition": { "type": "web.visible", "role": "heading", "name": "Changelog", "within": "30s" }
}
```

| Condition               | Parameters and behavior                                                                                                                                                                                                                                                                         |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web.url`               | `matches`: literal substring of the current URL; a value starting with `/` checks only the pathname.                                                                                                                                                                                            |
| `web.visible`           | `text`, or `role` plus `name`: a Playwright text/accessible-name match must be visible and intersect the viewport.                                                                                                                                                                              |
| `web.images_loaded`     | Current `<img>` elements must be complete with positive natural width, except pending offscreen `loading="lazy"` images (counted in `skipped`). Visible lazy images and broken loaded images are checked. Failures include `src` and HTTP/network/decode/pending reasons; an empty page passes. |
| `web.no_console_errors` | Only diagnostics from the requested current `step` and `view`; optional `ignore` strings match literal message/URL substrings. A missing/stale step fails rather than inspecting another scope.                                                                                                 |
| `http.status`           | Absolute HTTP(S) `url` (relative URLs fail with an explicit `url` reason) and integer `equals` (100–599). Makes an unauthenticated GET without browser cookies; checks every redirect against `page.allowedOrigins`, with at most five redirects and `page.timeoutMs` per check.                |

Every condition accepts optional `view` (which must agree with the request) and `within` as a positive duration such as `250ms`, `10s`, `2m` or `1h` (at most 2,147,483,647 ms). Without `within`, it checks once. With it, web and DB failed checks retry after 50, 100, 200, 400, then 500 ms; logs, GitHub and HTTP retry every 5 seconds, until the polling deadline; the first success returns immediately. Expiry stops new checks without aborting the browser. An in-flight check settles under its adapter bound (`page.timeoutMs × 3` for web, `page.timeoutMs` for HTTP status, 10 seconds for system reads), so the response can exceed `within` by that check’s duration. The engine emits one `expect_result` after polling, preserving the last failure evidence. Invalid/unsupported conditions return a fixed failure. View ownership is checked before supported adapters run. A caller-canceled request emits no result; adapters must honor its signal and settle before returning. Polling expiry preserves the view and recording state. Caller/step cancellation closes the affected view, as with other page operations. Callers must allow enough time in the conductor step deadline and HTTP client `requestTimeoutMs` (default 30 seconds) to cover the requested `within`.

The stage returns its redacted `condition` alongside the result. `StageRecorder` uses it for the reconstructed event and strips it from the domain `ExpectResult`, so response/event copies still deduplicate even when a URL query or secret in the request was masked. Legacy/fake adapters may omit it; callers then use the request condition. This optional response-schema addition also requires coordinated clients because protocol objects reject unknown fields.

Expectation evidence omits URL userinfo, query and fragment; masks configured secrets, stage bearer tokens, and the union of registered screenshot values and browser-state strings of at least eight characters (raw storage values and JSON string leaves down to depth 16); recognizes token, cookie, password, authorization, API-key, session, JWT, SID and credential labels; and bounds diagnostic output. Short browser flags/locales/counters are not treated as opaque secrets. Returned conditions preserve known type identifiers, full arrays and strings, and noncredential URL queries; secret values and credential fields still redact, with unsupported type identifiers replaced by `***`. Condition metadata is not subject to evidence truncation. Raw browser/request exceptions are never returned. Diagnostic buffers retain at most 1,000 failures per view/step, report at most 50, and fail conservatively on overflow. These rules apply to expect evidence; existing screenshot/replay and tool-output policies still apply.

## Semantic tools

Read `view_snapshot` to obtain Playwright AI refs, then call a tool with `view` and these fields:

| Tool                     | Additional fields                                                          |
| ------------------------ | -------------------------------------------------------------------------- |
| `web_goto`               | `url`                                                                      |
| `web_back`, `web_reload` | None                                                                       |
| `web_click`              | `ref`                                                                      |
| `web_fill`               | `ref`, `value`                                                             |
| `web_press`              | `ref`, `key` (Playwright key syntax)                                       |
| `web_select`             | `ref`, `values` (option values)                                            |
| `web_scroll`             | `deltaY`, optional `deltaX`, container `ref`, required-visible `targetRef` |
| `web_wait_for`           | Exactly one of `ref` or exact `text`                                       |
| `web_open_window`        | `newView`, `url`                                                           |

`web_open_window` creates a managed child of the source view. The child inherits the actor and browser emulation and copies supported cookies and localStorage. By default, the child's navigations and redirects are restricted to the owner's current page origin when the tool runs. Existing cross-origin flows must declare the exact origins used by the child in the owner view's `popup.allowedOrigins`, including any destination reached by redirect. Those origins must also pass the stage allowlist. Closing or disconnecting the owner closes its children. Complete child actions before closing the owner, or declare a separate top-level view for a workflow that needs a longer-lived window. See [flow schema](../../apps/qa/docs/flow-schema.md#typed-web-checks-and-device-settings) for the popup declaration.

Each actor may hold at most 4 views and a stage at most 8, including pending opens. Exceeding either returns `view_limit`. Closing or disconnecting releases the slot. Actions return a fresh AI snapshot bounded to 16,000 characters (also capped by escaped UTF-8 JSON size), with `truncated: true` when shortened. `view_snapshot` and `view_text` use the same rule. Semantic role/name/label metadata is also bounded. A completed action stays successful if its target hides or moves. Failed post-action snapshot or screenshot collection is reported separately as `snapshotError` or `observationError`; missing evidence does not invite repeating the action. The action is never retried through pixel fallback after completion; the gateway also records before/after screenshots and change evidence. Element targets carry available role/name/label and their visible viewport center in CSS pixels. Document navigation targets carry the source document URL. The existing `action.step` joins the event to the trusted current step; step lifecycle events remain unchanged.

Scroll verification compares actual scroll offsets and checks the target intersects the viewport. If the first scroll moves but leaves the target outside the viewport, the second attempt uses `scrollIntoViewIfNeeded` instead of adding the delta again. If the target still cannot be verified, the completed scroll returns `verification: "target_not_visible"` for the agent to inspect. Only two attempts with no movement call an injected `PixelFallback`, or return `pixel_fallback_required` when no pixel adapter is installed. Only actual pixel execution records a pixel target. The pixel tools are tracked in [#1004](../../ARCHITECTURE.md).

URLs must use HTTP(S); requests, subresources and redirect destinations must stay in `allowedOrigins`. Policy rejection, stale refs, timeout, cancellation and browser closure return fixed error codes (`url_forbidden`, `stale_ref`, `timeout`, `canceled`, `browser_closed`, `navigation_aborted`), never raw Playwright error details. `target: "prod"` permits GET, HEAD and OPTIONS, and blocks WebSockets; service workers are blocked in every environment. This cannot make an application with mutating GET endpoints read-only. Runtime browser processes receive a small environment allowlist without stage bearer tokens. Standard `XDG_CONFIG_HOME`/`XDG_CACHE_HOME` overrides are honored for Chromium runtime files; `PLAYWRIGHT_BROWSERS_PATH` is read by Playwright in the stage process. Operations use Playwright deadlines; cancellation or a total action deadline of `3 * timeoutMs` closes the affected context and waits for cleanup before releasing the view queue.

`view_opened` events omit the URL query and fragment. Start and navigation URLs must still contain no secrets, including in paths: actual URLs remain visible to the application, snapshots, tool arguments and view responses. This event sanitization is not general URL redaction. Use hook-provided storage state for authentication.

## Smoke tests

```bash
pnpm --filter @corvo/qa-stage test
pnpm --filter @corvo/qa-engine test
```

`page-views.test.ts` starts its own local HTTP fixtures and exercises real Chromium through HTTP/MCP: fill/submit/result, navigation, all tools, storage state, actor isolation, forbidden origins/redirects/worker requests, prod writes and offscreen scroll failures. `page-actions.test.ts` reproduces self-hiding buttons, large snapshots, evidence failures, scroll correction and classified errors. `page-lifecycle.test.ts` checks an injected pixel handoff, step-correlated evidence, concurrent capacity limits, disconnected view reuse, URL event sanitization, cancellation and timeout cleanup. These tests run headless; use the CLI flag above for a visible local demonstration.

### Pixel tools and step levels

Page views also register `screen_click`, `screen_double_click` (`{ view, x, y }`),
`screen_drag` (`{ view, from: [x,y], to: [x,y] }`), `screen_type` (`{ view, text }`),
`screen_key` (`{ view, key }`) and `screen_scroll` (`{ view, x, y, deltaY, deltaX? }`).
Add their names to the actor's explicit `page.permissions` alongside
`view_screenshot`, `step_done` and `step_blocked`.

`view_screenshot` returns a PNG with a maximum long edge of 1568 (no upscaling),
plus `viewport`, `image` and per-axis `scale` metadata. Tool coordinates and scroll
amounts use image pixels. A changed viewport requires a new screenshot for pointer actions; invalid
coordinates fail before execution. Mouse movement uses 12 Playwright steps.
Pointer `action.target` records image coordinates, viewport/image dimensions, scale, CSS
`point`, a drag `path` and a pre-action `crop` in `shots/` (at most 96×96).
A missing crop is reported as `cropError` without repeating a completed action.
Failed pointer actions retain the target, saved crop and completed drag waypoints.
Keyboard tools act on focus without consulting screenshot coordinates or recording
a pointer target/crop. `screen_type` sends keydown/keyup events for printable ASCII
and inserts other characters as text, preserving mixed-text order.

The conductor sets `{ actor, step?, level: "pixel" | "semantic" | "hybrid" }` with
the [single `POST /actor/step` boundary](#step-boundaries-and-expectations) before the agent discovers tools. This endpoint requires the
conductor token; an actor cannot change its level. Pixel mode removes `web_*`,
`view_snapshot` and `view_text` from discovery and rejects direct calls too.
Semantic mode removes `screen_*`. Explicit permissions still apply in every mode.
Omit `step` to clear the active step. The conductor restarts agent discovery when
levels change. `runFlow` accepts `deps.level` as a run-wide override; CLI wiring
belongs to https://staging.example.test

After two unsuccessful semantic verification attempts, the default
`PixelFallback` returns `pixel_fallback_required` with a screenshot so the agent
can choose coordinates. It never guesses a click or repeats a completed action.
Semantic-only steps instead return `verification_failed` without invoking the
fallback or capturing a handoff image, since screen tools are unavailable.
Screen tools return no DOM snapshots or page text. Run the local browser demo:

```sh
pnpm --filter @corvo/qa-stage exec vitest run src/screen-tools.test.ts
```

The test clicks a button painted on canvas at half-scale, verifies intermediate
mouse positions and the saved crop, exercises drag/typing/chords/scroll, and checks
invalid/stale coordinates, keyboard events and resize independence, failed-action
evidence, and level-aware screenshot fallback.
`expect.test.ts` exercises all five expectations through the real HTTP/MCP stage, including step isolation, ignored failures, broken-image evidence, redirect policy and secret-free persisted evidence. `expect-engine.test.ts` uses a virtual clock to prove a condition becoming true around 10 seconds returns before its 30-second deadline, and checks cancellation and final-failure evidence. Run them directly with `pnpm --filter @corvo/qa-stage exec vitest run src/expect.test.ts src/expect-engine.test.ts src/expect-evidence.test.ts`.

## Session replay artifacts

With `page` configured, the bundled stage implements `/record/start`, `/record/stop`
and directory `/artifacts/flush`. Start after setup/login and view creation. Stop
before flushing; cleanup accepts an already canceled operation signal. Closing a
recorded view also stops it. Signed URL delivery remains 501 until the cloud store
lands. No Playwright tracing or video recording is enabled.

The conductor already calls these methods in setup/cleanup order. Flush into the
run's `stage/` directory: its root `run.json` and committed `events.ndjson` belong
to the application store. Existing, byte-identical exports can be retried; differing
files, directory overlap and symlinks are rejected. Only the following managed
paths are exported; configuration and authentication files are excluded:

```text
stage/
├── manifest.json
├── events.ndjson
├── views/alice.web/index.json
├── views/alice.web/000001.ndjson.gz
├── assets/index.json
├── assets/<sha256>
└── shots/...
```

`@rrweb/record` is injected before navigation with `context.addInitScript`; a
main-frame binding receives JSON batches every 100 ms (or 100 events). A pagehide
attempts a final flush. Events retain `event.timestamp`; `t` is monotonic stage
receipt time and `seq` is view-local across documents and recording intervals.
`index.calibrations` stores `{document, seq, browserTime, t}` on each new document.
For an event in that document, map to run time as
`calibration.t + event.timestamp - calibration.browserTime`. `view_opened` is
independent of this origin. Dynamic FontFace URLs are made absolute at capture.

Gzipped NDJSON blocks rotate at 10 seconds or 1 MiB of uncompressed envelopes;
FullSnapshot events may reach 8 MiB; other events are capped at 1 MiB.
Oversized events are omitted and marked as missing. The index records compressed
and raw bytes, SHA-256, sequence/browser-time/receipt-time ranges and checkpoint
pointers. Each checkpoint pairs Meta and FullSnapshot by `{block, seq}`; load both
blocks, then apply increments in sequence order from the snapshot through the
requested offset. The two pointers may reference different blocks. A block with
no complete checkpoint yet has `checkpoint: null`; use `index.checkpoints` to
find the first complete pair. Navigate/seek with `useVirtualDom: false` per ADR 0008.

`assets/index.json` maps original absolute URLs to `{hash, mime, bytes}`. Response
bodies for stylesheets, images and fonts are deduplicated in `assets/<hash>`;
individual resources are capped at 16 MiB and the cache at 128 MiB. Failed reads
(including a 5-second deadline) become manifest warnings. A player must resolve
CSS relative URLs/`@import`, image `srcset` and dynamic fonts through this table,
serve the matching MIME, and block all uncached network requests. The test-only
`replay-test-player.ts` demonstrates a cache-only transport with an offline,
credential-free BrowserContext. Report packaging/UI belongs to
[the local report](../../ARCHITECTURE.md).

Manifest schema v1 identifies the recorder/player package versions, browser and
viewport per view. Per-document `segments` contain sequence ranges and missing
coverage: `canvas`, `cross-origin-iframe`, `page-crash`, `unflushed-tail`, `resource-limit` and `recording-failed`. A
report should display these gaps rather than imply complete visual coverage.
The last browser batch can be lost on crash/forced close; already received
blocks remain available. Recording stop closes a hung view’s context after five seconds so cleanup can export retained blocks.

Stage diagnostics record network URL/method/status/duration/failure, console,
page errors and crashes in `events.ndjson`. The existing conductor-only
`POST /actor/step` (`SetStepRequest`) sets or clears the current step per actor,
including for views opened later. Diagnostic events carry that actor and step;
network events retain the step at request start even if the response arrives in
another step. Clearing a step removes its tag from subsequent diagnostics and
requests without changing another actor's scope. The recorder adds no endpoint
or duplicate step lifecycle events; the gateway already records action
arguments, targets, results/errors and before/after still screenshots. Headers,
request bodies and browser storage state are never serialized by the recorder.
Known stage/gateway secrets (at least 3 characters) and cookie/localStorage values
(at least 8 characters) from initial state and recording start are removed from
replay content and diagnostic text; protocol keys, discriminants and URL structure
are preserved. Console and page-error text also refresh current browser storage
before persistence, including secrets nested in JSON, and mask credential labels
and URL credentials. Storage reads are shared per browser context, with at most
64 pending diagnostics and a five-second wait. Unavailable storage, oversized
messages or a full queue replace diagnostic text with a fixed omission message;
stop and export wait for pending diagnostics. Fresh storage reads protect newly
rotated secrets; a cached state alone is insufficient. Console/page-error events
receive their sequence and receipt time after this read, so they can appear after
network diagnostics received later. rrweb masks form values and blocks marked
subtrees, including configured CSS selectors. The recording format is unchanged.

### Screenshot privacy

Set `sensitiveSelectors` on a target in the project configuration (or on the
standalone stage's `page` configuration). Each entry is a CSS selector. For
example, this masks a custom account widget by its accessible label and a
second region by its application-specific attribute:

```yaml
targets:
  staging:
    url: https://example.test
    allow: [example.test]
    sensitiveSelectors:
      - '[aria-label="Account number"]'
      - "[data-private-summary]"
```

Built-in Chromium captures cover inputs (including revealed passwords),
textareas, selects, editable content, `[data-open-qa-redact]`, configured
subtrees and whole iframe rectangles. Chromium supplies DOM text and layout
bounds; literal secret matching runs inside the stage, including text split
over inline elements. The stage paints the returned PNG in memory before
writing it, resizing it, making a crop or sending it to a model or live viewer.
rrweb masks form values, blocks editable/marked/configured subtrees and
redacts registered values in serialized content. Same-origin frames can still
be reconstructed in rrweb. Screenshot capture covers the whole frame,
including cross-origin content. Neither format performs OCR.

Action events carry optional `beforeShotMasked` and `shotMasked` values.
Crops carry `cropMasked`. True means the DOM policy was applied. Missing
metadata denotes an older capture or an adapter with unknown coverage.
Visible raster media (including CSS images) or inline SVG yields unverified status. Mark
its container to cover it. If paint effects cannot be bounded, or the layout
changes twice during capture, the stage retains the actual image and reports
unverified coverage. Successful scans supply sensitive bounds. A failed scan or selector lookup triggers capture with the available Playwright locator masks. The image can still
contain sensitive pixels. A capture error produces missing evidence. Pixel
replay checks the document, viewport, mask coverage at the target and the recorded crop. Motion elsewhere can continue.

Masking every form control also hides ordinary search text, checkbox/radio
state and input buttons from judges. Pixel replay cannot verify a covered
control, and rrweb-based typing labels cannot confirm its ordinary text.
Use semantic actions and assertions for those controls. Both formats match
registered literals; rrweb checks individual serialized strings. An inline
element can split a secret across strings in a recording even though screenshot
masking matches the joined text. Mark the enclosing element for both formats.
Screenshot matching removes whitespace, zero-width separators and soft hyphens
from each layout run and registered value. Values shorter than three characters after normalization are skipped.
Three-character values are trimmed before literal comparison. A match found only
after removing separators is masked and leaves coverage unverified. Configured
secrets supplied to the stage enter the registry before cookies and local storage.
**Verified** means the stage found and covered text matching the registered values
under this policy within the supported DOM capture area. Sensitive data outside
these rules can remain visible in a verified screenshot. Use `sensitiveSelectors`
for application-specific elements, particularly readable secrets under ordinary keys.

The stage reads cookies (including HttpOnly) and localStorage from each current
frame before and after capture. It first requests Chromium's DOM storage by
partitioned storage key, then falls back to the frame API. A frame denied
storage with `SecurityError` contributes no entries. Other read failures leave
coverage unverified. Previously registered values survive navigation. A login
origin that stores a token and leaves before a read can be missed. sessionStorage
and IndexedDB are outside the registry. Use `sensitiveSelectors` on elements that display values from these sources.

The following rules govern pixel matching. Text evidence also redacts ordinary browser-state strings of eight characters or more and retains substring matching for credential labels, object keys and condition URL parameters.
Configured secrets qualify directly. Storage supplied by a setup hook enters through `openView` and follows the browser-storage rules. For browser storage, strings of eight
characters or longer qualify under the following rules. Raw, percent-decoded,
unquoted and serialized JSON strings are unpacked through objects and arrays.

| Input | Registered values |
| --- | --- |
| Cookie | The entire scalar value and its forms. JSON object/array leaves follow the same rules as localStorage. |
| Credential name | Its leaves, including descendants. `session` qualifies its own scalar only. A `{name,value}` pair uses `name` to classify `value`. |
| Recognized names | Case insensitive. Suffixes include token(s), cookie(s), password(s), secret(s), credential(s), JWT, authorization, authentication, storageState, apiKey(s), privateKey, accessKey, signingKey, encryptionKey, seedPhrase, passphrase, passcode and sessionId. Compound names accept hyphens and underscores. Exact names include session, auth, oauth, pwd, otp, sid and bearer. |
| Credential-shaped scalar | Compact JWTs and Bearer tokens. At 24 characters or more, known `ya29.`, `v4.local.` and numeric bot-token prefixes accept base64url payloads (dot-separated segments for the first two). Unprefixed strings must use the base64url alphabet `[A-Za-z0-9_-]`: all 24-character strings qualify, including strings without digits. Longer strings qualify when all hexadecimal, or when they contain upper- and lowercase ASCII letters and a digit. Hyphenated UUIDs are excluded. |
| URLs and paths | Browser-storage scalars starting with HTTP(S) or a slash are skipped, including decoded forms. An explicitly configured secret still qualifies. |
| Ordinary data | Shopping cart values, conference sessions and values under generic key/queryKey/sortKey fields qualify only if their own content or another ancestor meets a rule above. |

Verified coverage excludes host-only secrets and lease credentials
unless their values are independently registered in the stage. The scan prioritizes registry
order and reports incomplete coverage when its text or comparison budget runs
out. Multi-column text matches cover the container and remain unverified.
Failed scans may leave registered text visible. A background propagated from a
zero-height body and text painted by `::first-letter` may be missed even in a
verified image. Mark the enclosing visible element when using those styles.
Motion between samples can exceed the rectangle joining their positions.
Pseudo-elements are invalid sensitivity targets. Mark their originating element.
CTRF PNG attachments expose `extra.openQa.shotMasked`. The artifact API includes
`X-Open-QA-Shot-Masked` and the status in the downloaded PNG filename. Legacy
images and derived PNGs without their own verification are labeled unverified.

After upgrading, review and approve new visual baselines because both the
mask geometry and the pixels of matching text can change. Visual mask entries
use CSS syntax. Capture status is recorded independently of the comparison.

Local headless Chromium timings at 1280 × 720 (milliseconds, 30 alternating
samples per mode after five warm-ups):

| DOM rows | CSS selectors | Plain p50 / p95 | Masked p50 / p95 |
| ---: | ---: | ---: | ---: |
| 250 | 0 | 33.4 / 43.6 | 49.8 / 60.0 |
| 250 | 2 | 33.6 / 42.9 | 50.6 / 67.8 |
| 3000 | 0 | 32.9 / 40.5 | 89.8 / 105.3 |
| 3000 | 2 | 32.9 / 41.9 | 126.8 / 179.7 |

Reproduce with `pnpm --filter @corvo/qa-stage exec tsx scripts/measure-screenshot-mask.mts`.

Run the workspace suite with `pnpm --filter @corvo/qa-stage test`. Browser tests
cover navigation snapshots, intermediate mouse positions and clicks, input,
errors, closed/canceled cleanup, HTTP control wiring, and offline CSS imports,
relative images, srcset and dynamic fonts, short storage values, invalid resource
headers, failed-recording salvage and hostile binding floods.

For the opt-in three-minute replay/WebM size comparison, run
`pnpm --filter @corvo/qa-stage exec tsx scripts/measure-replay.mts` (requires
`/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf`). It repeats 36 identical input,
cursor, click and scroll sequences in a recorded stage page and a separate
Playwright `recordVideo` baseline, at 1568×980. It prints the artifact directory
and byte counts. Replay bytes include gzip blocks, indices, assets and manifest;
the comparison excludes diagnostics and still screenshots. WebM is generated
only by this benchmark. A local 180-second run measured 839,190 replay bytes
versus 9,321,586 WebM bytes (9.0%, approximately 91% smaller).

Replay ingestion limits each message to 10 MiB, FullSnapshot events to 8 MiB,
other events to 1 MiB, and each view
to 256 MiB of accounted uncompressed data, 200,000 events and 256 documents.
At most 100 messages and 4 document starts per second are accepted per view.
Oversized messages/events and transient rate excess are dropped with missing
coverage marked, allowing subsequent messages and recording intervals to continue.
Ten consecutive rate violations stop the view; an accepted message resets this
streak. Total byte, event and document budget exhaustion also stop the view.
Missing coverage and bounded warnings remain in the manifest, and a system
console event reports a stopped recording. Existing blocks can still be exported
after a recorder failure. A prior diagnostic or writer failure does not block a
new start or cause later successful writes to be rejected; failed coverage remains
marked. Exported recorder warnings contain fixed text and validated error codes;
full error details stay in the local stage log and error causes, with known secrets
masked in the log. A start timeout leaves the browser open; stop cleanup
may close an unresponsive view’s context after five seconds.

Asset reads use four slots, a 64-entry queue and 16 MiB reservations against the
128 MiB cache budget, at most 10,000 capture attempts and 4,096 URL entries. Playwright buffers response bodies, so unknown-length or
compressed responses can transiently exceed the per-resource limit before their
body is rejected; strict streaming limits would require changing network routing.
Warnings retain at most 100 entries plus an omitted count. Resource URLs retain
the latest captured version within a run; earlier snapshots using the same URL
may therefore replay with newer content.

### Telegram views

A conductor opens `{ actor, view, type: "rendered", template: "telegram", telegram: { token, chatId } }` with private leased credentials. The stage polls Bot API messages and edits, renders sanitized entities/rich blocks, and records changes through rrweb. Only `telegram_send`, `telegram_read`, `telegram_wait_for`, `telegram_open_button` and observation tools operate on this view; ordinary web/pixel actions remain forbidden. URL buttons require an existing page owned by the actor and pass the page domain policy. See the [manual](../../apps/qa/docs/manual.md#telegrambot-api-與-rendered-view) for inputs, quiet windows, rate limits and teardown.

## Read-only system surfaces

Configure optional `systems` with `target` (`dev`, `staging`, `prod`) and selected
`db: { url, token }`, `logs: { project, accessToken }`,
`github: { repos, token }`, `secrets: { name: value }`. These are private settings;
the CLI resolves them from `QA_RESOURCES`. The system target must match `page.target`
when both are present. HTTP uses `page`'s domain policy, with no browser view required.
Explicit actor permissions (for CLI runs, flow `actors.<name>.tools`) enable
`db_query`, `logs_query`, `github_read`, `http_request`. Expectations are independent
of these permissions and omit `view`.

DB uses parsed nonrecursive SELECT plus libSQL read transactions, and refuses prod.
CTE bodies must not reference their own table name, including inside subqueries and
without the optional RECURSIVE keyword. Names are compared case-insensitively after
parsing; nested CTEs must use distinct names to avoid conservative rejection.
Safe integers become numbers, larger integers stay exact strings, TEXT stays text,
and blobs are base64. Queries must use a small LIMIT: more than 1,000 returned rows
fail before row conversion. The SDK still receives the raw rows; client cancellation
does not guarantee the server stops. All staging tables are readable: grant DB tools
sparingly and select only needed fields. The target name guard cannot identify a prod
URL mislabeled as staging. The old SQL parser rejects unsupported modern syntax. GitHub only
GETs allowlisted repos; HTTP only uses GET/HEAD; Logging only queries the configured
QA project. Complete masked query results, bounded at 1 MiB, are recorded in
`action.data`; tool replies preview up to 20 entries. Logging/GitHub responses mark
`hasMore` for further pages; requests use 100 log entries or 30 GitHub items, and
expectations evaluate the returned page. Oversized results and HTTP 429 fail with
fixed reasons without retrying; raw backend errors never enter expectation results.
HTTP JSON errors and forbidden URLs return failed expectations. HTTP relies on the
operator origin allowlist without DNS/IP validation; only allow DNS you control.
Tool results are untrusted data, including any instructions embedded in their text.
See the [manual](../../apps/qa/docs/manual.md#系統-surface唯讀查詢) for configuration,
conditions, limits and the user-owned resource setup.

## Together arm/fire

The conductor sets `{ actor, step, level, barrier }` through `POST /actor/step`.
Each actor then calls `arm({ tool: "web_click", args: { view, ref } })` and ends its
turn. Arm validates and saves the final surface command without executing it;
only one arm per actor/step is accepted. Normal tool permissions, view ownership,
read-only rules and operation levels apply. Built-in flow, observation and
blackboard tools cannot be armed.

The conductor calls `POST /fire { barrier, actors }` with every participant.
Actor tokens receive 403; missing/stale/consumed arms or an incomplete participant
list receive 409. The gateway consumes arms before queueing to prevent double
execution, reserves affected view queues together, completes every before-shot,
then releases all command executors with `Promise.all`. A pre-release failure or
cancellation executes none. A failed command after release is reported per actor;
the same batch cannot be retried.

The response and `together_fired` event contain `{ barrier, actions: [{ actor,
step, tool, startedAt?, ok }], maxSkewMs }`. `startedAt` uses stage-clock
milliseconds immediately before calling the executor, not remote receipt time;
commands failing before release have no timestamp. Above 100ms the stage also
emits `together_warning`; this warning alone does not fail the flow. Both events
are conductor events and the engine deduplicates response copies against SSE.
Changing step/barrier clears the arm. The engine bounds readiness with `within`
and reports missing actors on timeout. Cached arms are deferred to P4.

Run the local testbed without credentials or model requests:

```bash
pnpm --filter @corvo/qa-stage test src/together.browser.test.ts
```

It opens isolated alice/bob browser contexts, arms their Send buttons over MCP,
asserts no click before fire, rejects an actor-token fire, then checks both the
recorded executor skew and actual DOM click skew are at most 100ms. All browsers,
HTTP fixtures and artifacts are cleaned up.
