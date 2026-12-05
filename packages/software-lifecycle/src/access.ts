import { JinxedError } from '@jinxed/contracts';
import {
  isGitProviderError,
  type GitProvider,
  type GitProviderRegistry,
  type PermissionGroup,
  type ProviderToken,
  type RepoRef,
} from '@jinxed/git-provider';
import { resolveRegistered, type SecretBroker } from '@jinxed/secret-broker';
import { ExecutorRefusal } from '@jinxed/action-broker';
import {
  loadInstallation,
  repoRef,
  type GitScope,
  type InstallationRow,
  type RepositoryRow,
} from './store';

/** Secret purposes (registered on the secret_refs rows by the operator). */
export const PURPOSE_PROVIDER_TOKEN = 'git.provider.token'; // secret-scan:allow secret purpose NAME, no value
export const PURPOSE_WEBHOOK_VERIFY = 'git.webhook.verify';

export interface GitRuntime {
  providers: GitProviderRegistry;
  secrets: SecretBroker;
  /** Bound for every provider call (default 10 s); a timeout of a mutation is an UNCERTAIN outcome. */
  timeoutMs?: number;
}

export function providerFor(rt: GitRuntime, kind: string): GitProvider {
  const p = (rt.providers as Record<string, GitProvider | undefined>)[kind];
  if (!p) {
    throw new JinxedError('DEPENDENCY_UNAVAILABLE', 'git provider not configured', {
      reason: 'PROVIDER_NOT_CONFIGURED',
    });
  }
  return p;
}

async function secretRef(s: GitScope, name: string) {
  const r = await s.q.query<{
    ref: string;
    organization_id: string;
    project_id: string;
    purposes: string[];
  }>(
    `SELECT ref, organization_id, project_id, purposes FROM jinxed.secret_refs
     WHERE organization_id = $1 AND project_id = $2 AND name = $3`,
    [s.organizationId, s.projectId, name],
  );
  const row = r.rows[0];
  if (!row) {
    throw new JinxedError('FORBIDDEN', 'secret not available for this purpose/scope', {
      reason: 'UNKNOWN_REF',
    });
  }
  return {
    ref: row.ref,
    organizationId: row.organization_id,
    projectId: row.project_id,
    purposes: row.purposes,
  };
}

/**
 * Runs fn with the material of a registered project secret (purpose-bound, short-lived handle, revoked afterwards).
 * The material never leaves the callback.
 */
export async function withSecret<T>(
  rt: GitRuntime,
  s: GitScope,
  name: string,
  purpose: string,
  fn: (use: <R>(f: (material: string) => R) => R) => Promise<T>,
): Promise<T> {
  const reg = await secretRef(s, name);
  const handle = await resolveRegistered(rt.secrets, reg, purpose, {
    organizationId: s.organizationId,
    projectId: s.projectId,
    principalId: s.actorId,
  });
  try {
    return await fn((f) => handle.use(purpose, f));
  } finally {
    await rt.secrets.revoke(handle.handleId);
  }
}

/**
 * Mints a repository- and permission-scoped installation token through the secret broker (installation key, purpose
 * `git.provider.token`), runs fn and revokes the token. Registry state is re-checked here: a revoked repository or
 * installation never gets a token (REPOSITORY_NOT_ACTIVE / INSTALLATION_REVOKED).
 */
export async function withRepoToken<T>(
  rt: GitRuntime,
  s: GitScope,
  repo: RepositoryRow,
  permission: PermissionGroup,
  fn: (p: GitProvider, token: ProviderToken) => Promise<T>,
): Promise<T> {
  if (repo.status !== 'active') throw new ExecutorRefusal('REPOSITORY_NOT_ACTIVE');
  const inst = await loadInstallation(s, repo.installation_id);
  if (!inst) throw new ExecutorRefusal('INSTALLATION_REVOKED');
  return withInstallationToken(rt, s, inst, repoRef(repo), permission, fn);
}

/** Same as withRepoToken for a repository that is not registered yet (registration reads it first). */
export async function withInstallationToken<T>(
  rt: GitRuntime,
  s: GitScope,
  inst: InstallationRow,
  ref: RepoRef,
  permission: PermissionGroup,
  fn: (p: GitProvider, token: ProviderToken) => Promise<T>,
): Promise<T> {
  if (inst.status !== 'active') throw new ExecutorRefusal('INSTALLATION_REVOKED');
  if (!inst.permissions.includes(permission)) {
    throw new ExecutorRefusal('INSTALLATION_PERMISSION_MISSING');
  }
  const provider = providerFor(rt, inst.provider);
  let token: ProviderToken;
  try {
    token = await withSecret(rt, s, inst.key_secret_name, PURPOSE_PROVIDER_TOKEN, (use) =>
      provider.mintToken(
        { installationId: inst.external_id, repositories: [ref], permission },
        use,
      ),
    );
  } catch (err) {
    throw toRefusal(err);
  }
  try {
    return await fn(provider, token);
  } finally {
    // revoked at the provider too (review round 1 minor 3); best effort — the token expires anyway
    await provider.revokeToken(token).catch(() => token.revoke());
  }
}

/** Provider error → executor refusal (fail closed; uncertain outcomes are named as such). */
export function toRefusal(err: unknown): unknown {
  if (err instanceof ExecutorRefusal) return err;
  if (isGitProviderError(err)) {
    if (err.uncertain) {
      return new ExecutorRefusal('PROVIDER_OUTCOME_UNCERTAIN', 'provider outcome uncertain', {
        reasons: [`PROVIDER_${err.code}`],
      });
    }
    return new ExecutorRefusal(`PROVIDER_${err.code}`, 'provider refused the request');
  }
  if (err instanceof JinxedError && err.code === 'FORBIDDEN') {
    const reason = String((err.details as { reason?: unknown } | undefined)?.reason ?? 'SECRET');
    return new ExecutorRefusal(
      /^[A-Z_]{2,60}$/.test(reason) ? `SECRET_${reason}` : 'SECRET_DENIED',
    );
  }
  return err;
}

/** Calls the provider, mapping its errors to refusals. */
export async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw toRefusal(err);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Resource ids (canonical; policy scope targets are `git:<repositoryId>` prefixes)

export const repoResource = (repositoryId: string) => `git:${repositoryId}`;
export const branchResource = (repositoryId: string, branch: string) =>
  `git:${repositoryId}/branch/${branch}`;
export const issueResource = (repositoryId: string, n: number) => `git:${repositoryId}/issue/${n}`;
export const prResource = (repositoryId: string, n: number) => `git:${repositoryId}/pr/${n}`;
export const releaseResource = (repositoryId: string, tag: string) =>
  `git:${repositoryId}/release/${tag}`;

const RES_RE =
  /^git:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/(branch|issue|pr|release)\/(.+))?$/;

export interface ParsedResource {
  repositoryId: string;
  kind: 'repo' | 'branch' | 'issue' | 'pr' | 'release';
  value: string | null;
}

export function parseResource(id: string): ParsedResource {
  const m = RES_RE.exec(id);
  if (!m) throw new ExecutorRefusal('RESOURCE_INVALID');
  return {
    repositoryId: m[1]!,
    kind: (m[2] as ParsedResource['kind'] | undefined) ?? 'repo',
    value: m[3] ?? null,
  };
}

export function numberOf(p: ParsedResource, kind: 'issue' | 'pr'): number {
  if (p.kind !== kind || !p.value || !/^[1-9][0-9]{0,9}$/.test(p.value)) {
    throw new ExecutorRefusal('RESOURCE_INVALID');
  }
  return Number(p.value);
}
