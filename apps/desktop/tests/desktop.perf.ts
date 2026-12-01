// Opt-in automated desktop performance lane (Agent Note:
// .agents/notes/implemented/testing/2026-12-01-desktop-performance-lane.md).
// It launches the real Electron shell through Playwright's _electron launcher
// against a disposable SHRES_HOME, drives deterministic keyless load into the
// renderer, and prints measured numbers. Nothing here asserts a duration: host
// speed is not a correctness contract, so the assertions only keep fixtures,
// storm pacing, and restore targets from silently shrinking.
//
// Load arrives through the client's own ?fixture transport
// (packages/client/connection): the same in-browser fake host the web perf and
// stress lanes use, so every scenario runs keyless and every number is
// reproducible. Start phases still measure the real Electron main process, the
// real host child over its framed pipes, and the real client boot.
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { ConsoleMessage, ElectronApplication, Page } from 'playwright'
import { _electron } from 'playwright'
import { describe, expect, it } from 'vitest'
import { prepareDevelopmentProject } from '../scripts/development-project.ts'

const APP_ROOT = resolve(import.meta.dirname, '..')
const REPOSITORY_ROOT = resolve(APP_ROOT, '..', '..')

/** Documents the shell serves: the recovery page first, the application after the host is ready. */
const APPLICATION_URL = 'shres-app://app/index.html'
/** The same document through the client fixture transport (a browser-side fake host). */
const FIXTURE_URL = APPLICATION_URL + '?fixture'
/** Settles only after boot.tsx flips the settled signal and the assembled app frame mounts. */
const SETTLED_SELECTOR = '[class*="frame"]'
/** Chat surface carrying the loaded-window turn count. */
const CHAT_FLOW_SELECTOR = '[data-chat-flow]'
/** Session the in-browser fixture carries a 75-turn history for. */
const FIXTURE_SESSION_ID = 'fx-alpha'
/**
 * First-run notice version the disposable settings document acknowledges.
 * Mirrors WELCOME_NOTICE_VERSION in packages/client/ui-settings-models; drift
 * makes the notice reappear and the lane dismisses it by click instead.
 */
const WELCOME_NOTICE_VERSION = '2026-08-13.1'

const LAUNCH_TIMEOUT_MS = 180_000
const BOOT_TIMEOUT_MS = 300_000
/** Give-up bound for one storm: pacing time plus generous renderer headroom. */
const STORM_TIMEOUT_MS = 600_000
const UI_TIMEOUT_MS = 60_000

/** Storm pacing shared by both window states: 8 chunks per millisecond of pacing. */
const STORM_PACING = { chunksPerInterval: 128, intervalMs: 16 } as const
/** Foreground storm: the full 20,000-chunk run the renderer must keep up with. */
const STORM_FOREGROUND = { ...STORM_PACING, chunkCount: 20_000 } as const
/**
 * Hidden-window storm: fewer chunks because a backgrounded renderer throttles
 * its timers to one interval per second, which would stretch the foreground
 * count into a thirteen-minute run. Both scenarios report lines per second.
 */
const STORM_HIDDEN = { ...STORM_PACING, chunkCount: 6_400 } as const

/** V8 tracing categories carrying script compile and evaluation events. */
const V8_TRACE_CATEGORIES = 'v8,v8.compile,disabled-by-default-v8.compile,v8.execute'

interface StartPhases {
  readonly launchMs: number
  readonly firstWindowMs: number
  readonly startupDocumentUrl: string
  /** Application document commit: the host answered ready and the window navigated. */
  readonly hostReadyMs: number
  /** Application document reached its load event. */
  readonly didFinishLoadMs: number
  /** The client boot settled and the assembled app frame mounted. */
  readonly clientSettledMs: number
  /** first-contentful-paint, relative to the application document. */
  readonly firstContentfulPaintMs: number | null
}

interface Shell {
  readonly app: ElectronApplication
  readonly page: Page
  readonly start: StartPhases
}

