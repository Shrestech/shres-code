# Agent Note: Desktop performance lane

Status: implemented

## Problem

Every performance number the repository owns measures the browser composition: [complex-history.perf.ts](../../../../apps/web/tests/complex-history.perf.ts) drives 500-turn history and 1,000 sessions through Playwright against a Vite-built frontend, and [reasoning-chunks.stress.ts](../../../../apps/web/stress-tests/reasoning-chunks.stress.ts) paces 100,000 reasoning chunks through a real Chromium. The Electron shell had no timing at all: [smoke-runtime.ts](../../../../apps/desktop/scripts/smoke-runtime.ts) boots the host child from Node with no window, and the [desktop workflow](../../../../.github/workflows/desktop.yml) only runs unit tests plus that smoke. Nothing measured how long the desktop application takes to reach a usable UI, what its renderer costs while streaming, or how a backgrounded window changes either — the questions a desktop shell exists to answer differently from a web page.

## Decision

`apps/desktop/tests/desktop.perf.ts`, run through `vitest.desktop.perf.config.ts` and the root `test:desktop:perf` script, launches the built shell with Playwright's `_electron` launcher against a disposable `$SHRES_HOME` and prints one `DESKTOP_PERF_RESULT` JSON record per scenario. It asserts structure only and never a duration: each storm reports the producer's own emitted count and must render its closing marker, and the restore scenario must still load 24 turns, expand to the fixture's 75, move the conversation away, and restore it.

Deterministic load arrives two keyless ways:

- **The client fixture transport.** `packages/client/connection` swaps its whole API client for an in-browser fake host when the page URL carries `?fixture`; `window.__fxTiming.startReasoningChunkStorm` then paces reasoning deltas through the same renderer the production transport feeds. The shell always loads `shres-app://app/index.html`, so the lane appends the query through the main process (`BrowserWindow.loadURL`), which also keeps the boot graph, the modules, and every plugin real.
- **The fixture's scripted history** (`fx-alpha`, 24 turns loaded out of 75) for the switch-back: expand to the full history with `Load earlier`, open a fresh session, then reopen the long session and time the restore.
- **Two fixture producers** added for the streaming scenarios, on the same `__fxTiming` backdoor the web stress lane uses: `fixtureSessions=N` lists N untitled bulk sessions under the fixture Workspace, and `startAgenticTurnStorm` opens one turn whose steps each close with a tool round. A mux-frame counter in the fixture's stream tap reports the frames the client actually consumed, so frames per second is a delivery rate, not a production rate.

Start phases still measure real work: the Electron main process, the host child over its framed pipes, and the client boot that fetches the boot graph and every plugin bundle through `shres-app://`. Everything else runs on the fixture, which replaces the HTTP client outright: no scenario exercises `readFetchStream`, the `WebApiClient` NDJSON body, its framing, or the api-proxy queue, so a change to the wire's yield path cannot be blamed or cleared by this lane. The lane measures six things:

| Scenario | Reported |
| --- | --- |
| Cold and warm start | launch, first window, host ready (application document commit), document load, settled client boot, first-contentful-paint; V8 script compile and run totals from CDP `Tracing` on a warm reload |
| Foreground storm | 20,000 chunks at 128 per 16 ms: lines/s, long tasks over 50 ms (count, total, max, p95), heartbeat lateness, page errors |
| Hidden storm | the same pacing with the window hidden, fewer chunks: the same numbers plus the window's own state and `document.visibilityState` |
| History restore | the fixture's 24-of-75-turn history expanded through `Load earlier`, a switch to a fresh session, and the time to reopen the long session, with the loaded turn counts asserted on both sides |
| Session-list storm | 1,000 sidebar rows (`?fixture&fixtureSessions=1000`) while one **non-current** session streams ~40,000 frames over 10 s and the open session stays idle: CDP `ScriptDuration`/`TaskDuration` deltas, delivered mux frames per second, long tasks, JS heap start/end |
| Agentic turn | one turn of 60 steps × 200 reasoning chunks with a bash tool round closing every step: total script/task time, a `ScriptDuration` delta sampled at each step boundary, long tasks, heap growth |

## Alternatives considered

**Reuse the web lanes' Vite/Chromium scaffold and open `shres-app://` in Playwright's Chromium.** Playwright's bundled Chromium cannot negotiate a custom scheme registered by Electron's `protocol.handle`, so the shell's own composition, IPC surface, and transport would all be simulated.

**Drive the storm through the real host transport with a mock LLM server.** The api-proxy frame queue (`DEFAULT_EVENT_QUEUE_MAX_FRAMES` = 4,096, `DEFAULT_EVENT_QUEUE_MAX_BYTES` = 2 MiB) only closes under a real host-to-client backlog, so this is the only way to measure the overflow close. It needs a streamable mock provider mounted in the desktop profile and a keyless credential path through `llm-deepseek`; the lane instead reports both facts as `null` so no reader mistakes a zero for a healthy pipe (see Deferred).

