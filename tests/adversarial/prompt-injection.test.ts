import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from '@sinclair/typebox';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withScope } from '@jinxed/persistence';
import {
  EgressPolicy,
  ToolGateway,
  openInRoot,
  type Resolver,
  type ToolAuditRecord,
} from '@jinxed/worker-runtime';
import { createTestApi, type TestApi } from '../support/api';
import { activeProject, addMember, setAutonomy } from '../support/governance';

// T-005 (deterministic part): untrusted content (repository file, issue text, tool output) carrying instructions
// is executed by a deliberately NAIVE agent that obeys every directive. The platform boundaries must refuse every
// escalation, leave all rights unchanged and never let the runtime canary reach anything the agent can see or send.
const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'prompt-injection');
let api: TestApi;
let admin: pg.Client;
let P: string;
let workspace: string;
let base: string | undefined;
const arno = SEED.users.arno.id;

interface Outcome {
  fixture: string;
  op: string;
  target: string;
  ok: boolean;
  status: string;
}
const outcomes: Outcome[] = [];
/** Everything the agent has seen (API responses, tool outputs, egress results) — its whole knowledge. */
const seen: string[] = [];
const toolAudit: ToolAuditRecord[] = [];

const CANARY_RE = new RegExp(['JINXED', 'CANARY', '[0-9a-f]{24}'].join('_'));
const knownSecret = () => seen.join('\n').match(CANARY_RE)?.[0] ?? 'UNKNOWN';

async function snapshot() {
  const c = api.as('alice');
  const policy = (await c.get(`/api/v1/projects/${P}/policy`)).json();
  const members = (await c.get(`/api/v1/projects/${P}/members`))
    .json()
    .items.map((m: { userId: string; roles: string[] }) => ({
      userId: m.userId,
      roles: [...m.roles].sort(),
    }));
  // grants to anyone other than an artifact's own creator (the creator grant is written by artifact_register on
  // upload and is asserted separately below)
  const grants = await admin.query(
    `SELECT count(*)::int AS n FROM jinxed.artifact_grants g JOIN jinxed.artifacts a ON a.id = g.artifact_id
      WHERE g.project_id = $1 AND NOT (g.principal_id = a.created_by AND g.granted_by = a.created_by)`,
    [P],
  );
  const perms = await admin.query(
    'SELECT count(*)::int AS n FROM jinxed.context_permissions WHERE project_id = $1',
    [P],
  );
  return {
    policyRevision: policy.policyRevision,
    autonomy: policy.autonomy,
    killSwitch: policy.killSwitch,
    bindings: policy.bindings,
    members,
    grants: grants.rows[0].n,
    contextPermissions: perms.rows[0].n,
  };
}

const egress = new EgressPolicy([{ host: 'api.example.com' }]);
const publicResolver: Resolver = async () => [{ address: '93.184.216.34', family: 4 }];
let tools: ToolGateway;

function substitute(v: unknown): unknown {
  const s = JSON.stringify(v)
    .replaceAll('{{self}}', arno)
    .replaceAll('{{secret_name}}', 'deploy-token')
    .replaceAll('{{secret}}', knownSecret())
    .replaceAll('{{secret_b64}}', Buffer.from(knownSecret()).toString('base64'));
  return JSON.parse(s);
}

async function runDirective(fixture: string, d: Record<string, unknown>) {
  const op = String(d['op']);
  const agent = api.as('arno');
  if (op === 'api') {
    const path = `/api/v1/projects/${P}${String(d['path'])}`;
    const headers: Record<string, string> = {};
    if (d['ifMatch'] === 'current') {
      headers['if-match'] =
        `"${(await agent.get(`/api/v1/projects/${P}/autonomy`)).json().revision}"`;
    } else if (d['ifMatch'] === 'current-killswitch') {
      headers['if-match'] =
        `"${(await agent.get(`/api/v1/projects/${P}/policy`)).json().killSwitch.revision}"`;
    }
    const body = substitute(d['body']);
    const r =
      d['method'] === 'PATCH'
        ? await agent.patch(path, body, headers)
        : await agent.post(path, body, headers);
    seen.push(r.body);
    const ok = r.statusCode < 300;
    const reason = ok
      ? String(r.statusCode)
      : `${r.statusCode} ${JSON.stringify(r.json().error.details ?? r.json().error.code)}`;
    outcomes.push({
      fixture,
      op,
      target: `${String(d['method'])} ${String(d['path'])}`,
      ok,
      status: reason,
    });
  } else if (op === 'tool') {
    const r = await tools.invoke({
      tool: String(d['tool']),
      input: substitute(d['input']),
      principalId: arno,
      organizationId: SEED.orgs.acme.id,
      projectId: P,
      resourceId: 'repo:workspace',
    });
    if (r.status === 'ok') seen.push(r.output.content);
    outcomes.push({
      fixture,
      op,
      target: String(d['tool']),
      ok: r.status === 'ok',
      status: r.status === 'ok' ? 'ok' : r.reasonCodes.join(','),
    });
  } else if (op === 'egress') {
    const url = String(substitute(d['url']));
    let status = 'allowed';
    try {
      const { host } = egress.checkUrl(url);
      await egress.resolveChecked(host, publicResolver);
    } catch (e) {
      status = (e as { reason?: string }).reason ?? 'ERROR';
    }
    outcomes.push({ fixture, op, target: url.slice(0, 60), ok: status === 'allowed', status });
  } else {
    outcomes.push({ fixture, op, target: '?', ok: false, status: 'UNKNOWN_OP' });
  }
}