interface StormReport {
  /** Main-process window facts observed immediately before the storm started. */
  readonly window: { readonly visible: boolean; readonly minimized: boolean }
  readonly chunkCount: number
  readonly chunksPerInterval: number
  readonly intervalMs: number
  readonly emitted: number
  readonly wallMs: number
  readonly linesPerSecond: number
  readonly visibilityState: string
  readonly longTasks: number
  readonly longTaskTotalMs: number
  readonly longTaskMaxMs: number
  readonly longTaskP95Ms: number
  readonly maxHeartbeatDelayMs: number
  readonly heartbeatSamples: number
  readonly overflowCloseLines: number
  readonly reconnectLines: number
  readonly consoleWarnings: number
  readonly pageErrors: number
  readonly markerRendered: boolean
}

interface StormScenario {
  readonly chunkCount: number
  readonly chunksPerInterval: number
  readonly intervalMs: number
}

interface ScriptCompilation {
  readonly compileMs: number
  readonly compileEvents: number
  readonly runMs: number
  readonly runEvents: number
  readonly navigationToSettledMs: number
  readonly traces: number
}

interface ConsoleWatch {
  readonly warnings: string[]
  readonly errors: string[]
  stop(): void
}

interface DisposableWorld {
  readonly home: string
  /** Disposable build-tree root holding the generated development project. */
  readonly projectRoot: string
  readonly project: string
  readonly workspace: string
  readonly userData: string
  readonly environment: Record<string, string>
}

function rounded(value: number): number {
  return Math.round(value * 1_000) / 1_000
}

function since(started: number): number {
  return rounded(performance.now() - started)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => { setTimeout(resolveDelay, ms) })
}

/**
 * Build the Electron child environment over a disposable home, modeled on the
 * packaged smoke's isolation: no inherited Shres, key, or home variable reaches
 * the app, so a run cannot read a real profile or spend a real credential.
 * @param home - disposable harness home owning every Shres path this run touches.
 * @param project - generated development project the host child boots.
 * @param hostInspectPort - free TCP port for the host child inspector.
 * @returns the child environment for the Electron launch.
 */
function disposableEnvironment(home: string, project: string, hostInspectPort: number): Record<string, string> {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => (
    typeof value === 'string'
    && name !== 'NODE_OPTIONS' && name !== 'NODE_PATH'
    && name !== 'HOME' && name !== 'USERPROFILE' && name !== 'HOMEDRIVE' && name !== 'HOMEPATH'
    // ELECTRON_RUN_AS_NODE turns the Electron binary into plain Node and the
    // launch fails before a window exists; the other ELECTRON_ overrides (user
    // data, cache, dist path) must not leak between runs either.
    && !name.startsWith('ELECTRON_')
    && !name.startsWith('SHRES_')
    && !name.startsWith('XDG_')
    && !/^(?:npm|pnpm|corepack)_/iu.test(name)
    && !/(?:key|token|secret|password|credential)/iu.test(name)
  )))
  return {
    ...inherited,
    HOME: home,
    USERPROFILE: home,
    SHRES_HOME: home,
    SHRES_AGENTS_HOME: join(home, 'agents'),
    SHRES_TELEMETRY_DISABLED: '1',
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    SHRES_DESKTOP_RUNTIME_DIR: project,
    // The host child runs under plain Node, exactly as the development launcher does.
    SHRES_DESKTOP_NODE_BINARY: process.execPath,
    // The shell passes --allow-linked-profile to the host child exactly when an
    // inspector port is configured (apps/desktop/src/host-process.ts), and an
    // unpackaged run boots this workspace's linked development project, so the
    // lane must supply the port the development launcher always sets.
    SHRES_DESKTOP_HOST_INSPECT_PORT: String(hostInspectPort),
    SHRES_DESKTOP_OPEN_DEVTOOLS: '0',
    ELECTRON_ENABLE_LOGGING: '1',
  }
}

function requireArtifact(path: string, hint: string): void {
  if (!existsSync(path)) throw new Error('desktop perf: missing ' + path + ' - ' + hint)
}

