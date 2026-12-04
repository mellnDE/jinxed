import { defineConfig } from 'vitest/config';

// One vitest project per suite. A suite without test files FAILS (no passWithNoTests),
// so absent suites can never report success (spec §19).
const suite = (name: string, include: string[], extra: Record<string, unknown> = {}) => ({
  test: {
    name,
    include,
    environment: 'node',
    env: { JINXED_PROFILE: 'test' },
    testTimeout: 30_000,
    hookTimeout: 60_000,
    ...extra,
  },
});

export default defineConfig({
  test: {
    reporters: ['default', 'junit'],
    outputFile: { junit: 'artifacts/test-reports/junit.xml' }, // overridden per suite in package.json
    projects: [
      suite('unit', [
        'packages/*/src/**/*.test.ts',
        'apps/*/src/**/*.test.ts',
        'tests/unit/**/*.test.ts',
      ]),
      suite('integration', ['tests/integration/**/*.test.ts'], { fileParallelism: false }),
      suite('contracts', ['tests/contracts/**/*.test.ts']),
      suite('isolation', ['tests/isolation/**/*.test.ts'], { fileParallelism: false }),
      suite('security', ['tests/security/**/*.test.ts'], { fileParallelism: false }),
      suite('adversarial', ['tests/adversarial/**/*.test.ts'], { fileParallelism: false }),
      suite('chaos', ['tests/chaos/**/*.test.ts'], { fileParallelism: false }),
      suite('load', ['tests/load/**/*.test.ts'], { fileParallelism: false }),
      // WP-06 live G06: only with the explicit opt-in (scripts/run-suite.mjs live runs the preflight first); never part
      // of a default run, so no provider is ever called without it.
      ...(process.env.JINXED_LIVE === '1'
        ? [
            suite('live', ['tests/live/**/*.live.test.ts'], {
              fileParallelism: false,
              testTimeout: 300_000,
            }),
          ]
        : []),
    ],
  },
});
