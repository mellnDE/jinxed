import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Regression for review finding WP-00 #2: dependency rules must fire for pnpm-resolved node_modules.
const root = join(import.meta.dirname, '..', '..');
const bin = join(root, 'node_modules', '.bin', 'depcruise');

function cruise(target: string): { code: number; out: string } {
  try {
    const out = execFileSync(
      bin,
      [target, '--config', join(root, '.dependency-cruiser.cjs'), '--output-type', 'err'],
      {
        cwd: join(root, 'tests', 'fixtures', 'arch-violation'),
        encoding: 'utf8',
      },
    );
    return { code: 0, out };
  } catch (e) {
    const err = e as { status: number; stdout: string };
    return { code: err.status, out: err.stdout };
  }
}

describe('architecture rules (dependency-cruiser)', () => {
  it('rejects a worker importing pg', () => {
    const r = cruise('apps');
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('worker-no-db');
  }, 60_000);
  it('rejects contracts importing an infrastructure client', () => {
    const r = cruise('packages');
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('domain-contracts-pure');
  }, 60_000);
  it('the real code base has no violations', () => {
    const out = execFileSync(bin, ['apps', 'packages', '--config', '.dependency-cruiser.cjs'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(out).toContain('no dependency violations');
  }, 60_000);
});
