import { readFile } from 'node:fs/promises';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { createApiClient, type SuccessBody, type Operation } from '@jinxed/api-client';
import { generateSchemaTypes, SCHEMA_PATH } from '../../packages/api-client/src/generate';

describe('generated API client (packages/api-client)', () => {
  it('src/schema.ts is current with docs/api/openapi.json (regenerate with `pnpm api:client`)', async () => {
    expect(await generateSchemaTypes()).toBe(await readFile(SCHEMA_PATH, 'utf8'));
  });

  it('types follow the OpenAPI document', () => {
    type Project = SuccessBody<Operation<'/api/v1/projects/{projectId}', 'get'>>;
    expectTypeOf<Project['lifecycle']>().toEqualTypeOf<
      'DRAFT' | 'CONFIGURED' | 'ACTIVE' | 'PAUSED' | 'ARCHIVED' | 'DELETING' | 'DELETED'
    >();
    type Revoke = SuccessBody<Operation<'/api/v1/projects/{projectId}/members/{userId}', 'delete'>>;
    expectTypeOf<Revoke>().toEqualTypeOf<null>();
  });

  it('builds encoded URLs, query, headers and JSON body; maps typed errors and network failures', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const replies = [
      new Response(JSON.stringify({ id: 'p1' }), { status: 201 }),
      new Response(
        JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found', requestId: 'r' } }),
        { status: 404 },
      ),
      new Response(null, { status: 204 }),
    ];
    const client = createApiClient({
      baseUrl: 'http://api.invalid',
      headers: () => ({ 'x-jinxed-dev-user': 'alice' }),
      fetch: (async (url: URL, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return replies.shift()!;
      }) as unknown as typeof fetch,
    });
    const created = await client.post('/api/v1/workspaces/{workspaceId}/projects', {
      path: { workspaceId: 'a/b?c' },
      body: { name: 'N', goal: 'G' },
      headers: { 'idempotency-key': 'key-12345678' },
    });
    expect(created).toMatchObject({ ok: true, status: 201, data: { id: 'p1' } });
    expect(calls[0]!.url).toBe('http://api.invalid/api/v1/workspaces/a%2Fb%3Fc/projects');
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.headers).toMatchObject({
      'x-jinxed-dev-user': 'alice',
      'content-type': 'application/json',
      'idempotency-key': 'key-12345678',
    });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ name: 'N', goal: 'G' });

    const missing = await client.get('/api/v1/organizations', { query: { limit: 5 } });
    expect(calls[1]!.url).toBe('http://api.invalid/api/v1/organizations?limit=5');
    expect(missing).toEqual({
      ok: false,
      status: 404,
      error: { code: 'NOT_FOUND', message: 'not found', requestId: 'r' },
    });

    const del = await client.delete('/api/v1/projects/{projectId}/members/{userId}', {
      path: { projectId: 'p', userId: 'u' },
      headers: { 'if-match': '1' },
    });
    expect(del).toMatchObject({ ok: true, status: 204, data: null });

    await expect(client.get('/api/v1/projects/{projectId}', {})).rejects.toThrow(
      /missing path parameter/,
    );
    const offline = createApiClient({
      baseUrl: 'http://api.invalid',
      fetch: (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    expect(await offline.get('/api/v1/organizations')).toEqual({
      ok: false,
      status: 0,
      error: null,
    });
  });
});
