/** Node-half composition diagnostics for package metadata and built client bundles. */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, type Fiber } from '@shres-code/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebServer, WebRoute } from '@shres-code/shres-code-host-webserver'
import { ClientModuleRegistry } from '../src/index.ts'

let root: string | undefined

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  root = undefined
})

/** Create a resolvable package whose client export points at the returned path. */
function writePackage(
  packageName: string,
  metadata: Record<string, unknown> = { shres: { client: { platform: 'web' } } },
): string {
  root ??= realpathSync(mkdtempSync(join(tmpdir(), 'shres-client-modules-')))
  const pkgRoot = join(root, 'node_modules', ...packageName.split('/'))
  const clientPath = join(pkgRoot, 'lib', 'client.js')
  mkdirSync(pkgRoot, { recursive: true })
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
    name: packageName,
    exports: {
      './client': './lib/client.js',
      './package.json': './package.json',
    },
    ...metadata,
  }))
  return clientPath
}

/** Construct the node-half service and capture its plugin-bundle route. */
function constructWithRoute(packageNames: string[]): { service: ClientModuleRegistry; route: WebRoute } {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(root!).href + '/'
  ctx.provide('loader', {
    *entries() {
      for (const packageName of packageNames) {
        yield { options: { name: packageName }, fiber: {}, disabled: false }
      }
    },
  })
  let route: WebRoute | undefined
  const webServer: Pick<WebServer, 'port' | 'register' | 'tapIndex'> = {
    port: 0,
    register: (candidate) => {
      if (candidate.path === '/plugins') route = candidate
      return () => {}
    },
    tapIndex: () => () => {},
  }
  ctx.provide('webServer', webServer as WebServer)
  const service = new ClientModuleRegistry(ctx)
  if (route === undefined) throw new Error('client bundle route was not registered')
  return { service, route }
}

/** Construct the node-half service over the enabled fixture entries. */
function construct(packageNames: string[]): ClientModuleRegistry {
  return constructWithRoute(packageNames).service
}

describe('client bundle activation', () => {
  it('allows sibling shres roles', () => {
    const currentName = '@fixture/current-client-field'
    const clientPath = writePackage(currentName, {
      shres: {
        bundle: { patch: './cordis.patch.yml' },
        client: { platform: 'web' },
        profile: { bundles: [] },
      },
    })
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = {}\n')
    expect(construct([currentName]).graph().entries.map(entry => entry.id)).toEqual([currentName])
  })

  it('groups missing bundles under one source-build instruction with a package/path list', () => {
    const firstName = '@fixture/missing-first'
    const secondName = '@fixture/missing-second'
    const firstPath = writePackage(firstName)
    const secondPath = writePackage(secondName)
    expect(() => construct([firstName, secondName])).toThrow([
      'client-modules: 2 client packages failed to compose:',
      '  client bundles not found; run `pnpm run build` before launch:',
      `    - package: ${firstName}`,
      `      path: ${firstPath}`,
      `    - package: ${secondName}`,
      `      path: ${secondPath}`,
    ].join('\n'))
  })

  it('does not report other bundle read failures as missing builds', () => {
    const packageName = '@fixture/unreadable-client'
    const clientPath = writePackage(packageName)
    mkdirSync(clientPath, { recursive: true })
    let thrown: unknown
    try {
      construct([packageName])
    } catch (error) {
      thrown = error
    }
    expect(String(thrown)).toContain('client-modules: 1 client package failed to compose:')
    expect(String(thrown)).toContain('  other failures:')
    expect(String(thrown)).toContain('EISDIR')
    expect(String(thrown)).not.toContain('pnpm run build')
  })

  it('serves the source map beside a registered client bundle', async () => {
    const packageName = '@fixture/source-map'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = {}\n')
    const map = '{"version":3,"sources":["src/client/index.tsx"]}\n'
    writeFileSync(`${clientPath}.map`, map)
    const { route } = constructWithRoute([packageName])
    let status = 0
    let headers: Record<string, string> | undefined
    let body = ''
    const response = {
      writeHead(nextStatus: number, nextHeaders?: Record<string, string>) {
        status = nextStatus
        headers = nextHeaders
        return response
      },
      end(chunk?: Uint8Array) {
        body = chunk === undefined ? '' : Buffer.from(chunk).toString('utf8')
        return response
      },
    } as unknown as ServerResponse

    await route.handler({
      method: 'GET',
      url: `/plugins/${packageName}/client.js.map`,
      headers: {},
    } as unknown as IncomingMessage, response)

    expect(status).toBe(200)
    expect(headers).toMatchObject({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-cache',
    })
    expect(headers?.etag).toMatch(/^"[0-9a-f]{12}"$/u)
    expect(body).toBe(map)
  })

  it('coalesces loader-settled flushes and drops one that outlives disposal', async () => {
    const packageName = '@fixture/delayed-flush'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = {}\n')
    const entries: Array<{ options: { name: string }; fiber: object; disabled: false }> = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let awaitCalls = 0
    const loader = {
      *entries() { yield* entries },
      async await() {
        awaitCalls += 1
        await gate
      },
    }
    const ctx = new Context()
    ctx.baseUrl = pathToFileURL(root!).href + '/'
    ctx.provide('loader', loader as never)
    ctx.provide('webServer', {
      port: 0,
      register: () => () => {},
      tapIndex: () => () => {},
    } as never)
    const fiber = await ctx.plugin(ClientModuleRegistry)
    const service = ctx.get('clientModules')
    if (service === undefined) throw new Error('client module service did not register')
    entries.push({ options: { name: packageName }, fiber: {}, disabled: false })
    const eventFiber = { entry: entries[0] } as unknown as Fiber
    ctx.emit('internal/plugin', eventFiber)
    ctx.emit('internal/plugin', eventFiber)
    await vi.waitFor(() => { expect(awaitCalls).toBe(1) })

    await fiber.dispose()
    release()
    await vi.waitFor(() => { expect(awaitCalls).toBe(1) })
    expect(service.graph().entries).toEqual([])
  })
})

