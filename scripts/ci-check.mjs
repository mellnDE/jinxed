// Runs all mandatory local checks for the currently reached gates and writes an evidence report.
// Suites for gates not yet implemented are listed as NOT_RUN — never counted as passed (spec §19).
import { gitDirty, gitSha, runStep, writeReport } from './lib-report.mjs';

const pnpm = 'pnpm';
const steps = [
  ['format', ['format:check']],
  ['lint', ['lint']],
  ['typecheck', ['typecheck']],
  ['secrets-scan', ['secrets:scan']],
  ['test:unit', ['test:unit']],
  ['test:contracts', ['test:contracts']],
  ['test:integration', ['test:integration']],
  ['test:isolation', ['test:isolation']],
  ['test:security', ['test:security']],
  ['test:adversarial', ['test:adversarial']],
  ['test:chaos', ['test:chaos']],
  ['test:load', ['test:load']],
  ['build', ['build']],
];
// Suites that are mandatory only once their gate is implemented. Keep in sync with docs/test-matrix.md.
const NOT_YET_MANDATORY = new Set(
  (
    process.env.JINXED_CI_NOT_YET_MANDATORY ??
    'test:contracts,test:isolation,test:security,test:adversarial,test:chaos,test:load'
  )
    .split(',')
    .filter(Boolean),
);

const results = [];
for (const [name, args] of steps) {
  if (NOT_YET_MANDATORY.has(name)) {
    results.push({
      name,
      status: 'NOT_RUN',
      reason: 'gate not yet implemented; see docs/implementation-status.md',
    });
    continue;
  }
  results.push(runStep(name, pnpm, args));
}
const failed = results.filter((r) => r.status === 'FAILED');
const report = {
  kind: 'ci-check',
  commit: gitSha(),
  workingTreeDirty: gitDirty(),
  node: process.version,
  finishedAt: new Date().toISOString(),
  overall: failed.length === 0 ? 'PASSED' : 'FAILED',
  results,
};
const path = writeReport(`ci-check-${report.commit.slice(0, 12)}.json`, report);
console.log(`\nci:check ${report.overall} — report: ${path}`);
for (const r of results)
  console.log(
    `  ${r.status.padEnd(8)} ${r.name}${r.exitCode !== undefined ? ` (exit ${r.exitCode})` : ''}`,
  );
process.exit(failed.length === 0 ? 0 : 1);
