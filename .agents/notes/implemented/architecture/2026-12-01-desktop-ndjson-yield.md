# Agent Note: Desktop NDJSON ingestion yields on a time budget

Status: implemented

## Problem

The desktop page reads session events as newline-delimited JSON on a fetch stream. The reader yielded with `setTimeout(0)` after every 32 lines so the renderer could paint. Chromium clamps nested timers to about 4ms, so a visible window topped out near 8,000 lines/s. With the default `backgroundThrottling`, a hidden or minimized Electron renderer fires about one timer per second, so the same reader fell to about 32 lines/s. The host still coalesces downlink bytes, and the API event queues still close a stream at 4,096 frames or 2 MiB ([desktop response pipe](2026-10-04-desktop-response-pipe.md)). A throttled reader fills those queues, the stream ends, and the client reconnects and rebuilds history.

## Decision

`WebApiClient` yields on elapsed parse time, not on a line count. The budget is `sliceBudgetMs` on the constructor, resolved once at construction, default 8ms — the same interval the desktop host uses to coalesce a quiet downlink. A visible document yields through `scheduler.yield` when the page has it, then `scheduler.postTask` at `user-visible` priority, then a `MessageChannel` macrotask. Those task sources are not timers, so the background timer floor does not pace them. A hidden document (`document.hidden`) does not yield; the reader keeps parsing until the chunk ends, and the next `reader.read()` still returns to the event loop between chunks. Malformed lines are still dropped, body end is still stream loss, and abort still cancels the reader.

The client connection plugin has no cordis Config. Reconnect tunables already live on `ConnectionConfig` for the same reason, and `timeoutMs` is already a constructor argument that `apply` leaves at its default. `sliceBudgetMs` follows that path. A shell that constructs `WebApiClient` can pass a budget. The desktop page does not, and the `__SHRES_TRANSPORT__` script stays a fetch carrier. This note owns the yield schedule. The [desktop response pipe](2026-10-04-desktop-response-pipe.md) still owns pipe flow control, coalescing, and the event-queue caps.

## Alternatives considered

- **Turn off `backgroundThrottling` on the Electron window.** That would stop the 1-second timer floor for the whole renderer. It would not remove the 4ms nested-timer clamp, and it would keep timers — and the rest of the page — running while the window is hidden.
- **Keep a fixed line count and switch only the yield primitive.** A 32-line slice is a few hundred microseconds of parsing, so a visible window would still yield far more often than it needs to paint, and a hidden window would still pay a macrotask per slice. The hidden window has nothing to paint.
- **Make `sliceBudgetMs` a cordis.yml field.** Nothing else on this client plugin is deployment config, and the desktop shell cannot set plugin config; it only injects the transport global. A constructor argument is the existing extension point.

## Consequences

A hidden desktop window ingests NDJSON at parse speed, so a burst does not wait out the timer floor and trip the 4,096-frame / 2 MiB event queue. A visible window still gets a paint opportunity about every 8ms of parsing. The first line of a chunk is not delayed to fill a slice. Operators do not set the budget in cordis.yml; callers pass `sliceBudgetMs` to `WebApiClient`.
