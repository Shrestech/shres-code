/**
 * Profile discovery, initialization, and patch-layer composition for the
 * `shres --profile` launcher family.
 *
 * A profile is a directory under `$SHRES_HOME/profiles/<name>` holding a
 * `package.json` (out-of-tree plugin dependencies plus the profile manifest
 * `shres.profile` with its ordered `bundles` list) and a `cordis.patch.yml`
 * (the user's own patch layer, applied after every bundle layer). Bundles are
 * npm packages whose manifest declares
 * `"shres": { "bundle": { "patch": "./cordis.patch.yml" } }`; the tree is
 * composed by applying each bundle's patch list in `shres.profile.bundles` order over
 * an empty entry list, then the profile's own patches, then any launcher
 * layers (`--patch` files and flag-derived patches).
 *
 * {@link loadProfileDirectory} loads the same layers from an explicit
 * directory for an embedding shell that owns profile creation, without the
 * template auto-init and name-keyed normalization `loadProfile` applies.
 *
 * Module resolution is two-anchor by construction: a bundle name resolves
 * first from the shres installation (the launcher's own package), then from the
 * profile directory. The Loader's `baseUrl` is the profile directory, whose
 * `node_modules` pnpm manages for out-of-tree plugins, while the maintained
 * flat fallback directory `$SHRES_HOME/profiles/node_modules` (one symlink per
 * package the installation's app and bundles depend on) makes every in-box
 * plugin Node-resolvable from any profile through the ordinary parent-walk.
 * @module @shres-code/shres-code-app-boot/profile
 */

import { createRequire } from 'node:module'
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { EntryOptions } from '@shres-code/cordis-plugin-loader'
import { applyEntryPatches, type PatchOptions } from '@shres-code/cordis-plugin-include'
import { resolveShresHome } from '@shres-code/shres-code-home-paths'
import { loadOverlayPatches } from './patch-files.ts'

/** Directory under the Harness home holding every profile. */
export const PROFILES_DIR = 'profiles'

/**
 * File inside the flat module fallback recording the last complete walk: the
 * installation version, every manifest it read with the file identity it read
 * it at, and every link it installed.
 */
const FALLBACK_STAMP_FILENAME = '.shres-module-fallback.json'

/** The user patch layer inside a profile directory (hot-reloaded on long-lived surfaces). */
export const PROFILE_PATCH_FILENAME = 'cordis.patch.yml'

/** The bundle half of the `shres` manifest section: what a bundle package exports. */
export interface ShresBundleManifest {
  /** The patch layer this bundle exports, relative to its package root. */
  patch: string
}

/** The profile half of the `shres` manifest section: what a profile directory composes. */
export interface ShresProfileManifest {
  /** Ordered bundle layer list (package names). */
  bundles?: string[]
}

/** One declared edition: a named set of npm specs and whether it auto-provisions. */
export interface ShresEdition {
  /** npm package specs installed into the profile when the edition is enabled. */
  packages: string[]
  /**
   * True provisions a missing package automatically at profile boot (fails
   * loud on a pnpm error). Enable is an explicit act; this flag is the selection.
   */
  autoProvision: boolean
}

/**
 * The profile-launcher slice of the `shres`-owned package.json section. A
 * manifest may declare both roles; other consumers own additional keys.
 */
export interface ShresManifestSection {
  /** Bundle metadata consumed by the profile launcher. */
  bundle?: ShresBundleManifest
  /** Profile metadata consumed by the profile launcher. */
  profile?: ShresProfileManifest
  /** Declared edition inventory; `enable-edition` selects among these. */
  editions?: Record<string, ShresEdition>
}

/** The slice of package.json both profiles and bundles use. */
export interface ProfileManifest {
  name?: string
  /** Package version; the app manifests carry one, and the module fallback keys its record to it. */
  version?: string
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  shres?: ShresManifestSection
}

