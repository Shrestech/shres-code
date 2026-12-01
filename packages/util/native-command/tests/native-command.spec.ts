import { describe, expect, it } from 'vitest'
import { nodeScriptInvocation, runNativeCommand } from '@shres-code/shres-code-native-command'

const node = process.execPath

describe('runNativeCommand', () => {
  it('captures utf8 stdout and stderr on exit 0', async () => {
    const result = await runNativeCommand(
      node,
      ['-e', 'process.stdout.write("out✓"); process.stderr.write("err")'],
      new AbortController().signal,
    )
    expect(result).toEqual({ stdout: 'out✓', stderr: 'err' })
  })

  it('rejects a non-zero exit with code, stdout, and stderr attached', async () => {
    const failure = await runNativeCommand(
      node,
      ['-e', 'process.stdout.write("partial"); process.stderr.write("boom"); process.exit(3)'],
      new AbortController().signal,
    ).then(() => { throw new Error('unexpected resolve') }, (error: unknown) => error)
    expect(failure).toMatchObject({ code: 3, stdout: 'partial', stderr: 'boom' })
    expect((failure as Error).cause).toBeInstanceOf(Error)
  })

  it('rejects a missing executable with the spawn ENOENT code', async () => {
    const failure = await runNativeCommand(
      'shres-definitely-missing-command',
      [],
      new AbortController().signal,
    ).then(() => { throw new Error('unexpected resolve') }, (error: unknown) => error)
    expect(failure).toMatchObject({ code: 'ENOENT' })
  })

  it('terminates the child when the signal aborts', async () => {
    const abort = new AbortController()
    const pending = runNativeCommand(node, ['-e', 'setTimeout(() => {}, 60_000)'], abort.signal)
    abort.abort()
    const failure = await pending.then(() => { throw new Error('unexpected resolve') }, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as { code?: unknown }).code).toBe('ABORT_ERR')
  })
})

/** Fake the Electron runtime version for the duration of one case. */
function withElectron<T>(version: string | undefined, run: () => T): T {
  if (version === undefined) {
    delete (process.versions as { electron?: string }).electron
    return run()
  }
  Object.defineProperty(process.versions, 'electron', { value: version, configurable: true })
  try {
    return run()
  } finally {
    delete (process.versions as { electron?: string }).electron
  }
}

describe('nodeScriptInvocation', () => {
  it('launches this process\'s own runtime unchanged when that runtime is Node', () => {
    const environment = { PATH: '/usr/bin' }
    expect(nodeScriptInvocation({ environment })).toEqual({ command: process.execPath, env: environment })
  })

  it('launches another executable unchanged even under Electron', () => {
    withElectron('44.4.0', () => {
      expect(nodeScriptInvocation({ command: '/bin/sh', environment: { PATH: '/usr/bin' } }))
        .toEqual({ command: '/bin/sh', env: { PATH: '/usr/bin' } })
    })
  })

  it('adds Node mode when this process is Electron and the child is its own binary', () => {
    const environment = withElectron('44.4.0', () => nodeScriptInvocation({ environment: { PATH: '/usr/bin' } }))
    expect(environment).toEqual({ command: process.execPath, env: { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' } })
  })

  it('defaults to this process\'s own runtime and environment', () => {
    const invocation = nodeScriptInvocation()
    expect(invocation.command).toBe(process.execPath)
    expect(invocation.env).toBe(process.env)
  })
})