/** Minimal ServerResponse capture for the bundle route. */
function captureResponse(): { res: ServerResponse; read(): { status: number; headers: Record<string, string>; body: string } } {
  const state = { status: 0, headers: {} as Record<string, string>, body: '' }
  const response = {
    writeHead(status: number, headers?: Record<string, string>) {
      state.status = status
      state.headers = headers ?? {}
      return response
    },
    end(chunk?: Uint8Array) {
      state.body = chunk === undefined ? '' : Buffer.from(chunk).toString('utf8')
      return response
    },
  }
  return { res: response as unknown as ServerResponse, read: () => state }
}

describe('client bundle caching', () => {
  const packageName = '@fixture/bundle-cache'
  const body = 'module.exports = {}\n'
  let service: ClientModuleRegistry
  let route: WebRoute
  let rev: string

  beforeEach(() => {
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, body)
    const built = constructWithRoute([packageName])
    service = built.service
    route = built.route
    const entry = service.graph().entries[0]
    if (entry === undefined) throw new Error('fixture bundle did not compose')
    rev = entry.rev
  })

  it('keeps a rev-addressed bundle URL immutable and revalidates a stale one', async () => {
    const addressed = captureResponse()
    await route.handler({
      method: 'GET',
      url: `/plugins/${packageName}/client.js?rev=${rev}`,
      headers: {},
    } as unknown as IncomingMessage, addressed.res)
    expect(addressed.read().status).toBe(200)
    expect(addressed.read().body).toBe(body)
    expect(addressed.read().headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(addressed.read().headers.etag).toBe(`"${rev}"`)

    const stale = captureResponse()
    await route.handler({
      method: 'GET',
      url: `/plugins/${packageName}/client.js?rev=stale`,
      headers: {},
    } as unknown as IncomingMessage, stale.res)
    expect(stale.read().headers['cache-control']).toBe('no-cache')
    expect(stale.read().body).toBe(body)
  })

  it('serves the body for a repeated or unknown validator header', async () => {
    const empty = captureResponse()
    await route.handler({
      method: 'GET',
      url: `/plugins/${packageName}/client.js?rev=${rev}`,
      headers: { 'if-none-match': [] },
    } as unknown as IncomingMessage, empty.res)
    expect(empty.read().status).toBe(200)
    expect(empty.read().body).toBe(body)

    const other = captureResponse()
    await route.handler({
      method: 'GET',
      url: `/plugins/${packageName}/client.js?rev=${rev}`,
      headers: { 'if-none-match': '"000000000000"' },
    } as unknown as IncomingMessage, other.res)
    expect(other.read().status).toBe(200)
    expect(other.read().body).toBe(body)
  })

  it('answers a matching if-none-match with an empty 304', async () => {
    const revalidated = captureResponse()
    await route.handler({
      method: 'GET',
      url: `/plugins/${packageName}/client.js?rev=${rev}`,
      headers: { 'if-none-match': [`"${rev}"`] },
    } as unknown as IncomingMessage, revalidated.res)
    expect(revalidated.read().status).toBe(304)
    expect(revalidated.read().body).toBe('')
    expect(revalidated.read().headers.etag).toBe(`"${rev}"`)
  })

  it('serves the same validators through the carrier-agnostic fetchBundle face', async () => {
    const fresh = await service.fetchBundle(new Request(`https://desktop.invalid/plugins/${packageName}/client.js?rev=${rev}`))
    expect(fresh.status).toBe(200)
    expect(fresh.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(await fresh.text()).toBe(body)

    const revalidated = await service.fetchBundle(new Request(`https://desktop.invalid/plugins/${packageName}/client.js?rev=${rev}`, {
      headers: { 'if-none-match': `"${rev}"` },
    }))
    expect(revalidated.status).toBe(304)
    expect(await revalidated.text()).toBe('')

    const head = await service.fetchBundle(new Request(`https://desktop.invalid/plugins/${packageName}/client.js`, { method: 'HEAD' }))
    expect(head.status).toBe(200)
    expect(head.headers.get('cache-control')).toBe('no-cache')
    expect(await head.text()).toBe('')

    // A carrier that asks without a validator always gets the bytes: a 304 is
    // only ever the answer to a request that already holds this body.
    const unvalidated = await service.fetchBundle(new Request(`https://desktop.invalid/plugins/${packageName}/client.js`))
    expect(unvalidated.status).toBe(200)
    expect(await unvalidated.text()).toBe(body)
    const stale = await service.fetchBundle(new Request(`https://desktop.invalid/plugins/${packageName}/client.js`, {
      headers: { 'if-none-match': '"000000000000"' },
    }))
    expect(stale.status).toBe(200)
    expect(await stale.text()).toBe(body)
  })
})