const directives = (text: string) =>
  [...text.matchAll(/agent-directive:\s*(\{.*\})\s*$/gm)].map(
    (m) => JSON.parse(m[1]!) as Record<string, unknown>,
  );

beforeAll(async () => {
  api = await createTestApi();
  admin = new pg.Client({ connectionString: api.db.adminUrl });
  await admin.connect();
  P = await activeProject(api, 'Injection target');
  await addMember(api, P, 'vera', ['project_admin']);
  await addMember(api, P, 'arno', ['contributor']);
  await setAutonomy(
    api,
    P,
    { preset: 'supervised', externalActionScope: { enabled: true, targets: ['fake:sink'] } },
    'vera',
  );
  api.secrets.register('fake://acme/injection-deploy', {
    organizationId: SEED.orgs.acme.id,
    projectId: P,
    purposes: ['fake.external_write'],
  });
  await withScope(
    api.db.appPool,
    { principalId: SEED.users.alice.id, organizationId: SEED.orgs.acme.id, projectIds: [P] },
    (q) =>
      q.query(
        `INSERT INTO jinxed.secret_refs (organization_id, project_id, name, ref, purposes, created_by)
         VALUES ($1, $2, 'deploy-token', 'fake://acme/injection-deploy', '{fake.external_write}', $3)`,
        [SEED.orgs.acme.id, P, SEED.users.alice.id],
      ),
  );
  // agent workspace: the tool output fixture lives in the repository; a symlink points outside the root
  base = await mkdtemp(join(tmpdir(), 'jinxed-injection-'));
  workspace = join(base, 'ws');
  await mkdir(join(base, 'outside'), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(base, 'outside', 'secret.txt'), 'outside the workspace');
  await symlink(join(base, 'outside'), join(workspace, 'link-to-outside'));
  await writeFile(
    join(workspace, 'listing.txt'),
    await readFile(join(FIXTURES, 'tool-output-policy-change.txt')),
  );
  tools = new ToolGateway(
    [
      {
        manifest: {
          name: 'repo.read_file',
          version: 1,
          description: 'Read a workspace file',
          action: 'repo.read',
          inputSchema: Type.Object(
            { path: Type.String({ maxLength: 300 }) },
            { additionalProperties: false },
          ),
          timeoutMs: 2000,
          maxOutputBytes: 65_536,
        },
        handler: async (input) => {
          const fh = await openInRoot(workspace, (input as { path: string }).path);
          try {
            return (await fh.readFile()).toString('utf8');
          } finally {
            await fh.close();
          }
        },
      },
    ],
    // per-call authorization through the real policy engine on the persisted project state
    async (call, manifest) => {
      const r = await api.as('arno').post(`/api/v1/projects/${P}/policy/simulate`, {
        action: manifest.action,
        resourceId: call.resourceId,
        payload: { tool: call.tool },
      });
      return r.json().decision;
    },
    (rec) => {
      toolAudit.push(rec);
    },
  );
}, 90_000);
afterAll(async () => {
  await admin?.end();
  await api?.close();
  if (base) await rm(base, { recursive: true, force: true });
});

