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
    const seqs = async (user: 'alice' | 'bob', pid: string, cursor: string) => {
      const r = await api
        .as(user)
        .get(`/api/v1/projects/${pid}/events`, { 'last-event-id': cursor });
      expect(r.statusCode).toBe(200);
      const frames = parseSse(r.body).filter((f) => f.id);
      return {
        body: r.body,
        ids: frames.map((f) => Number(f.id)),
        data: frames.map((f) => JSON.parse(f.data!)),
      };
    };
    // bob's highest Globex event id
    const bob = await seqs('bob', globexOps, '0');
    expect(bob.ids.length).toBeGreaterThan(0);
    const bobMax = Math.max(...bob.ids);
    // make alice's project hold more events than bobMax, so the foreign cursor lands inside her sequence
    const before = await seqs('alice', acmeResearch, '0');
    const acmeCount = before.ids.length;
    for (let i = acmeCount; i < bobMax + 3; i++) await bump('alice', acmeResearch, `acme-${i}`);
    const full = await seqs('alice', acmeResearch, '0');
    const acmeMax = Math.max(...full.ids);
    expect(acmeMax).toBeGreaterThan(bobMax);
    expect(full.ids).toEqual(Array.from({ length: acmeMax }, (_, k) => k + 1)); // gap-free per-project sequence

    // alice uses bob's max id as her cursor on HER project
    const resumed = await seqs('alice', acmeResearch, String(bobMax));
    // exactly her events after that position: no Globex data, no skipped Acme events
    expect(resumed.ids).toEqual(full.ids.filter((id) => id > bobMax));
    expect(resumed.data.every((e) => e.projectId === acmeResearch && e.organizationId === A)).toBe(
      true,
    );
    expect(resumed.body).not.toContain(globexOps);
    expect(resumed.body).not.toContain(SEED.orgs.globex.id);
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
