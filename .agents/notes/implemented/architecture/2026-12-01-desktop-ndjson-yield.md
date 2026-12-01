# Agent Note: Desktop NDJSON ingestion yields on a time budget

Status: implemented

## Problem

The desktop page reads session events as newline-delimited JSON on a fetch stream. A reader that waits on `setTimeout` between slices is paced by Chromium's timer clamp: about 4ms for a nested timer in the foreground, about one timer per second in a hidden or minimized Electron renderer (the default `backgroundThrottling`), and about one timer per minute after five minutes of intensive background throttling. The host coalesces downlink bytes, and the API event queues close a stream at 4,096 frames or 2 MiB ([desktop response pipe](2026-10-04-desktop-response-pipe.md)). A throttled reader fills those queues, the stream ends, and the client reconnects and rebuilds history. A chunk that is already queued resolves `reader.read()` as a microtask, so a drain that does not return to the task queue also blocks abort delivery, IPC, and `visibilitychange`.

## Decision

`WebApiClient` yields on elapsed time, not on a line count. The budget is the module constant `STREAM_SLICE_BUDGET_MS` (8), the same interval the desktop host uses to coalesce a quiet downlink. It is a scheduling heuristic, not a deployment setting: this client plugin has no cordis Config, the only production construction is `new WebApiClient(transport)`, and the desktop shell only injects the fetch carrier. The budget measures elapsed time since the previous yield, including work the consumer does while the generator is suspended, and it spans queued chunks. The clock resets only after a yield.

A visible document yields through `scheduler.yield` when the page has it, then `scheduler.postTask` at `user-visible` priority, then a `MessageChannel` macrotask. A hidden document (`document.hidden`) yields through a `MessageChannel` macrotask on the same budget and does not use the paint-task sources. Those task sources are not timers, so the background timer floor does not pace them. Malformed lines are dropped, body end is stream loss, and abort cancels the reader.

This note owns the yield schedule. The [desktop response pipe](2026-10-04-desktop-response-pipe.md) owns pipe flow control, coalescing, and the event-queue caps.

## Alternatives considered

- **Turn off `backgroundThrottling` on the Electron window.** That stops the timer floor for the whole renderer. It leaves the nested-timer clamp in place, and it keeps timers — and the rest of the page — running while the window is hidden.
- **Keep a fixed line count and switch only the yield primitive.** A short line slice yields far more often than a visible window needs to paint, and a hidden window pays a macrotask on that same short slice.
- **Skip yields while the document is hidden.** A chunk that is already queued makes `reader.read()` resolve as a microtask, so the drain holds the renderer task queue until the chunk ends. Abort, IPC, and `visibilitychange` wait behind it, and `document.hidden` cannot change during that drain.
- **Expose the budget as a constructor argument or a cordis.yml field.** Nothing else on this client plugin is deployment config, and the desktop shell cannot set plugin config. The interval matches the host coalesce period and is a scheduling heuristic.

## Consequences

A hidden desktop window ingests NDJSON without waiting on the timer floor, and it returns to the task queue about every 8ms of elapsed time, so a burst does not trip the 4,096-frame / 2 MiB event queue or monopolize the renderer. A visible window gets a paint opportunity on that same interval, including across queued chunks. The frame that exhausts a slice is delivered before the reader yields. Operators do not set the budget.
