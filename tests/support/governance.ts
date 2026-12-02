import { expect } from 'vitest';
import { SEED } from '@jinxed/persistence';
import type { SeedUser, TestApi } from './api';

/** Helpers for WP-03 tests: real API calls only (no DB shortcuts for anything the API offers). */
const fakeBinding = { harness: 'fake-harness', modelFamily: 'fake-family-a' };
export const validProfile = {
  kind: 'development',
  primary: fakeBinding,
  coOrchestrator: { harness: 'fake-harness', modelFamily: 'fake-family-b' },
  verificationProfile: null,
};

/** Creates an ACTIVE project in the Acme workspace owned by `owner` (default alice). */
export async function activeProject(api: TestApi, name: string, owner: SeedUser = 'alice') {
  const c = api.as(owner);
  const r = await c.post(`/api/v1/workspaces/${SEED.workspaces.acme.id}/projects`, {
    name,
    goal: 'g',
  });
  expect(r.statusCode).toBe(201);
  const id = r.json().id as string;
  expect(
    (await c.patch(`/api/v1/projects/${id}/orchestration`, validProfile, { 'if-match': '0' }))
      .statusCode,
  ).toBe(200);
  const cur = (await c.get(`/api/v1/projects/${id}`)).json();
  const act = await c.post(`/api/v1/projects/${id}/activate`, undefined, {
    'if-match': `"${cur.version}"`,
  });
  expect(act.statusCode).toBe(200);
  return id;
}

export async function addMember(
  api: TestApi,
  projectId: string,
  user: SeedUser,
  roles: string[],
  by: SeedUser = 'alice',
) {
  const r = await api
    .as(by)
    .post(`/api/v1/projects/${projectId}/members`, { userId: SEED.users[user].id, roles });
  expect(r.statusCode).toBe(201);
}

export async function approve(
  api: TestApi,
  projectId: string,
  approvalId: string,
  by: SeedUser,
  verb: 'approve' | 'deny' | 'revoke' = 'approve',
) {
  const cur = await api.as(by).get(`/api/v1/projects/${projectId}/approvals/${approvalId}`);
  return api.as(by).post(
    `/api/v1/projects/${projectId}/approvals/${approvalId}/${verb}`,
    {},
    {
      'if-match': `"${cur.json().version ?? 0}"`,
    },
  );
}

/**
 * Loosening autonomy change through the governance four-eyes flow: owner requests (202), `approver` approves,
 * owner resubmits with approvalId (200).
 */
export async function setAutonomy(
  api: TestApi,
  projectId: string,
  body: { preset: string; externalActionScope?: { enabled: boolean; targets: string[] } },
  approver: SeedUser,
  owner: SeedUser = 'alice',
) {
  const c = api.as(owner);
  const rev = (await c.get(`/api/v1/projects/${projectId}/autonomy`)).json().revision as number;
  const first = await c.patch(`/api/v1/projects/${projectId}/autonomy`, body, {
    'if-match': `"${rev}"`,
  });
  if (first.statusCode === 200) return first;
  expect(first.statusCode, first.body).toBe(202);
  const approvalId = first.json().approval.id as string;
  expect((await approve(api, projectId, approvalId, approver)).statusCode).toBe(200);
  const done = await c.patch(
    `/api/v1/projects/${projectId}/autonomy`,
    { ...body, approvalId },
    { 'if-match': `"${rev}"` },
  );
  expect(done.statusCode, done.body).toBe(200);
  return done;
}

export const submit = (
  api: TestApi,
  as: SeedUser,
  projectId: string,
  body: Record<string, unknown>,
  key?: string,
) =>
  api
    .as(as)
    .post(`/api/v1/projects/${projectId}/actions`, body, key ? { 'idempotency-key': key } : {});
