/**
 * Host subprocess plumbing: the shared no-shell `execFile` runner for
 * host-native OS integrations (the native directory chooser, the
 * open-with-default-application hand-off) and the launch invocation for
 * children that re-enter this process's own runtime. A library, not a plugin —
 * no ctx, no state, no events.
 * @module @shres-code/shres-code-native-command
 */

import { execFile } from 'node:child_process'

/** Testable command boundary; native implementations never invoke a shell. */
export type NativeCommandRunner = (
  command: string,
  args: readonly string[],
  signal: AbortSignal,
) => Promise<{ stdout: string; stderr: string }>

/**
 * Run a host command with utf8 stdio, abort propagation, and Windows hide.
 * @param command - executable path or PATH name.
 * @param args - argv (never a shell string).
 * @param signal - caller/connection lifetime; abort terminates the child.
 * @returns captured stdout/stderr on exit 0.
 */
export const runNativeCommand: NativeCommandRunner = (command, args, signal) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { encoding: 'utf8', signal, windowsHide: true },
      (error, stdout, stderr) => {
        if (error !== null) {
          const failure = Object.assign(new Error(error.message, { cause: error }), {
            code: error.code,
            stdout,
            stderr,
          })
          reject(failure)
          return
        }
        resolve({ stdout, stderr })
      },
    )
  })

/** How to launch a Node script with this process's own runtime. */
export interface NodeScriptInvocation {
  /** Executable to spawn. */
  readonly command: string
  /** Environment to spawn it with: the caller's, plus Node mode when this process is Electron. */
  readonly env: NodeJS.ProcessEnv
}

/** Options for {@link nodeScriptInvocation}. */
export interface NodeScriptInvocationOptions {
  /** Executable to launch; defaults to this process's own. */
  readonly command?: string
  /** Environment the child would otherwise inherit; defaults to this process's own. */
  readonly environment?: NodeJS.ProcessEnv
}

/**
 * Resolve how to launch a Node script with this process's own runtime.
 *
 * A packaged shres runs under Electron, where `process.execPath` is the
 * application binary: spawning it without `ELECTRON_RUN_AS_NODE` opens a second
 * application instead of running the script. The desktop host also removes that
 * variable from its own environment so children cannot inherit it, which makes
 * every launch of `process.execPath` inside the host responsible for setting
 * it. A child whose executable is anything else is left untouched, and an
 * environment that already names `ELECTRON_RUN_AS_NODE` keeps the caller's
 * value: this helper supplies the mode nobody stated.
 * @param options - executable to launch and the environment it would inherit.
 * @returns the executable and the environment to spawn it with.
 */
export function nodeScriptInvocation(options: NodeScriptInvocationOptions = {}): NodeScriptInvocation {
  const command = options.command ?? process.execPath
  const env = options.environment ?? process.env
  // Electron's runtime types are not in this package's TypeScript program.
  const electron = (process.versions as { electron?: string }).electron
  if (electron === undefined || command !== process.execPath) return { command, env }
  // A caller that names the variable has decided what the child should be;
  // this helper only supplies the mode nobody stated.
  if (env.ELECTRON_RUN_AS_NODE !== undefined) return { command, env }
  return { command, env: { ...env, ELECTRON_RUN_AS_NODE: '1' } }
}

/**
 * Remove the Node launch variables from a process environment. Node reads both
 * before the entry module runs, so a process that removes them after startup
 * keeps its compile cache and keeps running as Node; only the children it
 * inherits into afterwards are clean. The desktop host removes them so an
 * Electron application launched from the agent's shell opens its own window,
 * and the Windows ACL sandbox runner removes them because the confined command
 * inherits that runner's environment block.
 * @param environment - environment to mutate; defaults to this process's own.
 */
export function scrubNodeLaunchVariables(environment: NodeJS.ProcessEnv = process.env): void {
  delete environment.ELECTRON_RUN_AS_NODE
  delete environment.NODE_COMPILE_CACHE
}
