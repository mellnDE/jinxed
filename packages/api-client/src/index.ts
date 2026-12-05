import type { components, paths } from './schema';

/**
 * Typed client for REST /api/v1. Types are GENERATED from docs/api/openapi.json (src/schema.ts, `pnpm api:client`);
 * this file is a thin fetch wrapper. It never decides authorization: the API re-checks every request.
 */
export type { components, paths } from './schema';

export type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
export type ErrorBody = components['schemas']['ErrorBody'];

/** Paths that define the given method. */
export type PathsWith<M extends Method> = {
  [P in keyof paths]: paths[P][M] extends { responses: unknown } ? P : never;
}[keyof paths];

export type Operation<P extends keyof paths, M extends Method> = paths[P][M];

type Params<O> = O extends { parameters: infer X } ? X : never;
type PathParams<O> = Params<O> extends { path: infer A } ? A : undefined;
type QueryParams<O> = Params<O> extends { query?: infer Q } ? Q : undefined;
type JsonOf<X> = X extends { content: { 'application/json': infer J } } ? J : unknown;
export type RequestBody<O> = O extends { requestBody: { content: { 'application/json': infer B } } }
  ? B
  : O extends { requestBody?: { content: { 'application/json': infer B } } }
    ? B
    : undefined;
export type SuccessBody<O> = O extends { responses: infer R }
  ? 200 extends keyof R
    ? JsonOf<R[200]>
    : 201 extends keyof R
      ? JsonOf<R[201]>
      : 204 extends keyof R
        ? null
        : unknown
  : never;

export interface RequestOptions<O> {
  path?: PathParams<O>;
  query?: QueryParams<O>;
  body?: RequestBody<O>;
  /** e.g. Idempotency-Key, If-Match, Last-Event-ID; authentication headers come from the client options. */
  headers?: Record<string, string>;
}

export type ApiResponse<T> =
  | { ok: true; status: number; data: T; headers: Headers }
  | { ok: false; status: number; error: ErrorBody['error'] | null };

export interface ApiClientOptions {
  /** Origin of the API, e.g. http://127.0.0.1:4000 (paths already include /api/v1). */
  baseUrl: string;
  /** Per-request authentication headers (dev header in development, bearer token with OIDC). */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export function createApiClient(opts: ApiClientOptions) {
  const doFetch = opts.fetch ?? fetch;
  async function request<M extends Method, P extends PathsWith<M>>(
    method: M,
    path: P,
    init: RequestOptions<Operation<P, M>> = {},
  ): Promise<ApiResponse<SuccessBody<Operation<P, M>>>> {
    const pathParams = (init.path ?? {}) as Record<string, string>;
    const url = new URL(
      String(path).replace(/\{(\w+)\}/g, (_, k: string) => {
        const v = pathParams[k];
        if (typeof v !== 'string' || v === '') throw new Error(`missing path parameter ${k}`);
        return encodeURIComponent(v);
      }),
      opts.baseUrl,
    );
    for (const [k, v] of Object.entries((init.query ?? {}) as Record<string, unknown>)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    const hasBody = init.body !== undefined;
    let res: Response;
    try {
      res = await doFetch(url, {
        method: method.toUpperCase(),
        headers: {
          ...(opts.headers ? await opts.headers() : {}),
          ...(hasBody ? { 'content-type': 'application/json' } : {}),
          ...init.headers,
        },
        ...(hasBody ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
    } catch {
      return { ok: false, status: 0, error: null };
    }
    if (res.ok) {
      const data = res.status === 204 ? null : await res.json();
      return {
        ok: true,
        status: res.status,
        data: data as SuccessBody<Operation<P, M>>,
        headers: res.headers,
      };
    }
    const body = (await res.json().catch(() => null)) as ErrorBody | null;
    return { ok: false, status: res.status, error: body?.error ?? null };
  }
  return {
    request,
    get: <P extends PathsWith<'get'>>(path: P, init?: RequestOptions<Operation<P, 'get'>>) =>
      request('get', path, init),
    post: <P extends PathsWith<'post'>>(path: P, init?: RequestOptions<Operation<P, 'post'>>) =>
      request('post', path, init),
    put: <P extends PathsWith<'put'>>(path: P, init?: RequestOptions<Operation<P, 'put'>>) =>
      request('put', path, init),
    patch: <P extends PathsWith<'patch'>>(path: P, init?: RequestOptions<Operation<P, 'patch'>>) =>
      request('patch', path, init),
    delete: <P extends PathsWith<'delete'>>(
      path: P,
      init?: RequestOptions<Operation<P, 'delete'>>,
    ) => request('delete', path, init),
  };
}
export type ApiClient = ReturnType<typeof createApiClient>;