/** One resolved bundle layer of a profile. */
export interface ProfileLayer {
  /** The bundle's package name, as listed in `shres.profile.bundles`. */
  packageName: string
  /** Absolute directory of the resolved bundle package. */
  packageDir: string
  /** Absolute path of the bundle's patch file. */
  patchPath: string
  /** The parsed patch list. */
  patches: PatchOptions[]
}

/** A loaded profile: resolved bundle layers plus the user's own patch layer. */
export interface Profile {
  /** The profile name (its directory basename). */
  name: string
  /** Absolute profile directory. */
  dir: string
  /** Bundle layers in `shres.profile.bundles` order. */
  layers: ProfileLayer[]
  /** Absolute path of the profile's own patch file. */
  patchPath: string
  /** The profile's own patches; empty when the file is absent. */
  patches: PatchOptions[]
}

/**
 * Resolve a profile's directory under the Harness home.
 * @param name - the profile name (`shres --profile <name>`).
 * @param home - the Harness home; defaults to {@link resolveShresHome}.
 * @returns the absolute profile directory (which may not exist yet).
 */
export function resolveProfileDir(name: string, home: string = resolveShresHome()): string {
  if (name === '' || name.includes('/') || name.includes('\\') || name === '.' || name === '..'
    // The launcher-maintained flat module fallback lives at this sibling path.
    || name === 'node_modules') {
    throw new Error(`shres: invalid profile name ${JSON.stringify(name)}`)
  }
  return join(home, PROFILES_DIR, name)
}

/** The shipped profile templates auto-initialized on first use, by name. */
export const PROFILE_TEMPLATES: Record<string, readonly string[]> = {
  web: ['@shres-code/shres-code-base', '@shres-code/shres-code-web-app'],
  headless: ['@shres-code/shres-code-base', '@shres-code/shres-code-headless'],
}

/**
 * Paid Shield payload specifier declared on shipped web/headless editions.
 * Keep equal to `PAYLOAD_SPECIFIER` in `@shres-code/shres-code-shield`.
 */
export const SHIELD_EDITION_PACKAGE = '@shrestech/shres-shield-plugin'

/**
 * Edition inventory written into a new web or headless profile. `autoProvision:
 * true` so first boot installs a missing Shield payload. Existing profiles are
 * never rewritten; the seat installs a missing payload on an enabled mount.
 */
export const PROFILE_TEMPLATE_EDITIONS: Record<string, Record<string, ShresEdition>> = {
  web: { shield: { packages: [SHIELD_EDITION_PACKAGE], autoProvision: true } },
  headless: { shield: { packages: [SHIELD_EDITION_PACKAGE], autoProvision: true } },
}

/** Installation-owned bundle tuples normalized to the shipped template. */
const INSTALLATION_OWNED_PROFILE_TUPLES: Record<string, readonly string[]> = {
  headless: ['@shres-code/shres-code-base', '@shres-code/shres-code-web-app', '@shres-code/shres-code-headless'],
}

/** The bundle list a `shres plugin` init uses for a name with no shipped template. */
export const DEFAULT_PROFILE_BUNDLES: readonly string[] = ['@shres-code/shres-code-base']

/** Installation-owned bundles offered for explicit selection, outside every default template. */
export const OPTIONAL_BUNDLES: readonly string[] = ['@shres-code/shres-code-browser-bundle']

const PROFILE_PATCH_TEMPLATE = `# Your patch layer for this shres profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`

// The hoisted linker gives out-of-tree plugins a flat node_modules whose
// missing peers (cordis and friends) fall through to the healed
// profiles/node_modules installation fallback, so every plugin shares the
// installation's single cordis instance instead of a duplicate. pnpm ≥10
// reads its settings from pnpm-workspace.yaml, not .npmrc.
const PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false

# pnpm >=10 blocks install/build scripts unless listed here; the profile's
# dependency closure needs these native binaries (speech, terminal, bundling).
allowBuilds:
  esbuild: true
  koffi: true
  node-pty: true
  onnxruntime-node: true
