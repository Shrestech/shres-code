/**
 * The host child must not pass the shell's Node-mode launch variables on to
 * anything it spawns, and must still run with the compile cache the shell
 * handed it.
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { scrubDesktopHostNodeMode } from '../src/process-env.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('host process environment', () => {
  it('removes the Node-mode launch variables and leaves every other entry alone', () => {
    const environment = {
      ELECTRON_RUN_AS_NODE: '1',
      NODE_COMPILE_CACHE: '/somewhere/host-compile-cache',
      PATH: '/usr/bin',
      SHRES_HOME: '/home',
    }
    scrubDesktopHostNodeMode(environment)
    expect(Object.keys(environment).sort()).toEqual(['PATH', 'SHRES_HOME'])
  })

  it('keeps the compile cache enabled while removing both variables', () => {
    const root = mkdtempSync(join(tmpdir(), 'shres-host-env-'))
    roots.push(root)
    const cache = join(root, 'host-compile-cache')
    const module = pathToFileURL(join(import.meta.dirname, '..', 'src', 'process-env.ts')).href
    const script = join(root, 'probe.mts')
    writeFileSync(script, [
      "import { getCompileCacheDir } from 'node:module'",
      'import { scrubDesktopHostNodeMode } from ' + JSON.stringify(module),
      'scrubDesktopHostNodeMode()',
      'console.log(JSON.stringify({ cache: getCompileCacheDir() ?? null, nodeCache: process.env.NODE_COMPILE_CACHE ?? null, runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null }))',
    ].join('\n'))
    const child = spawnSync(process.execPath, ['--import', 'tsx/esm', script], {
      cwd: import.meta.dirname,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_COMPILE_CACHE: cache },
      encoding: 'utf8',
    })
    expect(child.stderr).toBe('')
    const probe = JSON.parse(child.stdout.trim()) as {
      cache: string | null
      nodeCache: string | null
      runAsNode: string | null
    }
    // Node files the cache under a runtime-version subdirectory of the
    // directory the shell named.
    expect(probe.cache?.startsWith(cache + sep)).toBe(true)
    expect(probe).toMatchObject({ nodeCache: null, runAsNode: null })
  })
})
