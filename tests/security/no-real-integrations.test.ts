import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXECUTORS, executorFor } from '@jinxed/action-broker';

// G03 "no real harness and no external write before G03": structural checks over the code base. The behavioural side
// (unknown action / no executor → DENY, fake write only inside the configured scope) is in action-broker.test.ts.
const root = join(import.meta.dirname, '..', '..');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '.next') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sources(p));
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

const productSources = () =>
  ['packages', 'apps'].flatMap((top) =>
    readdirSync(join(root, top))
      .map((pkg) => join(root, top, pkg, 'src'))
      .filter((d) => {
        try {
          return statSync(d).isDirectory();
        } catch {
          return false;
        }
      })
      .flatMap(sources),
  );

describe('no real harness, no real external write (pre-G03 invariants)', () => {
  it('the Action Broker registers only internal and fake executors', () => {
    expect(Object.keys(EXECUTORS).sort()).toEqual([
      'fake.external_write',
      // WP-04: deterministic FAKE model call (budget reservation/commit only; no network, no provider)
      'fake.model.invoke',
      'internal.noop',
    ]);
    expect(Object.isFrozen(EXECUTORS)).toBe(true);
    for (const a of ['git.push', 'pr.merge', 'deploy.production', 'shell.exec', 'toString']) {
      expect(executorFor(a)).toBeUndefined();
    }
  });

  it('harness adapters and the git provider contain no implementation yet', () => {
    for (const pkg of ['harness-adapters', 'git-provider']) {
      const files = readdirSync(join(root, 'packages', pkg));
      expect(files.filter((f) => f !== 'README.md')).toEqual([]);
    }
  });

  it('product code has no process spawning or outbound network client except the reviewed call sites', () => {
    const NET =
      /from '(node:)?(child_process|https?|net|tls|dgram)'|from '(undici|axios|got|node-fetch|@octokit\/[^']+|openai|@anthropic-ai\/[^']+)'|\bfetch\(/;
    const hits = productSources()
      .filter((f) => NET.test(readFileSync(f, 'utf8')))
      .map((f) => relative(root, f))
      .sort();
    expect(hits).toEqual([
      // worker health probe to the configured gateway (WP-00)
      'apps/worker/src/main.ts',
      // `git rev-parse HEAD` via execFileSync argv for the report (no shell)
      'packages/audit/src/cli/verify.ts',
      // WP-04: `consumer.fetch(...)` is the JetStream pull API on the control-plane NATS connection (no HTTP client)
      'packages/communication/src/consumer.ts',
      // isIP only (no connection is opened by the egress policy itself)
      'packages/worker-runtime/src/egress.ts',
    ]);
    expect(productSources().length).toBeGreaterThan(50);
  });
});
