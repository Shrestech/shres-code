/**
 * NDJSON serialization of pushed event frames: the `server-request` envelope
 * every event carrier sends. A frame is minted once and pushed once, so the
 * text computed for the queue's byte accounting is the text the carrier writes;
 * memoizing it per frame keeps one `JSON.stringify` between the two.
 * @module @shres-code/shres-code-host-apiproxy/server-request
 */

import type { HostFrame, MuxFrame } from './api/events.ts'
import type { RpcRequest } from './api/rpc.ts'

/** Envelope text already produced for one pushed frame, kept until the frame is collected. */
const serverRequestTexts = new WeakMap<RpcRequest<MuxFrame | HostFrame>, string>()

/**
 * Serialize one pushed frame as its `server-request` envelope.
 * @param frame - one frame from an event stream.
 * @returns the JSON envelope without its NDJSON newline.
 */
export function serverRequestLine(frame: RpcRequest<MuxFrame | HostFrame>): string {
  const cached = serverRequestTexts.get(frame)
  if (cached !== undefined) return cached
  const envelope = {
    type: 'server-request' as const,
    rpcId: frame.rpcId,
    method: frame.payload.type,
    payload: frame.payload,
  }
  const text = JSON.stringify(envelope)
  serverRequestTexts.set(frame, text)
  return text
}

/**
 * Count one frame's serialized envelope plus the NDJSON newline that follows it
 * — the exact bytes a carrier writes for that frame.
 * @param frame - one frame from an event stream.
 * @returns the UTF-8 byte length of `serverRequestLine(frame) + '\n'`.
 */
export function serverRequestBytes(frame: RpcRequest<MuxFrame | HostFrame>): number {
  return Buffer.byteLength(serverRequestLine(frame), 'utf8') + 1
}
