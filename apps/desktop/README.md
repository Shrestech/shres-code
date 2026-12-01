# Shres Code desktop

The Electron application bundles the shared web UI and a private [desktop host](../desktop-host/README.md). Both desktop packages share the Shres version and remain outside npm publication. The app serves requests over `shres-app://` and child-process pipes; a separate web server is unnecessary. The shell creates a missing desktop profile under `$SHRES_HOME/profiles/desktop` and preserves existing configuration. A new profile composes the base and web-app bundles; optional shipped bundles stay unselected until the user picks them in **Plugins → Bundles**, and an accepted change applies at the next launch. The BrowserSkill bundle is this route: selecting it mounts the browser tools and its Plugins section, and the managed browser still downloads nothing and opens nothing until the user consents in **Plugins → BrowserSkill**.

## Build and verify

Use an Apple Silicon Mac and the repository's supported Node and pnpm versions. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm --filter @shres-code/shres-code-desktop run package
pnpm --filter @shres-code/shres-code-desktop run smoke
```

`package` builds the shell, packs and installs the runtime dependency closure, and creates a DMG and ZIP under `apps/desktop/.desktop-build/targets/mac-arm64/artifacts`. `package:dir` produces only the `.app`. Both require the full runtime and web build above. Packaging rejects external shell imports other than Electron and Node builtins. The runtime enters the app before signing; installers contain those signed bytes. Local builds use ad-hoc signing and do not pass Apple's public-distribution checks.

The smoke check uses the app's own Electron executable in Node mode to execute the bundled terminal helper and boot a disposable profile at `$SHRES_HOME/profiles/desktop`. It reads the injected boot graph, fetches the boot-graph URLs for the module loader, client runtime, and layout bundles, creates a scratch workspace over the production transport, observes its event, and checks shutdown. The host entrypoint heals the installed dependency fallback under `$SHRES_HOME/profiles/node_modules` from the desktop-host manifest before it loads the profile. CI repeats the smoke against the app extracted from the ZIP. `pnpm run dev:desktop` builds and launches from workspace sources; `pnpm run start:desktop` launches existing development outputs.

The shell writes the latest renderer and host lifecycle diagnostic to Electron's logs directory (`app.getPath('logs')/shres-desktop-diagnostic.json`). The current lifecycle event is overwritten rather than appended, while the same bounded record retains the latest `unresponsive`, `render-process-gone`, or `host-failure` event after a later `responsive` event. It contains only event facts, versions, and labeled main-process memory in bytes and renderer memory in kilobytes; it never stores conversation or request content.

## Desktop performance benchmark

`pnpm run test:desktop:perf` launches the built shell through Playwright's Electron launcher against a disposable `$SHRES_HOME` and prints one `DESKTOP_PERF_RESULT` JSON record per scenario. It reports measured numbers without timing assertions, needs no `DEEPSEEK_API_KEY`, and belongs to no default test lane or CI workflow; `pnpm run test:desktop:perf:built` reruns it without rebuilding. The [lane Agent Note](../../.agents/notes/implemented/testing/2026-12-01-desktop-performance-lane.md) owns the design and its alternatives.

Five records come out of one run: cold and warm start (launch, first window, host ready, document load, settled client boot, first-contentful-paint, and V8 script compile and run totals from CDP tracing); a 20,000-chunk reasoning storm with the window visible and again hidden; the cost of reopening an expanded 75-turn history after a session-row click; a 1,000-row sidebar while one non-current session streams about 40,000 frames over ten seconds and the open session stays idle (CDP `ScriptDuration`/`TaskDuration` deltas, delivered frames per second, long tasks, heap start and end); and one 60-step agentic turn with a tool round closing every step (total script and task time, a script-time delta at each step boundary, long tasks, heap growth). Hiding the window does not throttle the renderer in this Electron build: `isVisible()` reports false while `document.visibilityState` stays `visible`, and no DevTools visibility override exists, so the hidden record reports those facts instead of a throttled run. Load is deterministic and keyless: the client's `?fixture` transport supplies the storm, the bulk session list, the scripted history, and the agentic turn, while start phases still measure the real main process, the real host child over its framed pipes, and the real client boot.

The run needs a built workspace and desktop package, plus a session with a window server (the supported macOS ARM64 host). It strips every inherited `ELECTRON_*` variable before launching, because an ambient `ELECTRON_RUN_AS_NODE=1` turns the Electron binary into plain Node and the launch fails before a window exists. It also needs the host child's inspector port, which is the launch flag that permits the workspace-linked development profile, so the lane reserves a free port per run. Numbers are machine-specific: compare runs on one machine and keep the JSON record as the artifact.

## CI artifacts and releases

The [desktop workflow](../../.github/workflows/desktop.yml) builds and checks pull requests and pushes to `master` and `develop`. Download the `shres-code-mac-arm64` artifact from its Actions run. It contains DMG/ZIP files and SHA-256 checksums, retained for seven days. Archiving the application inside the ZIP preserves executable permissions and Electron framework links across artifact download.

Public releases require a `desktop-release` GitHub environment with these secrets:

| Secret | Value |
| --- | --- |
| `CSC_LINK` | Base64-encoded Developer ID Application certificate in `.p12` format |
| `CSC_KEY_PASSWORD` | Certificate export password |
| `APPLE_ID` | Apple developer account email |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password for notarization |
| `APPLE_TEAM_ID` | Apple Developer team ID |

Restrict that environment to release tags and configure its reviewers in repository settings. Create a `shres-v<version>` tag matching the desktop manifest on a commit in `master`, then run the desktop workflow from that tag with `publish` enabled. The release job requires these credentials, signs with hardened runtime, notarizes, verifies the app, runs the smoke check, and publishes the DMG/ZIP/checksums to GitHub Releases. Prerelease versions remain marked as prereleases. Missing credentials or failed validation stop publication. PR artifact jobs receive no signing credentials.

Signing configuration follows [electron-builder v26](https://www.electron.build/v26/docs/mac/); `SHRES_DESKTOP_RELEASE=1` enables the same mandatory signing and notarization checks locally. The [packaging decision](../../.agents/notes/implemented/process/2026-09-23-desktop-release-artifacts.md) records dependency and publication ownership.

## Known limitations

The distribution target is macOS ARM64. Windows, Intel Mac, Linux, and automatic application updates are not configured. Public signing and notarization require an Apple Developer membership and the secrets above; ad-hoc CI artifacts are for development use.