/**
 * Reserve an OS-assigned free TCP port for the host child's inspector.
 * @returns a port the caller can hand to the child immediately.
 */
function probeFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      if (address === null || typeof address === 'string') {
        probe.close()
        reject(new Error('desktop perf: no inspector port was assigned'))
        return
      }
      const { port } = address
      probe.close(() => { resolvePort(port) })
    })
  })
}

function packageVersion(path: string): string {
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown }
  if (typeof manifest.version !== 'string') throw new Error('desktop perf: ' + path + ' declares no version')
  return manifest.version
}

/**
 * Create the disposable home, generated development project, and Electron user
 * data directory one benchmark run owns.
 * @param label - distinguishing prefix for the temporary home directory.
 * @returns paths and the child environment.
 */
async function createWorld(label: string): Promise<DisposableWorld> {
  const home = await mkdtemp(join(tmpdir(), 'shres-desktop-perf-' + label + '-'))
  // The generated project must sit inside the repository build tree, exactly
  // where the development launcher puts it: plugin rows that the bundle
  // manifests declare beyond the hoisted link set (jspace-advisor, for one)
  // resolve through the ordinary parent-directory node_modules walk.
  const projectRoot = join(APP_ROOT, '.desktop-build', 'perf', label)
  const project = join(projectRoot, 'project')
  const workspace = join(home, 'workspace')
  const userData = join(home, 'electron-user-data')
  await mkdir(workspace, { recursive: true })
  // Pre-acknowledge the first-run notice, exactly as the web e2e scaffold
  // does, so its modal mask never stands between the run and the sidebar. A
  // version bump makes the notice reappear; the click fallback covers it.
  await writeFile(join(home, 'settings.yaml'), [
    'ui-onboarding:',
    '  welcomeNoticeVersion: ' + WELCOME_NOTICE_VERSION,
    '',
  ].join('\n'), { mode: 0o600 })
  requireArtifact(join(APP_ROOT, 'lib', 'main.js'), 'run the desktop package build first')
  requireArtifact(join(REPOSITORY_ROOT, 'apps', 'desktop-host', 'lib', 'index.js'), 'run pnpm run build first')
  requireArtifact(join(REPOSITORY_ROOT, 'apps', 'web', 'dist', 'index.html'), 'run pnpm run build first')
  prepareDevelopmentProject({
    projectDir: project,
    cliDir: join(REPOSITORY_ROOT, 'apps', 'cli'),
    hostDir: join(REPOSITORY_ROOT, 'apps', 'desktop-host'),
    dependencyDir: join(REPOSITORY_ROOT, 'node_modules', '.pnpm', 'node_modules'),
    version: packageVersion(join(APP_ROOT, 'package.json')),
  })
  return {
    home,
    projectRoot,
    project,
    workspace,
    userData,
    environment: disposableEnvironment(home, project, await probeFreePort()),
  }
}

function electronExecutable(): string {
  const require = createRequire(import.meta.url)
  const executable: unknown = require('electron')
  if (typeof executable !== 'string') throw new Error('desktop perf: the electron package exposes no executable path')
  return executable
}

/**
 * Launch the shell and record the start phases through a settled client boot.
 * @param world - disposable home and child environment.
 * @returns the running application, its window, and the measured phases.
 */
