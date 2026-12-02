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
 * the API directly; every call is re-authorized by the API.
 */
const API_URL = process.env.JINXED_API_URL ?? 'http://127.0.0.1:4000';

export type ApiFailure = {
  ok: false;
  kind: 'unauthenticated' | 'forbidden' | 'not_found' | 'conflict' | 'invalid' | 'unavailable';
  code: string;
};
export type ApiResult<T> = { ok: true; data: T } | ApiFailure;

const KIND: Record<number, ApiFailure['kind']> = {
  400: 'invalid',
  401: 'unauthenticated',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
};

/** Runs a typed API call as the current (DEV) identity; no identity → unauthenticated without calling. */
export async function call<T>(
  fn: (c: ApiClient) => Promise<ApiResponse<T>>,
): Promise<ApiResult<T>> {
  const user = await currentDevUser();
  if (!user) return { ok: false, kind: 'unauthenticated', code: 'UNAUTHENTICATED' };
  const client = createApiClient({
    baseUrl: API_URL,
    headers: () => ({ 'x-jinxed-dev-user': user }),
    timeoutMs: 5000,
  });
  const r = await fn(client);
  if (r.ok) return { ok: true, data: r.data };
  if (r.status === 0) return { ok: false, kind: 'unavailable', code: 'DEPENDENCY_UNAVAILABLE' };
  return {
    ok: false,
    kind: KIND[r.status] ?? 'unavailable',
    code: r.error?.code ?? `HTTP_${r.status}`,
  };
}

type Items<P extends Parameters<ApiClient['get']>[0]> =
  SuccessBody<Operation<P, 'get'>> extends { items: (infer I)[] } ? I : never;
export type Org = Items<'/api/v1/organizations'>;
export type Workspace = Items<'/api/v1/organizations/{orgId}/workspaces'>;
export type ProjectSummary = Items<'/api/v1/workspaces/{workspaceId}/projects'>;
