import { protectedPathHits } from '@jinxed/git-provider';

/**
 * Release Manager domain rules (spec §10.4, P0 part: release metadata, changelog, rollback plan; ADR-0024). Merge is
 * never a deployment: a release is a DRAFT record with a changelog and a rollback plan; publishing a tag goes through
 * the Action Broker (`release.create`, approval in Supervised); deployment stays a separate protected action
 * (`deploy.production`, external approval) that WP-10 does not implement.
 */
export interface ReleasePr {
  number: number;
  title: string;
  mergeSha: string;
  category?: string | null;
}

export function buildChangelog(tag: string, prs: readonly ReleasePr[]): string {
  const groups = new Map<string, ReleasePr[]>();
  for (const p of prs) {
    const g =
      p.category === 'security'
        ? 'Security'
        : p.category === 'bug'
          ? 'Fixes'
          : p.category === 'feature'
            ? 'Features'
            : 'Changes';
    groups.set(g, [...(groups.get(g) ?? []), p]);
  }
  const order = ['Security', 'Fixes', 'Features', 'Changes'];
  const clip = (s: string) => s.replace(/[\r\n]+/g, ' ').slice(0, 200);
  const sections = order
    .filter((g) => groups.has(g))
    .map(
      (g) =>
        `### ${g}\n\n${groups
          .get(g)!
          .sort((a, b) => a.number - b.number)
          .map((p) => `- ${clip(p.title)} (#${p.number}, ${p.mergeSha.slice(0, 12)})`)
          .join('\n')}`,
    );
  return [`## ${clip(tag)}`, ...(sections.length ? sections : ['_No merged pull requests._'])].join(
    '\n\n',
  );
}

/** Paths that indicate a data migration (rollback must not blindly reverse a schema change). */
export const DATA_MIGRATION_PATTERNS = [
  '**/migrations/**',
  '**/migrate/**',
  '**/*.sql',
  '**/schema.prisma',
  '**/alembic/**',
];

export interface RollbackPlan {
  strategy: 'revert-merge-commits';
  previousSha: string;
  targetSha: string;
  revertShas: string[];
  dataMigrationPaths: string[];
  /** Destructive data rollback is never automatic (spec §10.4): a human decides. */
  automaticDataRollback: false;
  requiresApproval: true;
  steps: string[];
}

export function rollbackPlan(i: {
  previousSha: string;
  targetSha: string;
  mergeShas: readonly string[];
  changedPaths: readonly string[];
}): RollbackPlan {
  const migrationPaths = i.changedPaths.filter(
    (p) => protectedPathHits([p], DATA_MIGRATION_PATTERNS).length > 0,
  );
  const steps = [
    `Revert the merge commits in reverse order (${i.mergeShas.length}) on a new branch; open a PR through the jinxed merge gate.`,
    `Redeploy the previous artifact built from ${i.previousSha.slice(0, 12)} (separate deploy approval; merge is not deploy).`,
  ];
  if (migrationPaths.length) {
    steps.push(
      `Data migrations changed (${migrationPaths.length}): check compatibility of the previous release with the migrated schema; no automatic down-migration — a human decides.`,
    );
  }
  steps.push('Run the protected regression checks on the reverted head before merging the revert.');
  return {
    strategy: 'revert-merge-commits',
    previousSha: i.previousSha,
    targetSha: i.targetSha,
    revertShas: [...i.mergeShas].reverse(),
    dataMigrationPaths: migrationPaths.sort(),
    automaticDataRollback: false,
    requiresApproval: true,
    steps,
  };
}

const TAG_RE = /^v?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]{1,40})?$/;
export const isValidReleaseTag = (t: unknown): t is string =>
  typeof t === 'string' && TAG_RE.test(t);