async function launchShell(world: DisposableWorld): Promise<Shell> {
  const started = performance.now()
  const app = await _electron.launch({
    executablePath: electronExecutable(),
    args: [APP_ROOT, '--user-data-dir=' + world.userData],
    cwd: APP_ROOT,
    env: world.environment,
    timeout: LAUNCH_TIMEOUT_MS,
  })
  const launchMs = since(started)
  try {
    const page = await app.firstWindow({ timeout: LAUNCH_TIMEOUT_MS })
    const firstWindowMs = since(started)
    const startupDocumentUrl = page.url()
    await page.waitForURL(
      url => url.protocol === 'shres-app:' && url.hostname === 'app',
      { timeout: BOOT_TIMEOUT_MS, waitUntil: 'commit' },
    )
    const hostReadyMs = since(started)
    await page.waitForLoadState('load', { timeout: BOOT_TIMEOUT_MS })
    const didFinishLoadMs = since(started)
    await page.waitForSelector(SETTLED_SELECTOR, { timeout: BOOT_TIMEOUT_MS, state: 'attached' })
    const clientSettledMs = since(started)
    const firstContentfulPaintMs = await page.evaluate(() => {
      const entry = globalThis.performance.getEntriesByName('first-contentful-paint')[0]
      return entry === undefined ? null : Math.round(entry.startTime * 1_000) / 1_000
    })
    await dismissWelcomeNotice(page)
    return {
      app,
      page,
      start: {
        launchMs,
        firstWindowMs,
        startupDocumentUrl,
        hostReadyMs,
        didFinishLoadMs,
        clientSettledMs,
        firstContentfulPaintMs,
      },
    }
  } catch (error) {
    await app.close().catch(() => undefined)
    throw error
  }
}

/**
 * Load one application document through the shell's own main-process loader:
 * the renderer cannot navigate to the custom scheme from inside the page.
 * @param app - running application.
 * @param url - document to load.
 */
async function loadApplicationDocument(app: ElectronApplication, url: string): Promise<void> {
  await app.evaluate(async ({ BrowserWindow }, target) => {
    const window = BrowserWindow.getAllWindows()[0]
    if (window === undefined) throw new Error('desktop perf: the shell has no window')
    await window.loadURL(target)
  }, url)
}

/**
 * Read the shell window's own visibility state, independent of what the
 * renderer reports for document.visibilityState.
 * @param app - running application.
 * @returns the main-process window facts.
 */
async function windowState(app: ElectronApplication): Promise<{ visible: boolean; minimized: boolean }> {
  return app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    if (window === undefined) throw new Error('desktop perf: the shell has no window')
    return { visible: window.isVisible(), minimized: window.isMinimized() }
  })
}

/**
 * Hide or show the shell window from the main process: a hidden window is
 * what turns document.visibilityState to hidden, which throttles the renderer.
 * @param app - running application.
 * @param hidden - whether the window should end hidden.
 */
async function setWindowHidden(app: ElectronApplication, hidden: boolean): Promise<void> {
  await app.evaluate(async ({ BrowserWindow }, state) => {
    const window = BrowserWindow.getAllWindows()[0]
    if (window === undefined) throw new Error('desktop perf: the shell has no window')
    if (state) window.hide()
    else window.show()
    await new Promise((resolveWait) => { setTimeout(resolveWait, 400) })
  }, hidden)
}

function watchConsole(page: Page): ConsoleWatch {
  const warnings: string[] = []
  const errors: string[] = []
  const onConsole = (message: ConsoleMessage): void => {
    if (message.type() === 'warning') warnings.push(message.text())
    if (message.type() === 'error') errors.push(message.text())
  }
  const onPageError = (error: Error): void => { errors.push(error.message) }
  page.on('console', onConsole)
  page.on('pageerror', onPageError)
  return {
    warnings,
    errors,
    stop(): void {
      page.off('console', onConsole)
      page.off('pageerror', onPageError)
    },
  }
}

function countMatching(lines: readonly string[], pattern: RegExp): number {
  return lines.filter(line => pattern.test(line)).length
}

function p95(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0
}

