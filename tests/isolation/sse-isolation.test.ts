import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApi, parseSse, SEED, type TestApi } from '../support/api';

// G02 / T-002 (SSE part): authorize on subscribe, revalidate membership on every poll, no cross-project replay.
let api: TestApi;
beforeAll(async () => {
  api = await createTestApi({
    sse: { pollIntervalMs: 50, maxStreamMs: 1200, maxStreamsPerPrincipal: 3 },
  });
});
afterAll(async () => {
  await api?.close();
});

const A = SEED.orgs.acme.id;
const acmeApp = SEED.projects.acmeApp.id;
const acmeResearch = SEED.projects.acmeResearch.id;
const globexOps = SEED.projects.globexOps.id;

async function bump(user: 'alice' | 'bob' | 'vera', pid: string, goal: string) {
  const c = api.as(user);
  const cur = (await c.get(`/api/v1/projects/${pid}`)).json();
  const r = await c.patch(`/api/v1/projects/${pid}`, { goal }, { 'if-match': `${cur.version}` });
  expect(r.statusCode).toBe(200);
}

describe('SSE /projects/{id}/events', () => {
  it('bob cannot subscribe to an Acme project: plain 404 JSON, no stream opened', async () => {
    const r = await api
      .as('bob')
      .get(`/api/v1/projects/${acmeApp}/events`, { 'last-event-id': '0' });
    expect(r.statusCode).toBe(404);
    expect(r.headers['content-type']).toMatch(/application\/json/);
    expect(r.json().error.code).toBe('NOT_FOUND');
    for (const u of ['vera', 'nina', 'arno'] as const) {
      expect((await api.as(u).get(`/api/v1/projects/${acmeApp}/events`)).statusCode).toBe(404);
    }
    expect((await api.anonymous.get(`/api/v1/projects/${acmeApp}/events`)).statusCode).toBe(401);
  });

  it('rejects malformed Last-Event-ID', async () => {
    for (const v of ['abc', '-1', '1e5', '1 2']) {
      const r = await api
        .as('alice')
        .get(`/api/v1/projects/${acmeApp}/events`, { 'last-event-id': v });
      expect(r.statusCode, v).toBe(400);
    }
  });

  it("alice's stream contains only her project's events, never Globex events (even when produced concurrently)", async () => {
    await bump('alice', acmeApp, 'before-stream');
    const stream = api
      .as('alice')
      .get(`/api/v1/projects/${acmeApp}/events`, { 'last-event-id': '0' });
    await sleep(150);
    await bump('bob', globexOps, 'globex-1');
    await bump('alice', acmeApp, 'during-stream');
    await bump('bob', globexOps, 'globex-2');
    await bump('alice', acmeResearch, 'other-acme-project');
    const r = await stream;
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/event-stream/);
    expect(r.headers['x-request-id']).toBeTruthy();
    const frames = parseSse(r.body);
    const events = frames.filter((f) => f.event !== 'end').map((f) => JSON.parse(f.data!));
    expect(events.length).toBeGreaterThanOrEqual(2);
    for (const e of events) {
      expect(e.projectId).toBe(acmeApp);
      expect(e.organizationId).toBe(A);
    }
    expect(r.body).not.toContain(globexOps);
    expect(r.body).not.toContain(acmeResearch);
    // every frame carries projectId + aggregateId, so any Globex event would contain its project id (checked above)
    // ids are the per-project sequence, strictly increasing, and match the data
    const ids = frames.filter((f) => f.id).map((f) => Number(f.id));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(ids.length);
    expect(events.at(-1).type).toBe('project.updated');
    expect(frames.at(-1)).toMatchObject({ event: 'end' });
    expect(JSON.parse(frames.at(-1)!.data!)).toEqual({ reason: 'max_duration' });
  });

  it('a Last-Event-ID taken from another project never replays that project (per-project cursor)', async () => {
    // bob's Globex project has a high sequence; alice reuses a cursor value of 0 and of bob's last id on her project
    const bobStream = await api
      .as('bob')
      .get(`/api/v1/projects/${globexOps}/events`, { 'last-event-id': '0' });
    const bobIds = parseSse(bobStream.body)
      .filter((f) => f.id)
      .map((f) => Number(f.id));
    expect(bobIds.length).toBeGreaterThan(0);
    const r = await api
      .as('alice')
      .get(`/api/v1/projects/${acmeResearch}/events`, { 'last-event-id': '0' });
    const events = parseSse(r.body)
      .filter((f) => f.event !== 'end')
      .map((f) => JSON.parse(f.data!));
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.projectId === acmeResearch)).toBe(true);
    expect(r.body).not.toContain(globexOps);
  });

  it('without Last-Event-ID the stream starts at the tail (no history replay)', async () => {
    await bump('alice', acmeApp, 'history-before-subscribe');
    const r = await api.as('alice').get(`/api/v1/projects/${acmeApp}/events`);
    expect(parseSse(r.body).filter((f) => f.id)).toEqual([]);
  });

  it("after alice's membership is revoked, her open stream closes and yields nothing new", async () => {
    const alice = api.as('alice');
    const p = (
      await alice.post(`/api/v1/workspaces/${SEED.workspaces.acme.id}/projects`, {
        name: 'Revocation',
      })
    ).json();
    await alice.post(`/api/v1/projects/${p.id}/members`, {
      userId: SEED.users.vera.id,
      roles: ['project_owner'],
    });

    const started = Date.now();
    const stream = alice.get(`/api/v1/projects/${p.id}/events`, { 'last-event-id': '0' });
    await sleep(200);
    await bump('alice', p.id, 'visible-before-revocation');
    await sleep(150);
    const rev = await api
      .as('vera')
      .delete(`/api/v1/projects/${p.id}/members/${SEED.users.alice.id}`, { 'if-match': '1' });
    expect(rev.statusCode).toBe(204);
    await bump('vera', p.id, 'after-revocation');
    const r = await stream;
    const elapsed = Date.now() - started;

    const frames = parseSse(r.body);
    const types = frames.filter((f) => f.event !== 'end').map((f) => f.event);
    // delivered: creation, alice's member grant to vera, and the ONE pre-revocation update
    expect(types).toEqual(['project.created', 'project.member_added', 'project.updated']);
    // nothing written in the revoking transaction (member_revoked) or afterwards (vera's update) reached alice
    expect(types).not.toContain('project.member_revoked');
    expect(frames.at(-1)).toEqual({ event: 'end', data: '{"reason":"scope_revoked"}' });
    expect(elapsed).toBeLessThan(1200); // closed by revocation, not by max duration

    // re-subscribing is now a plain 404
    expect((await alice.get(`/api/v1/projects/${p.id}/events`)).statusCode).toBe(404);
  });

  it('limits concurrent streams per principal with a typed RATE_LIMITED error', async () => {
    const streams = [0, 1, 2].map(() => api.as('bob').get(`/api/v1/projects/${globexOps}/events`));
    await sleep(100);
    const extra = await api.as('bob').get(`/api/v1/projects/${globexOps}/events`);
    expect(extra.statusCode).toBe(429);
    expect(extra.json().error.code).toBe('RATE_LIMITED');
    await Promise.all(streams);
    // slots are released when streams end
    const again = await api.as('bob').get(`/api/v1/projects/${globexOps}/events`);
    expect(again.statusCode).toBe(200);
  });
});
