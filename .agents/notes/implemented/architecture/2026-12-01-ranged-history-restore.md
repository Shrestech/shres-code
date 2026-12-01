# Agent Note: Ranged history reads restore a released window in one round trip

Status: implemented

## Problem

Returning to a released Session restored its window one page at a time. `openHistory` in `packages/client/runtime/src/client/sessions/session.ts` read the tail page, then looped `session.history({ beforeSeq, maxMessages })` while the window's oldest seq stayed above the remembered released base. Every additional page was a separate round trip whose `beforeSeq` depended on the response before it, so a user who had paged back four times paid four serialized round trips before the conversation reappeared — each one a full client/host hop for a page the client could have asked for up front.

The host could already serve any window: `paginate` cuts one contiguous page from a snapshot of the log. What it could not do was cut several pages in one call, because the client had no way to say how far back it needed to go.

## Decision

`session.history` and `subagent.history` accept an optional `toSeq`: the oldest seq the read must reach before it may stop. `historyRead` in `packages/host/apiproxy/src/api-proxy.ts` cuts consecutive pages with `paginate` over the single event array `historyCutOf` took, concatenates them oldest-first, and answers one contiguous window whose `hasMore` describes what remains older than the window's oldest seq. `historyPage`'s old job — render one page — is now the first iteration of that loop, so a read without `toSeq` is byte-for-byte what it was.

Presenters run against the whole returned window, not against the page an entry landed on, so a tool result pairs with its call wherever the page boundary fell inside one response. A call served by an earlier response stays outside the pairing window, which is the same limit a single-page read has always had.

Pages are contiguous by construction rather than by stitching. Every cut filters the same frozen array by seq, so no event can be appended between two cuts and no page boundary can drift; a host-side guard rejects a page that does not end one seq under the previous cut, and the client rejects a window whose events are not one dense seq run before installing it. Both checks state the same invariant from the side that would have to live with a violation: the host cannot answer a holed window, and the client will not render one.

The response is bounded by two validated Config fields rather than by whatever a caller asks for, because a page count alone bounds nothing: `maxMessages` counts messages, and one message carries whatever tool output it produced. `historyRangeMaxPages` (default 16) caps how many pages a read cuts; `historyRangeMaxBytes` (default 2 MiB of approximate serialized event bytes) caps how large those pages may get, measured per page as the read goes and stopping it after the page that takes the total past the budget. The first page is always served, so the response is never empty and a client always has a window to advance from, even when one page alone exceeds the budget. The request's own `maxMessages` is bounded at the wire by `HISTORY_MAX_MESSAGES_PER_PAGE` (1000), so no caller can turn one page into the whole log. Neither bound is a silent truncation: `hasMore` stays true and the client asks for another range from the oldest seq it received. Both bounds are deployment-varying — a deployment serving long conversations raises them — so they are plugin config fields, not constants, and the client has no say in them.

`session.history` remains the only home for transcript reads. The alternative — a separate `session.historyRange` method returning `pages: [{ events, hasMore }]` — would have duplicated the request payload, the value schema, the value schema's second-level client parse, the fetch dispatch row, and both handler arms to express a parameter on a read that already existed. The client never used per-page structure: it concatenates pages in seq order and installs one window, and the host already returns `hasMore` for the window it actually served. One optional field and one shared helper carry the same capability.

The second `openHistory` call in `doOpen` stays. It is not a duplicate of the first read: it repairs events the host appended between the first read's cut and the mux subscription that followed it, which no stream frame ever delivered (the subscription baseline reports a `lastSeq` past the window tail precisely so the client can tell). It now costs one ranged round trip instead of one per page, and it fires only when that baseline is ahead of the installed window.

## Alternatives considered

- **A separate `session.historyRange` RPC returning per-page structure.** Two method rows, two payload schemas, two value schemas, two dispatch rows, and two client parse rows for a parameter on an existing read. The client consumes no per-page structure.
- **Keep the client loop and prefetch pages in parallel.** The pages are not independent: each `beforeSeq` is the previous page's first seq, so parallel requests would have to guess boundaries and discard the guesses that do not stitch.
- **Move paging state to the host (a cursor the client advances).** A cursor is a second source of truth for a window the client already tracks, and it would have to be invalidated by the same generation rules the client applies to its own reads.
- **Bound the range by pages only.** A page count multiplies whatever the log contains: message-boundary pages hold full tool output, so 16 pages of large results can be tens of megabytes in one response — one host stringify, one renderer parse, and one window install of a size nothing bounds.
- **Bound the range by bytes only.** The byte budget stops adding pages, but it cannot stop the page it is measuring: the first page is served whatever it weighs, so the page count stays as the cheap outer bound.
- **Let the client choose the bounds.** Caller-chosen bounds are an unbounded read with extra steps; the deployment owns how much transcript one response may carry.
- **Render each page against itself.** It makes view output depend on where a page boundary fell inside one response, so the same transcript read at two page sizes would pair tool calls differently.

## Consequences

Returning to a released Session costs one history round trip instead of `1 + k`, where `k` is the number of pages an earlier visit had loaded. In the desktop performance lane's fixture restore (a 75-turn transcript expanded through the Load earlier button, then switched away and reopened), the built lane issues **1** `session.history` call after the change and **4** before it; the same measurement shows the gap-repair read never firing on this path. Wall-clock restore time does not move measurably in that lane (302-315 ms across runs, before and after): its carrier is in-process, so a removed round trip costs a few milliseconds against a restore dominated by assembling and rendering the window, and the saving scales with the carrier's per-hop cost rather than with anything this lane can isolate.

The host now does the multi-cut work the client used to do across round trips, so one request holds a snapshot for as long as its cuts take. That is cheap next to the round trips it replaces, and it is bounded by construction: the page cap ends the loop, and the byte budget ends it one page later at most — the read measures only pages it may still build on, so a single-page read never pays for a size it cannot use.

A deployment that lowers either bound below what a client's expanded window needs gets the same window, at the cost of one further ranged round trip per bound reached; a deployment that sets `historyRangeMaxBytes` to `0` serves one page per read. `subagent.history` gained `toSeq` because `Session.history` routes addressed sessions there, and the client sends it on the same restore path — the runtime spec pins the addressed call carrying both `beforeSeq` and `toSeq` on its continuation; without it, subagent transcripts would have kept the serialized restore.

Coverage: `api-proxy-view` (contiguity across boundaries, page-cap truncation, a byte budget that serves one page, a budget equal to one page still collecting the page that passes it, an oversized page served alone, and a result pairing with a call on an older page of the same response), `api-proxy-cold` (a ranged read over a detached persisted prefix), `api-proxy-projections` (a ranged tail read carries the block, a ranged older read does not), `api-proxy-subagents` (one inspection answers a ranged child read), `session-export` (both config defaults and their validation, including a zero byte budget), `rpc-schemas` (the payload field and the per-page `maxMessages` ceiling), the runtime `session.client` specs (one ranged call on restore, the ranged continuation at a bound, the addressed subagent restore, and the rejection of a holed window), and `fixture.client` (the fixture mirrors the ranged contract, both bounds included).

`inspectApiRemoteSession` in `packages/api/remotes/src/agent-lookup.ts` keeps reading the whole persisted log: it resolves an identity and the composition that log was produced under, never a page of transcript, so it has no sequential reads to collapse.

## Related

The released-window decision this refines is [bounded work and retention during long desktop chats](2026-11-08-desktop-long-chat-performance.md); that note's statement that returning to an expanded session fetches back to its earliest loaded sequence now describes the ranged read.