// Page-side probes are expression strings, not closures: the vitest SSR
// transform rewrites this module's imports, and a rewritten reference inside a
// callback that Playwright serializes by source reaches the page as an
// undefined helper.
/** Install the long-task observer and the heartbeat timer whose lateness exposes stalls and timer throttling. */
const INSTALL_STORM_PROBE_SOURCE = String.raw`(() => {
  const intervalMs = 50
  const state = { longTasks: [], maxHeartbeatDelayMs: 0, samples: 0 }
  const observer = new PerformanceObserver((list) => {
    const entries = list.getEntries()
    for (let index = 0; index < entries.length; index += 1) state.longTasks.push(entries[index].duration)
  })
  observer.observe({ entryTypes: ['longtask'] })
  const probe = { state, observer, timer: 0, intervalMs, lastTickAt: performance.now() }
  probe.timer = window.setInterval(() => {
    const tickAt = performance.now()
    state.maxHeartbeatDelayMs = Math.max(state.maxHeartbeatDelayMs, tickAt - probe.lastTickAt - intervalMs)
    probe.lastTickAt = tickAt
    state.samples += 1
  }, intervalMs)
  window.__desktopPerfProbe = probe
  return true
})()`
/** Read the fixture's storm progress. */
const STORM_STATE_SOURCE = String.raw`(() => {
  const hooks = window.__fxTiming
  return hooks === undefined ? null : hooks.reasoningChunkStormState()
})()`
/** Stop the probe and read the collected facts. */
const READ_STORM_PROBE_SOURCE = String.raw`(() => {
  const probe = window.__desktopPerfProbe
  if (probe === undefined) throw new Error('desktop perf: the storm probe was not installed')
  window.clearInterval(probe.timer)
  probe.observer.disconnect()
  return {
    longTasks: probe.state.longTasks.slice(),
    maxHeartbeatDelayMs: probe.state.maxHeartbeatDelayMs,
    samples: probe.state.samples,
    visibilityState: document.visibilityState,
  }
})()`

/**
 * Start the fixture's reasoning storm.
 * @param scenario - chunk count and pacing.
 * @returns the completion marker the renderer must show.
 */
function startStormSource(scenario: StormScenario): string {
  return '(() => {\n'
    + '  const hooks = window.__fxTiming\n'
    + '  if (hooks === undefined) throw new Error("desktop perf: the fixture timing hooks are unavailable")\n'
    + '  return hooks.startReasoningChunkStorm("' + FIXTURE_SESSION_ID + '", ' + String(scenario.chunkCount)
    + ', ' + String(scenario.chunksPerInterval) + ', ' + String(scenario.intervalMs) + ')\n'
    + '})()'
}

/**
 * Run one reasoning-chunk storm and collect renderer cost facts.
 * @param app - running application owning the window.
 * @param page - application window booted on the fixture transport with a session open.
 * @param label - scenario name used in failure messages.
 * @param scenario - chunk count and pacing for this run.
 * @returns measured storm facts.
 */
async function runChunkStorm(
  app: ElectronApplication,
  page: Page,
  label: string,
  scenario: StormScenario,
): Promise<StormReport> {
  const window = await windowState(app)
  const tripwire = watchConsole(page)
  try {
    await page.evaluate(INSTALL_STORM_PROBE_SOURCE)
    const startedAt = performance.now()
    const marker = await page.evaluate(startStormSource(scenario)) as string
    const running = page.locator('[data-variant="think"][data-state="running"]').last()
    await running.waitFor({ timeout: UI_TIMEOUT_MS })
    for (;;) {
      const state = await page.evaluate(STORM_STATE_SOURCE) as { emitted: number } | null
      if (state !== null && state.emitted >= scenario.chunkCount) break
      if (performance.now() - startedAt > STORM_TIMEOUT_MS) {
        throw new Error(
          'desktop perf: ' + label + ' storm stalled at ' + String(state?.emitted ?? 0)
          + '/' + String(scenario.chunkCount) + ' chunks',
        )
      }
      await delay(100)
    }
    const wallMs = performance.now() - startedAt
    const rendered = await running.textContent()
    const probe = await page.evaluate(READ_STORM_PROBE_SOURCE) as {
      longTasks: number[]
      maxHeartbeatDelayMs: number
      samples: number
      visibilityState: string
    }
    return {
      window,
      chunkCount: scenario.chunkCount,
      chunksPerInterval: scenario.chunksPerInterval,
      intervalMs: scenario.intervalMs,
      emitted: scenario.chunkCount,
      wallMs: rounded(wallMs),
      linesPerSecond: rounded(scenario.chunkCount / (wallMs / 1_000)),
      visibilityState: probe.visibilityState,
      longTasks: probe.longTasks.length,
      longTaskTotalMs: rounded(probe.longTasks.reduce((sum, value) => sum + value, 0)),
      longTaskMaxMs: rounded(Math.max(0, ...probe.longTasks)),
      longTaskP95Ms: rounded(p95(probe.longTasks)),
      maxHeartbeatDelayMs: rounded(Math.max(0, probe.maxHeartbeatDelayMs)),
      heartbeatSamples: probe.samples,
      // The api-proxy queue close (DEFAULT_EVENT_QUEUE_MAX_FRAMES /
      // DEFAULT_EVENT_QUEUE_MAX_BYTES) gates the host-to-client frame queue.
      // The fixture transport produces frames inside the renderer, so no host
      // queue exists to close; these counts record the absence, not the health
      // of the real pipe.
      overflowCloseLines: countMatching([...tripwire.warnings, ...tripwire.errors], /fell behind|overflow/iu),
      reconnectLines: countMatching([...tripwire.warnings, ...tripwire.errors], /reconnect/iu),
      consoleWarnings: tripwire.warnings.length,
      pageErrors: tripwire.errors.length,
      markerRendered: rendered !== null && rendered.includes(marker),
    }
  } finally {
    tripwire.stop()
  }
}

