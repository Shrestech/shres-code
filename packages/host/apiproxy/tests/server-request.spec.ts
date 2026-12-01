/**
 * Server-request envelope serialization: one `JSON.stringify` per pushed frame,
 * shared by the queue's byte accounting and every carrier that writes the line.
 */

import { describe, expect, it, vi } from 'vitest'
import { RpcId } from '../src/api/rpc.ts'
import type { MuxFrame } from '../src/api/events.ts'
import { serverRequestBytes, serverRequestLine } from '../src/server-request.ts'

/** One frame in the shape the event streams push. */
function frame(payload: MuxFrame) {
  return { rpcId: RpcId('t-server-request'), payload }
}

describe('server-request serialization', () => {
  it('builds the envelope every carrier sends, without the NDJSON line break', () => {
    const line = serverRequestLine(frame({ type: 'session/jobs', sessionId: 'session-a' as never, jobs: [] }))
    expect(line).toBe('{"type":"server-request","rpcId":"t-server-request","method":"session/jobs","payload":{"type":"session/jobs","sessionId":"session-a","jobs":[]}}')
    expect(line.endsWith('\n')).toBe(false)
  })

  it('serializes one frame once, and counts exactly the bytes the carrier writes', () => {
    const toJSON = vi.fn(() => 'héllo…🙂')
    const payload = { type: 'session/projection', sessionId: 'session-b' as never, key: 'k', value: { toJSON }, seq: 3 }
    const pushed = frame(payload as unknown as MuxFrame)
    // The queue sizes a frame before the carrier writes it, and a reconnect
    // baseline can push the same frame through both paths.
    expect(serverRequestBytes(pushed)).toBe(serverRequestBytes(pushed))
    expect(serverRequestLine(pushed)).toBe(serverRequestLine(pushed))
    expect(toJSON).toHaveBeenCalledTimes(1)
    const line = serverRequestLine(pushed)
    expect(serverRequestBytes(pushed)).toBe(Buffer.byteLength(line, 'utf8') + 1)
    expect(serverRequestBytes(pushed)).toBe(Buffer.byteLength(`${line}\n`, 'utf8'))
  })
})