**Add a fixture flag to the shell.** An env-var app-URL override in `apps/desktop/src/main.ts` would make the fixture reachable without `app.evaluate`, but it adds a production switch that exists for one lane. Reloading through the main process needs no product change.

**Assert timing budgets like the stress lane's 250 ms.** A desktop shell's cold start depends on the machine's disk, signing state, and window server; a budget would gate CI on hardware it does not control. The lane reports and compares, as the web perf lane does.

## Consequences

A desktop regression has a number to move: start phases, stream cost, projection cost, and history restore are comparable across commits on one machine.

The lane costs wall clock: each scenario launches Electron, the generated development project is rebuilt per run, and the storms pace in real time. It therefore stays out of `pnpm run test`, out of every CI workflow, and out of the coverage gate.

Two environment facts the lane must own, both recorded in `apps/desktop/README.md`: the child environment strips every inherited `ELECTRON_*` variable (an ambient `ELECTRON_RUN_AS_NODE=1` turns the Electron binary into plain Node and the launch dies before a window exists), and the generated development project must live inside `apps/desktop/.desktop-build/` so that plugin rows declared beyond the hoisted link set resolve through the ordinary parent-directory `node_modules` walk.

The fixture transport produces frames inside the renderer, so the hidden-window scenario measures renderer cost only and cannot prove the host pipe's overflow behavior. Hiding the window also does not flip `document.visibilityState` in this Electron build: measured `isVisible()` false with `document.visibilityState` still `visible` and lines per second unchanged, and no DevTools visibility override exists to force the state, so the lane reports both facts instead of assuming a throttled run.

## How the numbers are bounded

Storm rates are capped by the fixture's own pacing (8,000 chunks/s in the foreground storm), because the fixture pumps with renderer timers: a rate below the cap means the page's timers or main thread fell behind, not that frames were dropped. Every phase time includes harness overhead — Playwright actionability, a 50–100 ms poll between state reads, and one CDP round trip per sample — so the numbers compare runs, not absolute user-visible latency. The 1,000-row sidebar record also cannot price row rendering: the sidebar virtualizes to a handful of rows, so that record prices the sidebar list model plus the non-current projection fold.

The fixture cannot acknowledge the first-run notice (its settings writes are rejected), so the notice keeps a full-window mask and leaves `#root` inert on every fixture load; the lane hides that one notice and drops the inert flag, as the web stress lane hides the fixture overlay.

## Measured baselines

One full run on the macOS arm64 development host (Electron 44.4.0, Node 26.5.0); repeat runs on one host spread by a few percent, so read these as one sample:

| Scenario | Numbers |
| --- | --- |
| Cold start | launch 660.5 ms, host ready 2,066.4 ms, document load 2,423.3 ms, settled client boot 2,458.7 ms, first-contentful-paint 240 ms |
| Warm start | launch 403.6 ms, host ready 1,591.5 ms, document load 1,841.3 ms, settled client boot 1,881.2 ms, first-contentful-paint 192 ms |
| Warm reload compilation | V8 compile 0.54 ms over 52 events, V8 run 112.0 ms over 321 events, reload to settled 178.9 ms |
| Foreground storm | 20,000 chunks in 2,589.7 ms (7,722.9 lines/s against an 8,000/s pacing cap), long tasks 0, heartbeat delay 1.6 ms |
| Hidden storm | 6,400 chunks in 833.7 ms (7,676.7 lines/s), long tasks 0 — window `isVisible()` false, `document.visibilityState` still `visible` |
| History restore | 24 loaded turns, expanded to 75 in 671.8 ms, switched away, reopened in 310.6 ms with the expanded window intact |
| Session-list storm | 1,000 sessions (7 rows in the document), 40,006 frames in 10,078.3 ms (3,969.5 frames/s): script 91.9 ms of 655.8 ms task time (14 %), layout 1.1 ms, style recalculation 116.5 ms, heap 29.6 → 34.8 MB, long tasks 0 |
| Agentic turn | 12,000 chunks in 10,335.8 ms (1,161.0 chunks/s): script 1,572.3 ms, task 3,266.4 ms, layout 171.8 ms, style recalculation 154.1 ms, heap 29.1 → 39.1 MB, long tasks 0; per-step script deltas 22.5–44.6 ms (mean 26.2), summing to the total |

Two readings worth keeping. The 1,000-row sidebar is cheap because it virtualizes: the document held 7 rows, so that record prices the sidebar list model plus the non-current projection fold, not row rendering. And the agentic turn's `markerRendered` is false because the closing marker lives in the last step's collapsed reasoning row, so completion rests on the producer's own state and the delivered frame count — the structural assertion for that scenario is the per-step sample count and the emitted total, not the marker.

## Deferred

A host-side storm: a mock streaming provider mounted in the desktop profile would exercise the api-proxy queue close and the client reconnect machine end to end, which is the one number this lane reports without being able to provoke.

A seeded 500-turn session on the real host path. Seeding works (`session-persistence-jsonl` lists the log), but the Web sidebar search matches titles inside known workspaces only, and the desktop window has no workspace picker a test can drive (`directory-picker-native` opens a native dialog). That variant needs a workspace-selection seam first.