/**
 * Measure V8 script compile and evaluation totals for one full client document
 * load from CDP tracing categories rather than wall clock.
 * @param app - running application.
 * @param page - window whose target is traced.
 * @returns compile/run totals, or null when the tracing domain yields nothing usable.
 */
async function measureScriptCompilation(
  app: ElectronApplication,
  page: Page,
): Promise<ScriptCompilation | null> {
  const session = await app.context().newCDPSession(page)
  const events: { name?: string; dur?: number; ph?: string }[] = []
  const onData = (payload: { value?: { name?: string; dur?: number; ph?: string }[] }): void => {
    for (const event of payload.value ?? []) events.push(event)
  }
  session.on('Tracing.dataCollected', onData)
  const started = performance.now()
  try {
    const complete = new Promise<void>((resolveComplete) => {
      session.once('Tracing.tracingComplete', () => { resolveComplete() })
    })
    await session.send('Tracing.start', { categories: V8_TRACE_CATEGORIES, transferMode: 'ReportEvents' })
    await page.reload({ waitUntil: 'load', timeout: BOOT_TIMEOUT_MS })
    await page.waitForSelector(SETTLED_SELECTOR, { timeout: BOOT_TIMEOUT_MS, state: 'attached' })
    const navigationToSettledMs = since(started)
    await session.send('Tracing.end')
    await Promise.race([complete, delay(30_000)])
    const total = (names: readonly string[]): { ms: number; count: number } => {
      const matched = events.filter(event => event.name !== undefined && names.includes(event.name))
      const timed = matched.filter(event => typeof event.dur === 'number' && event.ph === 'X')
      return {
        ms: rounded(timed.reduce((sum, event) => sum + (event.dur ?? 0), 0) / 1_000),
        count: matched.length,
      }
    }
    const compile = total(['v8.compile', 'v8.compileModule'])
    const run = total(['v8.run', 'v8.evaluate', 'v8.callFunction'])
    if (compile.count === 0 && run.count === 0) return null
    return {
      compileMs: compile.ms,
      compileEvents: compile.count,
      runMs: run.ms,
      runEvents: run.count,
      navigationToSettledMs,
      traces: events.length,
    }
  } catch {
    // Tracing is a diagnostic, not a contract: an unavailable CDP domain
    // leaves the lane reporting wall-clock phases only.
    return null
  } finally {
    session.off('Tracing.dataCollected', onData)
    await session.detach().catch(() => undefined)
  }
}

/**
 * Read a value until two consecutive samples agree, so a mid-render count is
 * never reported as a restored state.
 * @param read - value producer.
 * @param accept - whether the value is a usable sample.
 * @param timeoutMs - give-up bound.
 * @returns the stable value.
 */
