// Entry point for suites that are not plain vitest projects. Unimplemented suites FAIL loudly.
import { existsSync } from 'node:fs';
import { runStep } from './lib-report.mjs';

const suite = process.argv[2];
const impl = {
  e2e: () =>
    existsSync('tests/e2e/playwright.config.ts')
      ? runStep('test:e2e', 'pnpm', [
          'exec',
          'playwright',
          'test',
          '-c',
          'tests/e2e/playwright.config.ts',
          '--trace',
          'off',
        ])
      : null,
  live: () => {
    // WP-06: the preflight decides (no provider call) and writes artifacts/test-reports/live-g06-preflight.json.
    // Anything missing → BLOCKED (exit 3), never a pass. Only a READY preflight runs the live contract suite.
    const pre = runStep('live:preflight', 'node', ['scripts/live-preflight.mjs']);
    if (pre.exitCode !== 0) {
      console.error(
        'test:live BLOCKED/NOT_RUN: see artifacts/test-reports/live-g06-preflight.json for the missing operator inputs.',
      );
      process.exit(3);
    }
    return existsSync('tests/live')
      ? runStep('test:live', 'pnpm', [
          'exec',
          'vitest',
          'run',
          '--project',
          'live',
          '--outputFile.junit=artifacts/test-reports/junit-live.xml',
        ])
      : null;
  },
  'audit-verify': () =>
    existsSync('packages/audit/src/cli/verify.ts')
      ? runStep('audit:verify', 'pnpm', ['exec', 'tsx', 'packages/audit/src/cli/verify.ts'])
      : null,
};
const fn = impl[suite];
if (!fn) {
  console.error(`unknown suite ${suite}`);
  process.exit(2);
}
const r = fn();
if (!r) {
  console.error(`${suite}: NOT_IMPLEMENTED — this suite does not exist yet and cannot pass.`);
  process.exit(1);
}
process.exit(r.exitCode);
