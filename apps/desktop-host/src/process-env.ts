/**
 * Node-mode launch variables the Electron shell sets for the host child. They
 * are correct for this process and wrong for everything it spawns: a bash,
 * terminal, LSP, or test-runner child that inherits them runs as plain Node
 * instead of launching its own Electron application or `code` window, and a
 * Node child that inherits `NODE_COMPILE_CACHE` writes bytecode into the
 * shell's user-data cache for the rest of its life.
 * @module @shres-code/shres-code-desktop-host/process-env
 */

/**
 * Remove the Node-mode launch variables from a process environment. Node reads
 * `NODE_COMPILE_CACHE` and `ELECTRON_RUN_AS_NODE` before the entry module
 * runs, so the compile cache stays enabled and this process keeps running as
 * Node; only the children inherited after this call see a clean environment.
 * @param environment - environment to mutate; defaults to this process's own.
 */
export function scrubDesktopHostNodeMode(environment: NodeJS.ProcessEnv = process.env): void {
  delete environment.ELECTRON_RUN_AS_NODE
  delete environment.NODE_COMPILE_CACHE
}