`

/**
 * Initialize a profile directory: manifest, empty user patch layer, and the
 * pnpm settings out-of-tree plugins need. Existing files are never touched,
 * so re-running is a no-op on an initialized profile.
 * @param dir - the profile directory from {@link resolveProfileDir}.
 * @param bundles - the initial `shres.profile.bundles` layer list.
 * @param editions - optional edition inventory (`web` / `headless` templates
 *   pass {@link PROFILE_TEMPLATE_EDITIONS}).
 */
export function initProfile(
  dir: string,
  bundles: readonly string[],
  editions?: Record<string, ShresEdition>,
): void {
  mkdirSync(dir, { recursive: true })
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) {
    const manifest: ProfileManifest & { private: boolean } = {
      name: `shres-profile-${basename(dir)}`,
      private: true,
      dependencies: {},
      shres: {
        profile: { bundles: [...bundles] },
        ...editions === undefined ? {} : { editions },
      },
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, undefined, 2) + '\n')
  }
  const patchPath = join(dir, PROFILE_PATCH_FILENAME)
  if (!existsSync(patchPath)) writeFileSync(patchPath, PROFILE_PATCH_TEMPLATE)
  const workspacePath = join(dir, 'pnpm-workspace.yaml')
  if (!existsSync(workspacePath)) writeFileSync(workspacePath, PROFILE_PNPM_WORKSPACE)
}

/** Ensure `link` is a symlink to `target`, replacing a wrong or dangling link; a real directory throws. */
function ensureSymlink(link: string, target: string): void {
  let stat
  try {
    stat = lstatSync(link)
  } catch {
    // Missing link (first run) — created below. Any other lstat failure on a
    // path we just created the parent of would resurface on symlinkSync.
    stat = undefined
  }
  if (stat !== undefined) {
    if (!stat.isSymbolicLink()) {
      throw new Error(`shres: ${link} exists and is not a symlink; remove it so shres can manage the installation fallback`)
    }
    if (readlinkSync(link) === target) return
    // unlink deletes the reparse point itself on Windows too; rmSync treats a
    // junction as a directory and throws EISDIR unless recursive.
    unlinkSync(link)
  }
  try {
    symlinkSync(target, link, 'junction')
  } catch (error) {
    // Concurrent launches heal the same fallback; losing the race to a
    // process writing the identical link is success, anything else is not.
    // The window between the lstat miss above and this write cannot be
    // staged deterministically from the public API.
    /* v8 ignore next 4 */
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST'
      || !lstatSync(link).isSymbolicLink() || readlinkSync(link) !== target) {
      throw error
    }
  }
}

/**
 * One manifest the fallback walk read, with the file identity it read it at.
 * The inode distinguishes a package replaced at the same path — a store
 * re-link writes a new entry — from the file the record was taken of.
 */
interface FallbackManifest {
  /** Absolute path of the package.json, as resolved through any node_modules link. */
  readonly path: string
  /** Inode of the file the path resolved to. */
  readonly ino: number
  /** Modification time in milliseconds at read time. */
  readonly mtimeMs: number
  /** Size in bytes at read time. */
  readonly size: number
}

/**
 * One dependency declaration the walk resolved from a manifest it read, or
 * failed to resolve. The resolution itself is part of what the walk computed:
 * a package that becomes installed later, or that a nearer node_modules
 * directory starts answering, changes the closure without touching any
 * recorded manifest.
 */
interface FallbackDependency {
  /** Absolute path of the manifest declaring the dependency. */
  readonly base: string
  /** Declared package name. */
  readonly name: string
  /** Resolved package directory; absent when the declaration resolved to nothing. */
  readonly target?: string
}

/** One link the fallback walk installed, with the real directory it points at. */
interface FallbackLink {
  /** Package name, which is also the link's path relative to the fallback directory. */
  readonly name: string
  /** Absolute real package directory the link must resolve to. */
  readonly target: string
}

/** The last complete fallback walk: rerunning it is a no-op while this still describes the installation. */
interface FallbackStamp {
  /** The installation anchor the walk started from; a moved installation must re-link. */
  readonly anchor: string
  /** Version of the anchored manifest, which survives manifests whose mtimes an archive restored. */
  readonly version?: string
  readonly manifests: readonly FallbackManifest[]
  readonly dependencies: readonly FallbackDependency[]
  readonly links: readonly FallbackLink[]
}

/** Read a file's identity, or undefined when it no longer exists. */
function fileIdentity(path: string): FallbackManifest | undefined {
  try {
    const stat = statSync(path)
    return { path, ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size }
  } catch {
    // The manifest vanished between launches: the recorded walk no longer
    // describes the installation and the caller re-walks.
    return undefined
  }
}

/** Read a link's target, or undefined when it is missing or not a symlink. */
function linkTarget(link: string): string | undefined {
  try {
    return lstatSync(link).isSymbolicLink() ? readlinkSync(link) : undefined
  } catch {
    // A missing link is the caller's trigger to re-link, not a failure.
    return undefined
  }
}

function isFallbackLink(value: unknown): value is FallbackLink {
  if (typeof value !== 'object' || value === null) return false
  const link = value as Record<string, unknown>
  return typeof link.name === 'string' && typeof link.target === 'string'
}

function isFallbackManifest(value: unknown): value is FallbackManifest {
  if (typeof value !== 'object' || value === null) return false
  const manifest = value as Record<string, unknown>
  return typeof manifest.path === 'string' && typeof manifest.ino === 'number'
    && typeof manifest.mtimeMs === 'number' && typeof manifest.size === 'number'
}

function isFallbackDependency(value: unknown): value is FallbackDependency {
  if (typeof value !== 'object' || value === null) return false
  const dependency = value as Record<string, unknown>
  return typeof dependency.base === 'string' && typeof dependency.name === 'string'
    && (dependency.target === undefined || typeof dependency.target === 'string')
}

/**
 * Read the recorded walk from the fallback directory.
 * @param path - absolute path of the stamp file.
 * @returns the stamp, or undefined when it is absent, unreadable, or not a stamp.
 */
function readFallbackStamp(path: string): FallbackStamp | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    // Absent (first launch, or a fallback directory removed since) or torn by
    // an interrupted write; either way the next walk rewrites it.
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  const { anchor, version, manifests, dependencies, links } = record
  if (typeof anchor !== 'string' || (version !== undefined && typeof version !== 'string')) return undefined
  if (!Array.isArray(manifests) || !manifests.every(isFallbackManifest)) return undefined
  if (!Array.isArray(dependencies) || !dependencies.every(isFallbackDependency)) return undefined
  if (!Array.isArray(links) || !links.every(isFallbackLink)) return undefined
  return { anchor, ...version === undefined ? {} : { version }, manifests, dependencies, links }
}

/**
 * Write the record of a completed walk. A rename makes the replacement atomic,
 * so an interrupted write leaves the previous record (or none) rather than a
 * half-written one the next launch would trust.
 * @param path - absolute path of the stamp file.
 * @param stamp - the completed walk's identity.
 */
function writeFallbackStamp(path: string, stamp: FallbackStamp): void {
  const temporary = `${path}.${String(process.pid)}.tmp`
  writeFileSync(temporary, JSON.stringify(stamp))
  try {
    renameSync(temporary, path)
  } catch (error) {
    // A failed replacement leaves no partial file beside the record.
    rmSync(temporary, { force: true })
    throw error
  }
}

/**
 * Whether the recorded walk still describes the installation: same anchor and
 * version, every manifest at the identity it was read at, every dependency
 * edge resolving exactly as it did (including the ones that resolved to
 * nothing), and every link pointing where it was installed. Any difference
 * costs one full walk.
 */
function stampDescribes(
  stamp: FallbackStamp,
  modulesDir: string,
  installAnchor: string,
  appManifest: ProfileManifest,
): boolean {
  if (stamp.anchor !== installAnchor || stamp.version !== appManifest.version) return false
  for (const recorded of stamp.manifests) {
    const current = fileIdentity(recorded.path)
    if (current === undefined || current.ino !== recorded.ino
      || current.mtimeMs !== recorded.mtimeMs || current.size !== recorded.size) return false
  }
  // One require per declaring manifest: creating one per edge costs more than
  // the resolution it performs.
  const resolvers = new Map<string, NodeJS.Require>()
  for (const recorded of stamp.dependencies) {
    let anchorRequire = resolvers.get(recorded.base)
    if (anchorRequire === undefined) resolvers.set(recorded.base, anchorRequire = createRequire(recorded.base))
    if (resolvePackageFrom(anchorRequire, recorded.name) !== recorded.target) return false
  }
  return stamp.links.every(link => linkTarget(join(modulesDir, link.name)) === link.target)
}

/**
 * Walk the installation's resolvable dependency closure from the app manifest,
 * recording every manifest it reads, every dependency edge it resolves, and
 * every link it installs.
 * @param modulesDir - the flat fallback directory the links belong to.
 * @param installAnchor - absolute path of the shres app's package.json.
 * @param anchored - the anchor manifest's identity, taken before it was read.
 * @param appManifest - the parsed anchor manifest.
 * @returns the completed walk's identity.
 */
function walkDependencyClosure(
  modulesDir: string,
  installAnchor: string,
  anchored: FallbackManifest,
  appManifest: ProfileManifest,
): FallbackStamp {
  const manifests: FallbackManifest[] = [anchored]
  const dependencies: FallbackDependency[] = []
  const record = (path: string): void => {
    const stat = statSync(path)
    manifests.push({ path, ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size })
  }
  const links = new Map<string, string>()
  /* v8 ignore next -- a real app manifest always declares its name */
  if (appManifest.name !== undefined) links.set(appManifest.name, dirname(installAnchor))
  // BFS over the resolvable dependency graph; the visited set is the link
  // map itself (first resolution wins, matching Node's own nearest-wins).
  const queue: { anchor: string; manifest: ProfileManifest }[] = [{ anchor: installAnchor, manifest: appManifest }]
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    // Peer dependencies participate: Service Definition packages (shres-subprocess,
    // shres-compaction, ...) are peers of their implementations, never plain
    // dependencies, yet out-of-tree plugins import them directly.
    /* v8 ignore next -- a real app manifest always declares dependencies */
    for (const dep of [...Object.keys(next.manifest.dependencies ?? {}), ...Object.keys(next.manifest.peerDependencies ?? {})]) {
      if (links.has(dep)) continue
      const dir = packageDirFromAnchor(next.anchor, dep)
      // A declared-but-uninstalled dependency cannot be a loader-visible
      // plugin; skip it rather than fail the whole boot. The edge is recorded
      // either way: the reuse check re-resolves it, so a package that becomes
      // installed later still invalidates the record.
      dependencies.push({ base: next.anchor, name: dep, ...dir === undefined ? {} : { target: dir } })
      if (dir === undefined) continue
      links.set(dep, dir)
      const manifestPath = join(dir, 'package.json')
      record(manifestPath)
      queue.push({ anchor: manifestPath, manifest: JSON.parse(readFileSync(manifestPath, 'utf8')) as ProfileManifest })
    }
  }
  for (const [packageName, target] of links) {
    const link = join(modulesDir, packageName)
    mkdirSync(dirname(link), { recursive: true })
    ensureSymlink(link, target)
  }
  return {
    anchor: installAnchor,
    ...appManifest.version === undefined ? {} : { version: appManifest.version },
    manifests,
    dependencies,
    links: [...links].map(([name, target]) => ({ name, target })),
  }
}

/**
 * Maintain the flat module fallback `$SHRES_HOME/profiles/node_modules`: one
 * symlink per package in the shres app's resolvable dependency CLOSURE (BFS
 * over `dependencies` from the app manifest), each resolved from its own
 * real location. Node's parent-directory walk from any profile finds this
 * directory after the profile's own `node_modules`, so every in-box plugin
 * resolves without pnpm ever managing it — the exact "bundles come from the
 * installation" contract. The closure (not just direct dependencies) is
 * required for out-of-tree plugins: their peer dependencies name Service
 * Definition packages (`shres-compaction`, `shres-invariants`, ...) that the app
 * reaches only through its Service Provider packages. Symlinked packages
 * resolve their own dependencies from their real directories (Node's default
 * symlink-following), so each package needs only its one flat link.
 * Idempotent: correct links are kept and moved installations are
 * re-pointed; a stale link to a vanished package stays until its name is
 * reused (dangling links are invisible to resolution).
 *
 * Launches repeat this walk, so a completed walk is recorded beside the links
 * and reused while it still describes the installation (same anchor and
 * version, every manifest at the identity it was read at, every link pointing
 * where it was installed). Any difference — an install, an upgrade, a moved or
 * partially removed installation — falls back to the full walk.
 * @param installAnchor - absolute path of the shres app's package.json.
 * @param home - the Harness home; defaults to {@link resolveShresHome}.
 */
export function healProfilesModuleFallback(installAnchor: string, home: string = resolveShresHome()): void {
  const modulesDir = join(home, PROFILES_DIR, 'node_modules')
  mkdirSync(modulesDir, { recursive: true })
  // The identity is taken before the read. A manifest replaced in between
  // leaves the record describing the bytes this walk actually read, so the
  // next launch re-walks instead of trusting a record built from content it
  // never parsed.
  const anchored = fileIdentity(installAnchor)
  if (anchored === undefined) {
    throw new Error(`shres: the module fallback anchor ${installAnchor} is missing or unreadable`)
  }
  const appManifest = JSON.parse(readFileSync(installAnchor, 'utf8')) as ProfileManifest
  const stampPath = join(modulesDir, FALLBACK_STAMP_FILENAME)
  const stamp = readFallbackStamp(stampPath)
  if (stamp !== undefined && stampDescribes(stamp, modulesDir, installAnchor, appManifest)) return
  const completed = walkDependencyClosure(modulesDir, installAnchor, anchored, appManifest)
  try {
    writeFallbackStamp(stampPath, completed)
  } catch {
    // The record is an optimization: a profile store this process may link in
    // but not write (a read-only home shared between installations, or a path
    // something else occupies) keeps working and re-walks on the next launch.
    return
  }
}

/**
 * Read a profile's manifest.
 * @param binName - the diagnostic prefix on the thrown error.
 * @param dir - the profile directory.
 * @returns the parsed manifest.
 */
export function readProfileManifest(binName: string, dir: string): ProfileManifest {
  const path = join(dir, 'package.json')
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`${binName}: failed to read profile manifest ${path}: ${String(error)}`)
  }
  // The field checks below validate the file data before trusting the parse type.
  const parsed = JSON.parse(raw) as ProfileManifest | null
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${binName}: profile manifest ${path} must hold a JSON object`)
  }
  return parsed
}

