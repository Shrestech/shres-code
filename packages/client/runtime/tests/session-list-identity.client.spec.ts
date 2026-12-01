/**
 * List projection identity and publication budget.
 * A projection storm on one session must not rebuild every row or publish
 * once per frame when animation frames are coalesced.
 */
import { Context } from '@shres-code/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionId, WorkspaceId, WorkspaceView } from '@shres-code/shres-code-api-remotes/client'
import { SessionRuntime } from '../src/client/sessions/service.ts'
import { WorkspaceRuntime } from '../src/client/workspaces/service.ts'
import { FakeApiClient, fakeRemote, ok } from './fake-api.client.ts'

const sid = (id: string): SessionId => id as SessionId

async function listed(count: number): Promise<{ svc: SessionRuntime; api: FakeApiClient }> {
  const ctx = new Context()
  const api = new FakeApiClient()
  const svc = new SessionRuntime(ctx, api, fakeRemote())
  api.onList = () => Promise.resolve(ok({
    items: Array.from({ length: count }, (_, index) => ({
      sessionId: sid(`s${String(index)}`),
      updatedAt: index + 1,
      running: false,
      blank: false,
    })),
  }) as never)
  await svc.refresh()
  await Promise.resolve()
  return { svc, api }
}

function project(svc: SessionRuntime, sessionId: string, seq: number, value: string, key = 'title'): void {
  svc.handleMuxEnvelope({
    rpcId: `p${String(seq)}` as never,
    payload: {
      type: 'session/projection',
      sessionId: sid(sessionId),
      key,
      value,
      seq,
    } as never,
  })
}

