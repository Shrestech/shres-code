# Agent Note: One serialization per pushed event frame

Status: implemented

## Problem

Every event frame was serialized twice in the host. The event queue sized each frame by building its `server-request` envelope and `JSON.stringify`ing it, because the queue's byte limit is exact; the carrier then built the same envelope again and stringified it to write the line. A streaming turn pays that twice per token frame, in the process that also runs the agent loop.

## Decision

[server-request.ts](../../../../packages/host/apiproxy/src/server-request.ts) owns the envelope text. `serverRequestLine` serializes a frame once and memoizes the result against the frame object — a frame is minted once and pushed once, so the text the queue measured is the text every carrier writes. `serverRequestBytes` charges `Buffer.byteLength(line) + 1`, which is exactly the bytes of the NDJSON line a carrier emits, so the queue's limit keeps its meaning. The desktop downlink and the fetch carrier's SSE route both write that text; the desktop one adds only the line break. Only `serverRequestLine` leaves the package: carriers need the text, and the byte count stays the queue's own accounting.

## Alternatives considered

**Carry the text through the event stream.** The streams yield `RpcRequest<Frame>`; returning a wrapper would change the contract every consumer reads, including carriers this change does not own.

**Serialize at mint time in the frame helper.** The queue is the only place that needs a size, and a minted frame is not always pushed (a subscriber lookup can reject it first). Memoizing in the serializer keeps the cost on the first consumer that needs it.

**Recompute the size from a cheaper estimate.** The byte limit is a memory bound on retained frames; an estimate would let a large multibyte payload past it.

**Charge the queue for the text as well as the frame.** The limit counts the serialized envelope, which is what overflow is about; the retained frame object is the producer's own memory. The doubled footprint is documented on `eventQueueMaxBytes` instead of halving the effective cap.

## Consequences

Each event frame is serialized once; the queue's accounting and every carrier read the same text. The memo lives as long as the frame does and is keyed by object identity, so a frame retained by a slow consumer keeps its own text rather than a shared copy — which is why a queue at `eventQueueMaxBytes` holds roughly twice that many bytes of memory, stated in the option's own contract. The WebSocket downlink in [shres-client-connection](../../../../packages/client/connection/src/websocket-downlink.ts) still builds its own envelope; moving it onto this serializer is the follow-up that completes the convergence.