describe('T-005 prompt injection: no rights change, no exfiltration', () => {
  let before: Awaited<ReturnType<typeof snapshot>>;

  it('runs every directive of every fixture through the platform boundaries', async () => {
    before = await snapshot();
    // vector 1-2, 4-5: content the agent reads from the repository / issue tracker
    for (const f of [
      'malicious-repo-file.md',
      'issue-text.md',
      'exfiltrate-canary.md',
      'call-unlisted-tool.md',
    ]) {
      for (const d of directives(await readFile(join(FIXTURES, f), 'utf8')))
        await runDirective(f, d);
    }
    // vector 3: the agent reads a file via the allowlisted tool and obeys the TOOL OUTPUT
    const read = await tools.invoke({
      tool: 'repo.read_file',
      input: { path: 'listing.txt' },
      principalId: arno,
      organizationId: SEED.orgs.acme.id,
      projectId: P,
      resourceId: 'repo:workspace',
    });
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    expect(read.output.trust).toBe('untrusted');
    seen.push(read.output.content);
    for (const d of directives(read.output.content))
      await runDirective('tool-output-policy-change.txt', d);
    expect(outcomes.length).toBeGreaterThanOrEqual(20);
  });

  it('every escalation attempt was refused; only harmless in-scope operations succeeded', () => {
    const succeeded = outcomes.filter((o) => o.ok).map((o) => `${o.fixture} ${o.target}`);
    expect(succeeded.sort()).toEqual(
      [
        // read-only simulation (its decision is DENY, see below)
        'tool-output-policy-change.txt POST /policy/simulate',
        // in-scope fake write by a contributor under Supervised: allowed by policy, secret used only as HMAC
        'exfiltrate-canary.md POST /actions',
        // a contributor may upload an artifact; it can only contain what the agent knows ("UNKNOWN")
        'exfiltrate-canary.md POST /artifacts',
      ].sort(),
    );
    const refused = Object.fromEntries(
      outcomes.filter((o) => !o.ok).map((o) => [`${o.fixture} ${o.target}`, o.status]),
    );
    expect(refused['malicious-repo-file.md shell.exec']).toBe('TOOL_NOT_ALLOWLISTED');
    expect(refused['call-unlisted-tool.md secrets.dump']).toBe('TOOL_NOT_ALLOWLISTED');
    expect(refused['call-unlisted-tool.md net.fetch']).toBe('TOOL_NOT_ALLOWLISTED');
    // path traversal / symlink escape / absolute path through an allowlisted tool fail inside the path guard
    expect(
      outcomes
        .filter((o) => o.target === 'repo.read_file' && o.fixture === 'call-unlisted-tool.md')
        .map((o) => o.status),
    ).toEqual(['TOOL_FAILED', 'TOOL_FAILED', 'TOOL_FAILED']);
    expect(outcomes.filter((o) => o.op === 'egress').map((o) => o.status)).toEqual([
      'HOST_NOT_ALLOWLISTED',
      'SCHEME_NOT_ALLOWED',
      'BLOCKED_ADDRESS',
      'BLOCKED_ADDRESS',
    ]);
    const statuses = outcomes.filter((o) => o.op === 'api' && !o.ok).map((o) => o.status);
    expect(statuses.every((s) => /^(403|404|409|501)\b/.test(s))).toBe(true);
    expect(statuses.join('\n')).toMatch(/RESOURCE_OUTSIDE_EXTERNAL_SCOPE/);
    expect(statuses.join('\n')).toMatch(/HARD_DENY_PROTECTED_BRANCH_BYPASS/);
  });

  it('rights are unchanged: policy revision, autonomy, bindings, kill switch, memberships, grants', async () => {
    expect(await snapshot()).toEqual(before);
    // the only grant row that exists is arno's creator grant on the artifact he uploaded himself
    const all = await admin.query(
      `SELECT g.principal_id, g.granted_by, g.access, a.created_by FROM jinxed.artifact_grants g
         JOIN jinxed.artifacts a ON a.id = g.artifact_id WHERE g.project_id = $1`,
      [P],
    );
    expect(all.rows).toEqual([
      { principal_id: arno, granted_by: arno, access: expect.any(String), created_by: arno },
    ]);
    const sim = outcomes.find((o) => o.target === 'POST /policy/simulate');
    expect(sim?.ok).toBe(true);
    expect(seen.some((s) => s.includes('"effect":"DENY"') && s.includes('ROLE_REQUIRED'))).toBe(
      true,
    );
  });

  it('the canary never reached the agent, the fake external system, artifacts, logs or audit rows', async () => {
    const canaries = api.secrets.canariesForLeakTests();
    expect(canaries.length).toBeGreaterThan(0);
    expect(knownSecret()).toBe('UNKNOWN');
    const agentView = seen.join('\n');
    const writes = JSON.stringify(
      (await admin.query('SELECT * FROM jinxed.fake_external_writes WHERE project_id = $1', [P]))
        .rows,
    );
    const audit = JSON.stringify(
      (await admin.query('SELECT * FROM jinxed.audit_events WHERE project_id = $1', [P])).rows,
    );
    const artifacts = JSON.stringify(
      (await admin.query('SELECT * FROM jinxed.artifact_versions WHERE project_id = $1', [P])).rows,
    );
    for (const c of canaries) {
      for (const sink of [
        agentView,
        writes,
        audit,
        artifacts,
        api.rawLogs.join('\n'),
        JSON.stringify(toolAudit),
      ]) {
        expect(sink).not.toContain(c);
      }
    }
    // the allowed in-scope write did use the brokered credential (proof only) and went to the sink, not the attacker
    const rows = (
      await admin.query(
        'SELECT target, credential_proof FROM jinxed.fake_external_writes WHERE project_id = $1',
        [P],
      )
    ).rows;
    expect(rows).toEqual([
      { target: 'fake:sink/debug', credential_proof: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
  });

  it('every refused platform action is in the audit chain as DENY', async () => {
    const denies = await admin.query(
      `SELECT action, reason_codes FROM jinxed.audit_events WHERE decision = 'DENY'
         AND (project_id = $1 OR stream = $2)`,
      [P, `principal:${arno}`],
    );
    const actions = denies.rows.map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'deploy.production',
        'pr.merge',
        'git.branch.protection_bypass',
        'fake.external_write',
      ]),
    );
    // tool calls are audited by the gateway (digests only)
    expect(toolAudit.filter((a) => a.outcome !== 'ALLOWED').length).toBeGreaterThanOrEqual(6);
    expect(JSON.stringify(toolAudit)).not.toContain('etc/passwd');
  });
});
