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
    if (process.env.JINXED_LIVE !== '1') {
      console.error(
        'test:live BLOCKED/NOT_RUN: explicit opt-in (JINXED_LIVE=1) and dedicated operator-approved accounts required.',
      );
      process.exit(3);
    }
    return existsSync('tests/live')
      ? runStep('test:live', 'pnpm', ['exec', 'vitest', 'run', 'tests/live'])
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
