import {
  createApiClient,
  type ApiClient,
  type ApiResponse,
  type Operation,
  type SuccessBody,
} from '@jinxed/api-client';
import { currentDevUser } from './dev-auth';

/**
 * Server-side access to /api/v1 through the GENERATED typed client (@jinxed/api-client). The browser never talks to
 * the API directly and never receives an API credential; every call is re-authorized by the API under the caller's
 * identity. Nothing is cached here: every render re-reads (scope can change between two requests).
 */
export const API_URL = process.env.JINXED_API_URL ?? 'http://127.0.0.1:4000';

export type FailureKind =
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'invalid'
  | 'rate_limited'
  | 'unavailable'
  | 'offline';
export type ApiFailure = {
  ok: false;
  kind: FailureKind;
  status: number;
  code: string;
  /** Reason codes of POLICY_DENIED / CONFLICT details (fixed vocabulary, safe to display). */
  reasons: string[];
};
export type ApiResult<T> = { ok: true; data: T; headers: Headers | null } | ApiFailure;

const KIND: Record<number, FailureKind> = {
  400: 'invalid',
  401: 'unauthenticated',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  422: 'invalid',
  429: 'rate_limited',
  501: 'unavailable',
  503: 'unavailable',
};
const CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Sanitizes reason codes from error details: only UPPER_SNAKE identifiers survive (no echo of free text). */
function reasonCodes(details: unknown): string[] {
  if (!details || typeof details !== 'object') return [];
  const d = details as Record<string, unknown>;
  const out: string[] = [];
  for (const k of ['reasonCodes', 'failedGuards'] as const) {
    const v = d[k];
    if (Array.isArray(v))
      for (const x of v) if (typeof x === 'string' && CODE_RE.test(x)) out.push(x);
  }
  if (typeof d.reason === 'string' && CODE_RE.test(d.reason)) out.push(d.reason);
  return out.slice(0, 20);
}

export async function apiHeaders(): Promise<Record<string, string> | null> {
  const user = await currentDevUser();
  return user ? { 'x-jinxed-dev-user': user } : null;
}

/** Runs a typed API call as the current (DEV) identity; no identity → unauthenticated without calling. */
export async function call<T>(
  fn: (c: ApiClient) => Promise<ApiResponse<T>>,
): Promise<ApiResult<T>> {
  const headers = await apiHeaders();
  if (!headers)
    return {
      ok: false,
      kind: 'unauthenticated',
      status: 401,
      code: 'UNAUTHENTICATED',
      reasons: [],
    };
  const client = createApiClient({
    baseUrl: API_URL,
    headers: () => headers,
    timeoutMs: 8000,
    fetch: (input, init) => fetch(input, { ...init, cache: 'no-store' }),
  });
  const r = await fn(client);
  if (r.ok) return { ok: true, data: r.data, headers: r.headers };
  if (r.status === 0)
    return { ok: false, kind: 'offline', status: 0, code: 'DEPENDENCY_UNAVAILABLE', reasons: [] };
  const code = r.error?.code && CODE_RE.test(r.error.code) ? r.error.code : `HTTP_${r.status}`;
  return {
    ok: false,
    kind: KIND[r.status] ?? 'unavailable',
    status: r.status,
    code,
    reasons: reasonCodes(r.error?.details),
  };
}

type Get<P extends Parameters<ApiClient['get']>[0]> = SuccessBody<Operation<P, 'get'>>;
type Items<P extends Parameters<ApiClient['get']>[0]> =
  Get<P> extends { items: (infer I)[] } ? I : never;

export type Org = Items<'/api/v1/organizations'>;
export type Workspace = Items<'/api/v1/organizations/{orgId}/workspaces'>;
export type ProjectSummary = Items<'/api/v1/workspaces/{workspaceId}/projects'>;
export type Project = Get<'/api/v1/projects/{projectId}'>;
export type GlobalOverview = Get<'/api/v1/global/overview'>;
export type PortfolioEntry = GlobalOverview['portfolio'][number];
export type Activity = Items<'/api/v1/global/activity'>;
export type SessionSummary = Items<'/api/v1/projects/{projectId}/sessions'>;
export type SessionDetail = Get<'/api/v1/projects/{projectId}/sessions/{sessionId}'>;
export type Task = Items<'/api/v1/projects/{projectId}/tasks'>;
export type TaskGraph = Get<'/api/v1/projects/{projectId}/task-graph'>;
export type Approval = Items<'/api/v1/projects/{projectId}/approvals'>;
export type VerificationRun = Items<'/api/v1/projects/{projectId}/verification/runs'>;
export type VerificationRunDetail = Get<'/api/v1/projects/{projectId}/verification/runs/{runId}'>;
export type Budget = Get<'/api/v1/projects/{projectId}/budget'>;
export type Orchestration = Get<'/api/v1/projects/{projectId}/orchestration'>;
export type AgentDefinition = Items<'/api/v1/orgs/{orgId}/agent-definitions'>;
export type Assignment = Items<'/api/v1/projects/{projectId}/agent-assignments'>;
export type Instance = Items<'/api/v1/projects/{projectId}/orchestration/instances'>;
export type Worker = Items<'/api/v1/orgs/{orgId}/workers'>;
export type Member = Items<'/api/v1/projects/{projectId}/members'>;
export type Autonomy = Get<'/api/v1/projects/{projectId}/autonomy'>;
export type Policy = Get<'/api/v1/projects/{projectId}/policy'>;
export type AuditItem = Items<'/api/v1/projects/{projectId}/audit/events'>;
