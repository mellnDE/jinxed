import { describe, expect, it } from 'vitest';
import { buildChangelog, isValidReleaseTag, rollbackPlan } from './index';

describe('release metadata', () => {
  it('changelog groups merged PRs; rollback plan never auto-reverses data migrations', () => {
    const log = buildChangelog('v1.2.0', [
      { number: 3, title: 'Add export', mergeSha: 'a'.repeat(40), category: 'feature' },
      { number: 2, title: 'Fix crash\ninjected line', mergeSha: 'b'.repeat(40), category: 'bug' },
    ]);
    expect(log).toContain('### Fixes\n\n- Fix crash injected line (#2, bbbbbbbbbbbb)');
    expect(log.indexOf('Fixes')).toBeLessThan(log.indexOf('Features'));
    const plan = rollbackPlan({
      previousSha: 'c'.repeat(40),
      targetSha: 'd'.repeat(40),
      mergeShas: ['1'.repeat(40), '2'.repeat(40)],
      changedPaths: ['src/a.ts', 'db/migrations/0002_add.sql'],
    });
    expect(plan).toMatchObject({
      automaticDataRollback: false,
      requiresApproval: true,
      dataMigrationPaths: ['db/migrations/0002_add.sql'],
      revertShas: ['2'.repeat(40), '1'.repeat(40)],
    });
    expect(isValidReleaseTag('v1.2.0')).toBe(true);
    expect(isValidReleaseTag('v1.2.0; rm -rf /')).toBe(false);
  });
});