describe('session list projection identity', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reuses unchanged summaries and the ids array when one row title changes', async () => {
    const { svc } = await listed(4)
    const before = svc.list.getSnapshot()
    const catalogs = before.subagentsByParent
    const jobs = before.jobsBySession
    project(svc, 's0', 1, 'Renamed')
    await Promise.resolve()
    await Promise.resolve()
    const after = svc.list.getSnapshot()
    expect(after.byId[sid('s0')]?.displayTitle).toBe('Renamed')
    expect(after.byId[sid('s0')]).not.toBe(before.byId[sid('s0')])
    expect(after.byId[sid('s1')]).toBe(before.byId[sid('s1')])
    expect(after.byId[sid('s2')]).toBe(before.byId[sid('s2')])
    expect(after.byId[sid('s3')]).toBe(before.byId[sid('s3')])
    expect(after.ids).toBe(before.ids)
    expect(after.subagentsByParent).toBe(catalogs)
    expect(after.jobsBySession).toBe(jobs)
  })

  it('does not publish a projection frame whose seq does not win', async () => {
    const { svc } = await listed(2)
    project(svc, 's0', 3, 'Kept')
    await Promise.resolve()
    await Promise.resolve()
    const published = svc.list.getSnapshot()
    let publications = 0
    const stop = svc.list.subscribe(() => { publications += 1 })
    project(svc, 's0', 2, 'Stale')
    project(svc, 's0', 3, 'Replay')
    await Promise.resolve()
    await Promise.resolve()
    expect(publications).toBe(0)
    expect(svc.list.getSnapshot()).toBe(published)
    expect(svc.list.getSnapshot().byId[sid('s0')]?.displayTitle).toBe('Kept')
    stop()
  })

  it('publishes one list update per animation frame for a storm on a non-current session', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    const { svc } = await listed(32)
    const before = svc.list.getSnapshot()
    let publications = 0
    let summariesReplaced = 0
    const stop = svc.list.subscribe(() => {
      publications += 1
      const next = svc.list.getSnapshot()
      for (const id of next.ids) {
        if (next.byId[id] !== before.byId[id]) summariesReplaced += 1
      }
    })
    for (let seq = 1; seq <= 40; seq++) {
      project(svc, 's0', seq, `title ${String(seq)}`)
      await Promise.resolve()
    }
    expect(publications).toBe(0)
    expect(frames.length).toBeGreaterThan(0)
    for (const callback of frames) callback(0)
    await Promise.resolve()
    expect(publications).toBe(1)
    expect(summariesReplaced).toBe(1)
    expect(svc.list.getSnapshot().ids).toBe(before.ids)
    expect(svc.list.getSnapshot().byId[sid('s1')]).toBe(before.byId[sid('s1')])
    expect(svc.list.getSnapshot().byId[sid('s0')]?.displayTitle).toBe('title 40')
    stop()
  })

  it('keeps the job map identity when a projection lands and replaces it when jobs change', async () => {
    const { svc } = await listed(2)
    svc.handleMuxEnvelope({
      rpcId: 'jobs' as never,
      payload: {
        type: 'session/jobs',
        sessionId: sid('s1'),
        jobs: [{ jobId: 'j1', title: 'one', status: 'running' }],
      } as never,
    })
    await Promise.resolve()
    const jobs = svc.list.getSnapshot().jobsBySession
    expect(jobs[sid('s1')]).toHaveLength(1)
    project(svc, 's0', 1, 'Named')
    await Promise.resolve()
    await Promise.resolve()
    expect(svc.list.getSnapshot().jobsBySession).toBe(jobs)
    svc.handleMuxEnvelope({
      rpcId: 'jobs-2' as never,
      payload: { type: 'session/jobs', sessionId: sid('s1'), jobs: [] } as never,
    })
    await Promise.resolve()
    expect(svc.list.getSnapshot().jobsBySession).not.toBe(jobs)
    expect(svc.list.getSnapshot().jobsBySession[sid('s1')]).toBeUndefined()
  })

  it('reuses an ancestor summary when a descendant title changes and clears the running count when the child stops', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const svc = new SessionRuntime(ctx, api, fakeRemote())
    api.onList = () => Promise.resolve(ok({
      items: [
        { sessionId: sid('parent'), updatedAt: 1, running: false, blank: false },
        {
          sessionId: sid('child'), updatedAt: 2, running: true, blank: false,
          parentSessionId: sid('parent'), origin: 'subagent' as const,
        },
      ],
    }) as never)
    await svc.refresh()
    await Promise.resolve()
    const parent = svc.list.getSnapshot().byId[sid('parent')]
    expect(parent?.runningDescendantCount).toBe(1)
    project(svc, 'child', 1, 'Child title')
    await Promise.resolve()
    await Promise.resolve()
    expect(svc.list.getSnapshot().byId[sid('parent')]).toBe(parent)
    expect(svc.list.getSnapshot().byId[sid('child')]?.displayTitle).toBe('Child title')
    svc.handleHostEnvelope({
      rpcId: 'idle' as never,
      payload: { type: 'host/session-status', sessionId: sid('child'), running: false } as never,
    })
    await Promise.resolve()
    expect(svc.list.getSnapshot().byId[sid('parent')]?.runningDescendantCount).toBe(0)
    expect(svc.list.getSnapshot().byId[sid('parent')]).not.toBe(parent)
  })

  it('replaces the ids array when one session takes another slot', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const svc = new SessionRuntime(ctx, api, fakeRemote())
    const row = (id: string, updatedAt: number) => ({
      sessionId: sid(id), updatedAt, running: false, blank: false,
    })
    api.onList = () => Promise.resolve(ok({ items: [row('a', 1), row('b', 2)] }) as never)
    await svc.refresh()
    await Promise.resolve()
    const ids = svc.list.getSnapshot().ids
    const kept = svc.list.getSnapshot().byId[sid('b')]
    api.onList = () => Promise.resolve(ok({ items: [row('b', 2), row('c', 3)] }) as never)
    await svc.refresh()
    await Promise.resolve()
    expect(svc.list.getSnapshot().ids).not.toBe(ids)
    expect(svc.list.getSnapshot().ids.map(String)).toEqual(['b', 'c'])
    expect(svc.list.getSnapshot().byId[sid('b')]).toBe(kept)
    expect(svc.list.getSnapshot().byId[sid('a')]).toBeUndefined()
  })

  it('does not republish the workspace list when a session title changes', async () => {
    const ctx = new Context()
    const api = new FakeApiClient()
    const sessions = new SessionRuntime(ctx, api, fakeRemote())
    const workspaces = new WorkspaceRuntime(ctx, api, sessions)
    const workspaceId = 'w' as WorkspaceId
    const row: WorkspaceView = {
      workspaceId, path: '/w/w', title: 'w', sessionIds: [sid('s0')],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    api.onWorkspaceList = () => Promise.resolve(ok({ items: [row] }) as never)
    api.onList = () => Promise.resolve(ok({
      items: [{ sessionId: sid('s0'), updatedAt: 5, running: false, blank: false }],
    }) as never)
    await workspaces.refresh()
    await sessions.refresh()
    await Promise.resolve()
    const before = workspaces.list.getSnapshot()
    expect(before.baselinesReady).toBe(true)
    expect(before.recentWorkspaceId).toBe(workspaceId)
    project(sessions, 's0', 1, 'Renamed')
    await Promise.resolve()
    await Promise.resolve()
    expect(workspaces.list.getSnapshot()).toBe(before)
  })
})
