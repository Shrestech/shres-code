import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'
import { vitestExecArgv } from './vitest.shared.ts'

// Opt-in desktop performance lane: a real Electron launch per scenario, which
// no default Vitest config includes (the unit inventory covers *.spec.ts
// only). It reports numbers without timing assertions and is never part of CI
// (see apps/desktop/README.md).
export default defineConfig({
  // Same resolution note as vitest.config.ts: the tsconfig.base.json paths
  // facade has no include (match-all), so the lane resolves bare workspace
  // imports to source like every other suite.
  plugins: [tsconfigPaths({ projects: ['./tsconfig.base.json'] })],
  test: {
    execArgv: vitestExecArgv,
    include: ['apps/desktop/tests/**/*.perf.ts'],
    testTimeout: 1_800_000,
    hookTimeout: 300_000,
    fileParallelism: false,
    // Scenario output is the product; do not capture it behind vitest's console intercept.
    disableConsoleIntercept: true,
  },
})