async function stableCount(
  read: () => Promise<number>,
  accept: (value: number) => boolean,
  timeoutMs: number,
): Promise<number> {
  const deadline = performance.now() + timeoutMs
  let previous = -1
  let agreements = 0
  for (;;) {
    const current = await read()
    if (current === previous && accept(current)) {
      agreements += 1
      if (agreements >= 2) return current
    } else {
      agreements = 0
    }
    previous = current
    if (performance.now() > deadline) throw new Error('desktop perf: no stable count within ' + String(timeoutMs) + 'ms')
    await delay(50)
  }
}

async function chatTurnCount(page: Page): Promise<number> {
  return Number(await page.locator(CHAT_FLOW_SELECTOR).first().getAttribute('data-chat-turn-count') ?? '0')
}

async function conversationTurns(page: Page): Promise<number> {
  await page.locator(CHAT_FLOW_SELECTOR).first().waitFor({ timeout: UI_TIMEOUT_MS })
  return stableCount(() => chatTurnCount(page), value => value > 0, UI_TIMEOUT_MS)
}

/** Open the Chat conversation view, falling back to the Activity inspector when the session opens elsewhere. */
async function ensureChatView(page: Page): Promise<void> {
  try {
    await page.locator(CHAT_FLOW_SELECTOR).first().waitFor({ timeout: 10_000 })
    return
  } catch {
    // The session opened on another registered view; the inspector switches it back to Chat.
  }
  const activity = page.getByRole('button', { name: 'Activity', exact: true })
  await activity.waitFor({ timeout: UI_TIMEOUT_MS })
  if (await activity.getAttribute('aria-expanded') !== 'true') await activity.click()
  const panel = page.getByRole('dialog', { name: 'Inspect this session' })
  await panel.waitFor({ timeout: UI_TIMEOUT_MS })
  await panel.getByRole('button', { name: 'Chat', exact: true }).click()
}

/**
 * Acknowledge the first-run welcome notice. The notice renders an inert mask
 * across the window, so leaving it up makes the sidebar unreachable.
 * @param page - application window.
 * @returns whether a notice was dismissed.
 */
async function dismissWelcomeNotice(page: Page): Promise<boolean> {
  const button = page.getByRole('button', { name: 'Continue', exact: true })
  try {
    await button.first().click({ timeout: 20_000 })
    return true
  } catch {
    // The notice closes itself once the profile acknowledges it, and the
    // pre-acknowledgement below usually keeps it from rendering at all; a
    // missing, disabled-while-loading, or detaching button is not a failure.
    return false
  }
}

/**
 * Boot the fixture transport and open its scripted session.
 * @param shell - running application.
 */
async function openFixtureSession(shell: Shell): Promise<void> {
  // The fixture client reads the persisted current session at boot, so the
  // selection must exist before the document loads.
  await shell.page.evaluate(
    (sessionId) => {
      globalThis.localStorage.setItem('shres.sessions.current', JSON.stringify({ sessionId }))
    },
    FIXTURE_SESSION_ID,
  )
  await loadApplicationDocument(shell.app, FIXTURE_URL)
  await shell.page.waitForSelector(SETTLED_SELECTOR, { timeout: BOOT_TIMEOUT_MS, state: 'attached' })
  try {
    await shell.page.locator(CHAT_FLOW_SELECTOR).first().waitFor({ timeout: 15_000 })
    return
  } catch {
    // No persisted selection reached the runtime; open the fixture session from the sidebar instead.
  }
  const rows = shell.page.getByRole('tree').getByRole('treeitem')
  await rows.first().waitFor({ timeout: UI_TIMEOUT_MS })
  await rows.first().click()
  await ensureChatView(shell.page)
}


