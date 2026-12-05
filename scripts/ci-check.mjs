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
  // WP-03: migrations apply to the development database; the audit verifier runs NON-VACUOUSLY against a fresh test
  // database seeded with a real audit flow (>= 3 streams, every stream checkpointed; review WP-03 #4).
  ['db:migrate', ['db:migrate']],
  // WP-05 review round 1: the NATS stream and pull durables are provisioned by the admin identity (idempotent); the
  // runtime identities can no longer create them (smoke:dist starts the scheduler against them).
  ['bus:provision', ['bus:provision']],
  ['audit:verify', ['audit:verify:ci']],
  ['build', ['build']],
  ['smoke:dist', ['smoke:dist']],
  // WP-09 (G09): Playwright against the real web app + API + Postgres + docker-sandboxed FAKE workers (tests/e2e).
  ['test:e2e', ['test:e2e']],
];
// Suites that are mandatory only once their gate is implemented. Keep in sync with docs/test-matrix.md.
// Fixed in code (reviewed change), not overridable via env: a suite leaves this set when its gate is reached.
// WP-04: test:chaos became mandatory (real SIGKILL recovery of the outbox → bus → inbox path and lease holders).
const NOT_YET_MANDATORY = new Set(['test:load']);
// Suites not implemented at all are listed explicitly so the report never omits them.
const NOT_IMPLEMENTED = [
  ['test:live', 'BLOCKED: requires operator-approved live accounts (spec §21)'],
];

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
for (const [name, reason] of NOT_IMPLEMENTED) results.push({ name, status: 'NOT_RUN', reason });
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