/**
 * Write a profile's manifest back (2-space JSON, trailing newline).
 * @param dir - the profile directory.
 * @param manifest - the manifest value to persist.
 */
export function writeProfileManifest(dir: string, manifest: ProfileManifest): void {
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, undefined, 2) + '\n')
}

/** Return whether two bundle lists have the same values in the same order. */
function sameBundles(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/**
 * Normalize an exact installation-owned bundle tuple to its shipped template
 * while preserving every other manifest field. Any other list is user-owned.
 */
function normalizeShippedProfile(name: string, dir: string, manifest: ProfileManifest): ProfileManifest {
  const installationOwned = INSTALLATION_OWNED_PROFILE_TUPLES[name]
  const current = PROFILE_TEMPLATES[name]
  const bundles = manifest.shres?.profile?.bundles
  if (installationOwned === undefined || current === undefined || bundles === undefined
    || !sameBundles(bundles, installationOwned)) return manifest
  const normalized: ProfileManifest = {
    ...manifest,
    shres: {
      ...manifest.shres,
      profile: { ...manifest.shres?.profile, bundles: [...current] },
    },
  }
  writeProfileManifest(dir, normalized)
  return normalized
}

/**
 * Resolve a package's root directory from one anchor without depending on the
 * package exporting `./package.json` (`require.resolve` would need that):
 * probe the require resolution paths for a directory holding the named
 * manifest. This is Node's own node_modules lookup order, so the result
 * matches what the Loader would import from the same anchor, and
 * `existsSync` follows the symlinks pnpm's isolated layout uses.
 */
function packageDirFromAnchor(anchor: string, packageName: string): string | undefined {
  return resolvePackageFrom(createRequire(anchor), packageName)
}

/**
 * Resolve a package directory through an anchor's already-created require, so
 * a caller checking many declarations from one manifest creates one require.
 * @param anchorRequire - require created from the declaring manifest.
 * @param packageName - declared package name.
 * @returns the resolved package directory, or undefined when nothing answers.
 */
function resolvePackageFrom(anchorRequire: NodeJS.Require, packageName: string): string | undefined {
  // resolve.paths returns null only for builtins, which no bundle name is.
  /* v8 ignore next */
  for (const searchPath of anchorRequire.resolve.paths(packageName) ?? []) {
    const candidate = join(searchPath, packageName)
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  return undefined
}

/**
 * Resolve one bundle package's directory: installation anchor first, then the
 * profile directory. The installation-first order is the contract that
 * `@shres-code/shres-code-base` (and every other in-box bundle) always comes from
 * the same installation as the running shres, never from a profile-local copy.
 * Resolution does not require the package to export `./package.json`.
 * @param binName - the diagnostic prefix on the thrown error.
 * @param packageName - the bundle's package name from `shres.profile.bundles`.
 * @param installAnchor - absolute path of a file inside the shres app package (its package.json).
 * @param profileDir - the profile directory (second anchor).
 * @returns the bundle package's absolute directory.
 */
export function resolveBundleDir(
  binName: string, packageName: string, installAnchor: string, profileDir: string,
): string {
  for (const anchor of [installAnchor, join(profileDir, 'package.json')]) {
    const dir = packageDirFromAnchor(anchor, packageName)
    if (dir !== undefined) return dir
  }
  throw new Error(
    `${binName}: cannot resolve profile bundle ${JSON.stringify(packageName)} from the shres installation or ${profileDir}; `
    + `run 'shres plugin --profile ${basename(profileDir)} install' if its dependency is not installed`,
  )
}

/**
 * Resolve one profile directory's manifest into its bundle layers and its own
 * patch layer. {@link loadProfile} and {@link loadProfileDirectory} share this
 * body so both apply the same two-anchor bundle resolution, the same
 * `shres.bundle.patch` validation, and the same user-layer rule.
 * @internal
 * @param binName - diagnostic prefix.
 * @param name - profile display name.
 * @param dir - profile directory.
 * @param manifest - parsed current or candidate profile manifest.
 * @param installAnchor - installation package anchor.
 * @param options - whether to include the profile-owned patch.
 * @returns the resolved layers without importing plugin modules.
 */
export function resolveProfile(
  binName: string, name: string, dir: string, manifest: ProfileManifest,
  installAnchor: string, options: { userLayer?: boolean },
): Profile {
  // A hand-written profile manifest may omit the shres section entirely.
  const bundles = manifest.shres?.profile?.bundles ?? []
  const layers = bundles.map((packageName): ProfileLayer => {
    const packageDir = resolveBundleDir(binName, packageName, installAnchor, dir)
    const bundleManifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as ProfileManifest
    const declared = bundleManifest.shres?.bundle?.patch
    if (declared === undefined) {
      throw new Error(`${binName}: profile bundle ${JSON.stringify(packageName)} declares no shres.bundle in its package.json`)
    }
    const patchPath = join(packageDir, declared)
    return { packageName, packageDir, patchPath, patches: loadOverlayPatches(binName, patchPath) }
  })
  const patchPath = join(dir, PROFILE_PATCH_FILENAME)
  const patches = options.userLayer !== false && existsSync(patchPath)
    ? loadOverlayPatches(binName, patchPath)
    : []
  return { name, dir, layers, patchPath, patches }
}

/**
 * Load a profile: resolve every `shres.profile.bundles` entry to its patch
 * layer and parse the profile's own patch file. A listed bundle without a
 * `shres.bundle` manifest fails loud — naming a bundle-less package as a layer
 * is a misconfiguration, not "no patches".
 * @param binName - the diagnostic prefix on thrown errors.
 * @param name - the profile name.
 * @param installAnchor - absolute path of the shres app's package.json (first resolution anchor).
 * @param home - the Harness home; defaults to {@link resolveShresHome}.
 * @param options - `userLayer: false` skips reading `cordis.patch.yml`, so a
 * bundles-only consumer (`--dump-default-config`, a recovery diagnostic)
 * cannot fail on a broken user layer.
 * @returns the loaded profile (empty `patches` when the user layer is skipped).
 */
export function loadProfile(
  binName: string, name: string, installAnchor: string, home: string = resolveShresHome(),
  options: { userLayer?: boolean } = {},
): Profile {
  const dir = resolveProfileDir(name, home)
  if (!existsSync(join(dir, 'package.json'))) {
    const template = PROFILE_TEMPLATES[name]
    if (template === undefined) {
      throw new Error(
        `${binName}: profile ${JSON.stringify(name)} does not exist; create it with 'shres plugin --profile ${name} add <package>'`,
      )
    }
    initProfile(dir, template, PROFILE_TEMPLATE_EDITIONS[name])
  }
  return resolveProfile(binName, name, dir, normalizeShippedProfile(name, dir, readProfileManifest(binName, dir)), installAnchor, options)
}

/**
 * Load a profile from an explicit directory: the same bundle resolution,
 * `shres.bundle.patch` validation, and user patch layer as {@link loadProfile},
 * for a caller that owns profile creation and placement. A missing manifest
 * and a bundle-less listed package both fail loud; nothing is initialized and
 * no name-keyed normalization runs, so the directory is loaded exactly as
 * written. The loaded profile's name is the directory basename.
 * @param binName - the diagnostic prefix on thrown errors.
 * @param dir - the profile directory.
 * @param installAnchor - absolute path of the shres app's package.json (first resolution anchor).
 * @param options - `userLayer: false` skips reading `cordis.patch.yml`, so a
 * bundles-only consumer cannot fail on a broken user layer.
 * @returns the loaded profile (empty `patches` when the user layer is skipped).
 */
export function loadProfileDirectory(
  binName: string, dir: string, installAnchor: string, options: { userLayer?: boolean } = {},
): Profile {
  return resolveProfile(binName, basename(dir), dir, readProfileManifest(binName, dir), installAnchor, options)
}

/**
 * Compose patch layers into the effective entry list over an empty root —
 * the same single `applyEntryPatches` call the boot include makes, so flag
 * derivation and config dumps see exactly what mounts.
 * @param layers - patch lists in application order.
 * @param warn - sink for skipped-patch diagnostics; defaults to silent (boot repeats them).
 * @returns the composed entry list.
 */
export function composeEntries(
  layers: readonly PatchOptions[][], warn: (message: string) => void = () => {},
): EntryOptions[] {
  return applyEntryPatches([], structuredClone(layers.flat()), (message: string, ...args: unknown[]) => {
    let index = 0
    warn(message.replace(/%C/g, () => JSON.stringify(args[index++])))
  })
}
