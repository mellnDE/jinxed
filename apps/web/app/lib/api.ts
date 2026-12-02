import { currentDevUser } from './dev-auth';

/** Server-side API client. The browser never talks to the API directly; every call is re-authorized by the API. */
const API_URL = process.env.JINXED_API_URL ?? 'http://127.0.0.1:4000';

export type ApiFailure = {
  ok: false;
  kind: 'unauthenticated' | 'forbidden' | 'not_found' | 'conflict' | 'invalid' | 'unavailable';
  code: string;
  message: string;
};
export type ApiResult<T> = { ok: true; data: T } | ApiFailure;

const KIND: Record<number, ApiFailure['kind']> = {
  400: 'invalid',
  401: 'unauthenticated',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
};

export async function api<T>(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<ApiResult<T>> {
  const user = await currentDevUser();
  if (!user) {
    return {
      ok: false,
      kind: 'unauthenticated',
      code: 'UNAUTHENTICATED',
      message: 'not signed in',
    };
  }
  let res: Response;
  try {
    res = await fetch(`${API_URL}/api/v1${path}`, {
      method: init.method ?? 'GET',
      cache: 'no-store',
      headers: {
        'x-jinxed-dev-user': user,
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    return {
      ok: false,
      kind: 'unavailable',
      code: 'DEPENDENCY_UNAVAILABLE',
      message: 'API unreachable',
    };
  }
  if (res.ok) return { ok: true, data: (await res.json()) as T };
  const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
  return {
    ok: false,
    kind: KIND[res.status] ?? 'unavailable',
    code: body?.error?.code ?? `HTTP_${res.status}`,
    message: `request failed (${res.status})`,
  };
}

export interface Org {
  id: string;
  name: string;
  slug: string;
  myRoles: string[];
}
export interface Workspace {
  id: string;
  organizationId: string;
  name: string;
}
export interface ProjectSummary {
  id: string;
  organizationId: string;
  workspaceId: string;
  name: string;
  lifecycle: string;
  access: 'member' | 'metadata';
  myRoles: string[];
}
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