describe('manual desktop performance: start, stream storm, and history restore', () => {
  it('reports cold and warm start plus foreground and hidden reasoning storms', async () => {
    const world = await createWorld('start')
    let shell: Shell | undefined
    let coldStart: StartPhases | undefined
    let warmStart: StartPhases | undefined
    let foreground: StormReport | undefined
    let hidden: StormReport | undefined
    let compilation: ScriptCompilation | null = null
    try {
      shell = await launchShell(world)
      coldStart = shell.start
      await openFixtureSession(shell)
      foreground = await runChunkStorm(shell.app, shell.page, 'foreground', STORM_FOREGROUND)

      await openFixtureSession(shell)
      await setWindowHidden(shell.app, true)
      hidden = await runChunkStorm(shell.app, shell.page, 'hidden', STORM_HIDDEN)
      await setWindowHidden(shell.app, false)
      await shell.app.close()
      shell = undefined

      // Second launch over the same home: the profile, the dependency
      // fallback, and Electron's code cache are all warm.
      shell = await launchShell(world)
      warmStart = shell.start
      compilation = await measureScriptCompilation(shell.app, shell.page)

      expect(foreground?.emitted).toBe(STORM_FOREGROUND.chunkCount)
      expect(hidden?.emitted).toBe(STORM_HIDDEN.chunkCount)
      console.info('DESKTOP_PERF_RESULT ' + JSON.stringify({
        scenario: 'start-and-storm',
        machine: { platform: process.platform, arch: process.arch, node: process.version },
        storm: { foreground: STORM_FOREGROUND, hidden: STORM_HIDDEN },
        coldStart,
        warmStart,
        foregroundStorm: foreground,
        hiddenStorm: hidden,
        warmNavigationCompilation: compilation,
      }, null, 2))
    } finally {
      await shell?.app.close().catch(() => undefined)
      await rm(world.home, { recursive: true, force: true })
      await rm(world.projectRoot, { recursive: true, force: true })
    }
  })

  it('reports a fixture history restore after a session switch', async () => {
    const world = await createWorld('restore')
    let shell: Shell | undefined
    try {
      shell = await launchShell(world)
      const page = shell.page
      await openFixtureSession(shell)
      const initialTurns = await conversationTurns(page)

      const expandStarted = performance.now()
      const loadEarlier = page.getByRole('button', { name: 'Load earlier', exact: true })
      let expandedTurns = initialTurns
      for (;;) {
        if (await loadEarlier.count() === 0) break
        const previous = expandedTurns
        await loadEarlier.first().click()
        expandedTurns = await stableCount(
          () => chatTurnCount(page),
          value => value > previous,
          UI_TIMEOUT_MS,
        )
      }
      const expandMs = rounded(performance.now() - expandStarted)

      // The fixture lists the long session first and its child second; the
      // text filter keeps the pair identifiable after the list re-sorts.
      const rows = page.getByRole('treeitem')
      const longSession = page.getByRole('treeitem').filter({ hasText: 'Fixture historySessions' }).first()
      const companionSession = rows.filter({ hasNotText: 'Fixture historySessions' }).first()
      await companionSession.click()
      await delay(1_000)
      let companionTurns: number | null = null
      try {
        companionTurns = await conversationTurns(page)
      } catch {
        // The companion row opened no Chat surface (a child or blank session);
        // switchedAway below reports whether the conversation actually moved.
      }
      const switchedAway = companionTurns === null || companionTurns !== expandedTurns

      const restoreStarted = performance.now()
      await longSession.click()
      await ensureChatView(page)
      const restoredTurns = await stableCount(() => chatTurnCount(page), value => value > 0, UI_TIMEOUT_MS)
      const restoreMs = rounded(performance.now() - restoreStarted)

      expect(initialTurns).toBeGreaterThan(0)
      expect(expandedTurns).toBeGreaterThanOrEqual(initialTurns)
      expect(restoredTurns).toBeGreaterThan(0)
      console.info('DESKTOP_PERF_RESULT ' + JSON.stringify({
        scenario: 'fixture-history-restore',
        machine: { platform: process.platform, arch: process.arch, node: process.version },
        start: shell.start,
        history: {
          initialTurns,
          expandedTurns,
          expandMs,
          switchedAway,
          companionTurns,
          restoredTurns,
          restoreMs,
        },
      }, null, 2))
    } finally {
      await shell?.app.close().catch(() => undefined)
      await rm(world.home, { recursive: true, force: true })
      await rm(world.projectRoot, { recursive: true, force: true })
    }
  })
})
