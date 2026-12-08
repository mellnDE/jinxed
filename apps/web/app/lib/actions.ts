'use server';
import { randomUUID } from 'node:crypto';
import { redirect } from 'next/navigation';
import { call, type ApiFailure } from './api';
import { isUuid } from './format';
import {
  AUTH_MODES,
  CAPABILITY_STATUSES,
  EXECUTION_MODES,
  HARNESS_NAMES,
  VERIFICATION_PROFILES,
  WORKER_ROLES,
  type AuthMode,
  type CapabilityStatus,
  type ExecutionMode,
  type HarnessName,
  type VerificationProfileName,
} from './harnesses';

/**
 * Server actions for every mutation of the command centers. The UI is NOT a security boundary (spec §16.4): each
 * action only forwards the request to the API, which authenticates, authorizes, re-checks policy/approvals and
 * audits. Inputs are validated here only to fail early; ids from forms are never trusted for scope.
 * Results come back as fixed codes in the redirect URL (never free text, never secrets).
 */

const SECTION_RE =
  /^(overview|orchestration|agents|tasks|sessions|verification|repositories|issues|security|autonomy|settings)(\/[0-9a-f-]{36})?$/;
const str = (f: FormData, k: string, max = 200) => String(f.get(k) ?? '').slice(0, max);
const int = (f: FormData, k: string) => {
  const v = Number.parseInt(String(f.get(k) ?? ''), 10);
  return Number.isFinite(v) ? v : NaN;
};
/**
 * The Idempotency-Key comes from the rendered form (a hidden input generated once per server render), so a retried
 * or double-submitted form replays instead of acting twice (review minor 7). The random fallback only covers a
 * form without one; every mutation form of the app renders a key.
 */
const key = (f: FormData) => {
  const k = str(f, 'idempotencyKey');
  return /^[A-Za-z0-9._:-]{8,200}$/.test(k) ? k : `web-${randomUUID()}`;
};

function target(f: FormData, projectId: string): string {
  const section = str(f, 'section', 80);
  return `/projects/${projectId}/${SECTION_RE.test(section) ? section : 'overview'}`;
}
function done(path: string, ok: string): never {
  redirect(`${path}?ok=${encodeURIComponent(ok)}`);
}
function fail(path: string, r: Pick<ApiFailure, 'code' | 'reasons'>): never {
  const q = new URLSearchParams({ error: r.code });
  if (r.reasons.length) q.set('reasons', r.reasons.join(','));
  redirect(`${path}?${q.toString()}`);
}
const invalid = { code: 'VALIDATION_ERROR', reasons: [] as string[] };

function projectOf(f: FormData): string {
  const id = str(f, 'projectId', 40);
  if (!isUuid(id)) redirect('/global');
  return id;
}

// ------------------------------------------------------------------------------------------------ lifecycle
const LIFECYCLE = ['activate', 'pause', 'resume', 'archive'] as const;
export async function projectLifecycle(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const back = target(f, projectId);
  const command = str(f, 'command') as (typeof LIFECYCLE)[number];
  const version = int(f, 'version');
  if (!LIFECYCLE.includes(command) || !Number.isInteger(version)) fail(back, invalid);
  const path = `/api/v1/projects/{projectId}/${command}` as const;
  const r = await call((c) =>
    c.post(path, {
      path: { projectId },
      headers: { 'idempotency-key': key(f), 'if-match': `"${version}"` },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, `project.${command === 'activate' ? 'activated' : `${command}d`}`);
}

export async function killSwitch(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const back = target(f, projectId);
  const engaged = str(f, 'engaged') === 'true';
  // Explicit confirmation and a human reason are required (review minor 6): no default reason, no one-click stop.
  const reason = str(f, 'reason', 500).trim();
  if (str(f, 'confirm') !== 'yes' || reason.length < 3) fail(back, invalid);
  const revision = int(f, 'revision');
  const r = await call((c) =>
    c.post('/api/v1/projects/{projectId}/kill-switch', {
      path: { projectId },
      headers: {
        'idempotency-key': key(f),
        'if-match': `"${Number.isInteger(revision) ? revision : 0}"`,
      },
      body: { engaged, reason },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, engaged ? 'killswitch.engaged' : 'killswitch.released');
}

// ------------------------------------------------------------------------------------------------ tasks
const RISK = ['low', 'medium', 'high', 'critical'] as const;
const CLASSIFICATION = ['public', 'internal', 'confidential', 'restricted'] as const;
type Risk = (typeof RISK)[number];
type Classification = (typeof CLASSIFICATION)[number];

export async function createTask(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const back = target(f, projectId);
  const title = str(f, 'title', 300).trim();
  const goal = str(f, 'goal', 20000).trim();
  const details = str(f, 'details', 100000).trim();
  const criteria = str(f, 'criteria', 100000)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 50);
  const kind = str(f, 'kind') === 'software' ? 'software' : 'general';
  const riskClass = str(f, 'riskClass') as Risk;
  const classification = str(f, 'classification') as Classification;
  const tokens = int(f, 'budgetTokens');
  const verificationProfile = str(f, 'verificationProfile', 40) as VerificationProfileName;
  if (
    !title ||
    !goal ||
    criteria.length === 0 ||
    !RISK.includes(riskClass) ||
    !CLASSIFICATION.includes(classification) ||
    !Number.isInteger(tokens) ||
    tokens < 1
  )
    fail(back, invalid);
  if (verificationProfile && !VERIFICATION_PROFILES.includes(verificationProfile))
    fail(back, invalid);
  const r = await call((c) =>
    c.post('/api/v1/projects/{projectId}/tasks', {
      path: { projectId },
      headers: { 'idempotency-key': key(f) },
      body: {
        title,
        kind,
        input: { goal, ...(details ? { details } : {}) },
        acceptanceCriteria: criteria,
        riskClass,
        classification,
        budget: { tokens, costMicros: 0 },
        ...(verificationProfile ? { verificationProfile } : {}),
      },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, 'task.created');
}

export async function cancelTask(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const taskId = str(f, 'taskId', 40);
  const back = target(f, projectId);
  const version = int(f, 'version');
  if (!isUuid(taskId) || !Number.isInteger(version)) fail(back, invalid);
  const r = await call((c) =>
    c.post('/api/v1/projects/{projectId}/tasks/{taskId}/cancel', {
      path: { projectId, taskId },
      headers: { 'idempotency-key': key(f), 'if-match': `"${version}"` },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, 'task.cancelled');
}

export interface PolicyPreviewRow {
  action: string;
  effect: string | null;
  reasonCodes: string[];
  obligations: string[];
  error: string | null;
}

/** Effective-policy preview for a task draft: dry-run (no side effects) of the actions such a task may request. */
export async function previewTaskPolicy(
  projectId: string,
  kind: string,
  riskClass: string,
  classification: string,
): Promise<PolicyPreviewRow[]> {
  if (!isUuid(projectId) || !RISK.includes(riskClass as Risk)) return [];
  if (!CLASSIFICATION.includes(classification as Classification)) return [];
  const actions =
    kind === 'software'
      ? ['workspace.patch.write', 'git.branch.push', 'pr.create', 'pr.merge']
      : ['report.write', 'workspace.patch.write', 'fake.external_write'];
  const out: PolicyPreviewRow[] = [];
  for (const action of actions) {
    const r = await call((c) =>
      c.post('/api/v1/projects/{projectId}/policy/simulate', {
        path: { projectId },
        headers: { 'idempotency-key': `web-${randomUUID()}` },
        body: {
          action,
          resourceId: 'task-draft:preview',
          payload: {},
          riskClass: riskClass as Risk,
          classification: classification as Classification,
        },
      }),
    );
    out.push(
      r.ok
        ? {
            action,
            effect: r.data.decision.effect,
            reasonCodes: r.data.decision.reasonCodes,
            obligations: r.data.decision.obligations,
            error: null,
          }
        : { action, effect: null, reasonCodes: r.reasons, obligations: [], error: r.code },
    );
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ orchestration
export async function saveProfile(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const back = target(f, projectId);
  const revision = int(f, 'revision');
  const kinds = ['development', 'research', 'security', 'release', 'general'] as const;
  const kind = str(f, 'kind') as (typeof kinds)[number];
  const binding = (v: string) => {
    const [harness, modelFamily] = v.split('|');
    return harness && modelFamily ? { harness, modelFamily } : null;
  };
  const primary = binding(str(f, 'primary'));
  const co = binding(str(f, 'co'));
  if (!kinds.includes(kind) || !Number.isInteger(revision)) fail(back, invalid);
  const r = await call((c) =>
    c.patch('/api/v1/projects/{projectId}/orchestration', {
      path: { projectId },
      headers: { 'if-match': `"${revision}"`, 'idempotency-key': key(f) },
      body: {
        kind,
        primary,
        coOrchestrator: co,
        verificationProfile: null,
        allocation: { requireIndependentCoFamily: true },
      },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, 'profile.saved');
}

export async function registerAgent(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const back = target(f, projectId);
  const orgId = str(f, 'orgId', 40);
  const ref = str(f, 'ref', 100).trim();
  const harness = str(f, 'harness', 64) as HarnessName;
  const modelFamily = str(f, 'modelFamily', 100).trim();
  const trust = str(f, 'trustLevel') as 'low' | 'standard' | 'high';
  const authMode = str(f, 'authMode', 40) as AuthMode;
  const executionMode = str(f, 'executionMode', 40) as ExecutionMode;
  const capabilityStatus = str(f, 'capabilityStatus', 40) as CapabilityStatus;
  const providerConnectionId = str(f, 'providerConnectionId', 40).trim();
  const defaultModel = str(f, 'defaultModel', 120).trim();
  const operatorTermsAck = str(f, 'operatorTermsAck') === 'true';

  if (!isUuid(orgId) || !HARNESS_NAMES.includes(harness) || !ref || !modelFamily)
    fail(back, invalid);
  if (!['low', 'standard', 'high'].includes(trust)) fail(back, invalid);
  if (authMode && !AUTH_MODES.includes(authMode)) fail(back, invalid);
  if (executionMode && !EXECUTION_MODES.includes(executionMode)) fail(back, invalid);
  if (capabilityStatus && !CAPABILITY_STATUSES.includes(capabilityStatus)) fail(back, invalid);
  if (providerConnectionId && !isUuid(providerConnectionId)) fail(back, invalid);

  const r = await call((c) =>
    c.post('/api/v1/orgs/{orgId}/agent-definitions', {
      path: { orgId },
      headers: { 'idempotency-key': key(f) },
      body: {
        ref,
        harness,
        modelFamily,
        trustLevel: trust,
        capabilities: [],
        regions: ['eu'],
        ...(authMode ? { authMode } : {}),
        ...(executionMode ? { executionMode } : {}),
        ...(capabilityStatus ? { capabilityStatus } : {}),
        ...(providerConnectionId ? { providerConnectionId } : {}),
        ...(defaultModel ? { defaultModel } : {}),
        ...(operatorTermsAck ? { operatorTermsAck: true } : {}),
      },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, 'agent.registered');
}

const ROLES = [
  'primary_orchestrator',
  'co_orchestrator',
  'executor',
  'blind_reviewer',
  'adversarial_reviewer',
  'researcher',
  'qa',
  'security_analyst',
  'release_agent',
] as const;
export async function createAssignment(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const back = target(f, projectId);
  const role = str(f, 'role') as (typeof ROLES)[number];
  const mode = str(f, 'mode') as 'SHARED_TEMPLATE' | 'DEDICATED' | 'DYNAMIC';
  const ref = str(f, 'agentDefinitionRef', 100);
  if (!ROLES.includes(role) || !['SHARED_TEMPLATE', 'DEDICATED', 'DYNAMIC'].includes(mode))
    fail(back, invalid);
  const r = await call((c) =>
    c.post('/api/v1/projects/{projectId}/agent-assignments', {
      path: { projectId },
      headers: { 'idempotency-key': key(f) },
      body: { role, mode, ...(mode !== 'DYNAMIC' && ref ? { agentDefinitionRef: ref } : {}) },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, 'assignment.created');
}

// ------------------------------------------------------------------------------------------------ settings
export async function saveBudget(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const back = target(f, projectId);
  const version = int(f, 'version');
  const tokens = int(f, 'tokens');
  const costMicros = int(f, 'costMicros');
  if (!Number.isInteger(version) || !(tokens >= 0) || !(costMicros >= 0)) fail(back, invalid);
  const r = await call((c) =>
    c.put('/api/v1/projects/{projectId}/budget', {
      path: { projectId },
      headers: { 'if-match': `"${version}"`, 'idempotency-key': key(f) },
      body: { limit: { tokens, costMicros } },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, 'budget.saved');
}

const PROJECT_ROLES = [
  'project_owner',
  'project_admin',
  'operator',
  'contributor',
  'reviewer',
  'viewer',
  'auditor',
] as const;
export async function addMember(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const back = target(f, projectId);
  const userId = str(f, 'userId', 40);
  const role = str(f, 'role') as (typeof PROJECT_ROLES)[number];
  if (!isUuid(userId) || !PROJECT_ROLES.includes(role)) fail(back, invalid);
  const r = await call((c) =>
    c.post('/api/v1/projects/{projectId}/members', {
      path: { projectId },
      headers: { 'idempotency-key': key(f) },
      body: { userId, roles: [role] },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, 'member.added');
}

export type TokenState =
  | { status: 'idle' }
  | { status: 'issued'; token: string; tokenId: string; expiresAt: string }
  | { status: 'error'; code: string };

/** Issues a one-time enrollment token. The secret is returned ONCE to this form state, never put in a URL. */
export async function issueWorkerToken(_prev: TokenState, f: FormData): Promise<TokenState> {
  const projectId = str(f, 'projectId', 40);
  const tier = str(f, 'sandboxTier') as 'process' | 'container';
  const harness = (str(f, 'harness', 64) || 'fake') as HarnessName;
  const modelFamily = str(f, 'modelFamily', 64).trim();
  const authMode = str(f, 'authMode', 40) as AuthMode;
  const executionMode = str(f, 'executionMode', 40) as ExecutionMode;
  const capabilityStatus = str(f, 'capabilityStatus', 40) as CapabilityStatus;
  const providerConnectionId = str(f, 'providerConnectionId', 40).trim();
  const co = str(f, 'servesRole') === 'co_orchestrator';
  const operatorTermsAck = str(f, 'operatorTermsAck') === 'true';
  const rawRoles = f.getAll('supportedRoles').map((x) => String(x));
  const supportedRoles = rawRoles.filter((r): r is (typeof WORKER_ROLES)[number] =>
    (WORKER_ROLES as readonly string[]).includes(r),
  );

  if (
    !isUuid(projectId) ||
    !['process', 'container'].includes(tier) ||
    !HARNESS_NAMES.includes(harness)
  )
    return { status: 'error', code: 'VALIDATION_ERROR' };
  if (authMode && !AUTH_MODES.includes(authMode))
    return { status: 'error', code: 'VALIDATION_ERROR' };
  if (executionMode && !EXECUTION_MODES.includes(executionMode))
    return { status: 'error', code: 'VALIDATION_ERROR' };
  if (capabilityStatus && !CAPABILITY_STATUSES.includes(capabilityStatus))
    return { status: 'error', code: 'VALIDATION_ERROR' };
  if (providerConnectionId && !isUuid(providerConnectionId))
    return { status: 'error', code: 'VALIDATION_ERROR' };
  if (modelFamily && !/^[a-z0-9][a-z0-9:._-]{0,62}$/.test(modelFamily))
    return { status: 'error', code: 'VALIDATION_ERROR' };

  const r = await call((c) =>
    c.post('/api/v1/projects/{projectId}/worker-enrollment-tokens', {
      path: { projectId },
      headers: { 'idempotency-key': key(f) },
      body: {
        sandboxTier: tier,
        harness,
        ttlSeconds: 3600,
        ...(modelFamily ? { modelFamily } : {}),
        ...(authMode ? { authMode } : {}),
        ...(executionMode ? { executionMode } : {}),
        ...(capabilityStatus ? { capabilityStatus } : {}),
        ...(providerConnectionId ? { providerConnectionId } : {}),
        ...(co ? { servesRole: 'co_orchestrator' as const } : {}),
        ...(supportedRoles.length > 0 ? { supportedRoles } : {}),
        ...(operatorTermsAck ? { operatorTermsAck: true } : {}),
      },
    }),
  );
  if (!r.ok) return { status: 'error', code: r.code };
  if (!r.data.token) return { status: 'error', code: 'CONFLICT' };
  return { status: 'issued', token: r.data.token, tokenId: r.data.id, expiresAt: r.data.expiresAt };
}

// ------------------------------------------------------------------------------------------------ autonomy
const PRESETS = ['observe', 'assist', 'supervised'] as const;
export async function changeAutonomy(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const back = target(f, projectId);
  const revision = int(f, 'revision');
  const preset = str(f, 'preset') as (typeof PRESETS)[number];
  const enabled = str(f, 'externalEnabled') === 'true';
  const targets = str(f, 'targets', 2000)
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 50);
  const approvalId = str(f, 'approvalId', 40);
  if (!PRESETS.includes(preset) || !Number.isInteger(revision)) fail(back, invalid);
  if (approvalId && !isUuid(approvalId)) fail(back, invalid);
  const r = await call((c) =>
    c.patch('/api/v1/projects/{projectId}/autonomy', {
      path: { projectId },
      headers: { 'if-match': `"${revision}"`, 'idempotency-key': key(f) },
      body: {
        preset,
        externalActionScope: { enabled, targets: enabled ? targets : [] },
        ...(approvalId ? { approvalId } : {}),
      },
    }),
  );
  if (!r.ok) fail(back, r);
  // 202: an approval was requested; 200: applied
  const pending = typeof r.data === 'object' && r.data !== null && 'approval' in r.data;
  done(back, pending ? 'approval.requested' : 'autonomy.applied');
}

export async function decideApproval(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const back = target(f, projectId);
  const approvalId = str(f, 'approvalId', 40);
  const verb = str(f, 'verb') as 'approve' | 'deny';
  const version = int(f, 'version');
  if (!isUuid(approvalId) || !['approve', 'deny'].includes(verb) || !Number.isInteger(version))
    fail(back, invalid);
  const path = `/api/v1/projects/{projectId}/approvals/{approvalId}/${verb}` as const;
  const r = await call((c) =>
    c.post(path, {
      path: { projectId, approvalId },
      headers: { 'if-match': `"${version}"`, 'idempotency-key': key(f) },
      body: {},
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, verb === 'approve' ? 'approval.approved' : 'approval.denied');
}

export type SimulationState =
  | { status: 'idle' }
  | {
      status: 'done';
      action: string;
      effect: string;
      effectiveRisk: string | null;
      reasonCodes: string[];
      obligations: string[];
      trace: { stage: string; outcome: string; reasonCodes: string[] }[];
      policyRevision: string;
    }
  | { status: 'error'; code: string; reasons: string[] };

/** Policy simulator (dry-run with reason codes; no side effects). */
export async function simulatePolicy(
  _prev: SimulationState,
  f: FormData,
): Promise<SimulationState> {
  const projectId = str(f, 'projectId', 40);
  const action = str(f, 'action', 100);
  const resourceId = str(f, 'resourceId', 300).trim() || 'simulation:ui';
  const riskClass = str(f, 'riskClass') as Risk;
  const classification = str(f, 'classification') as Classification;
  if (!isUuid(projectId) || !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(action))
    return { status: 'error', code: 'VALIDATION_ERROR', reasons: [] };
  const r = await call((c) =>
    c.post('/api/v1/projects/{projectId}/policy/simulate', {
      path: { projectId },
      headers: { 'idempotency-key': `web-${randomUUID()}` },
      body: {
        action,
        resourceId,
        payload: {},
        ...(RISK.includes(riskClass) ? { riskClass } : {}),
        ...(CLASSIFICATION.includes(classification) ? { classification } : {}),
      },
    }),
  );
  if (!r.ok) return { status: 'error', code: r.code, reasons: r.reasons };
  return {
    status: 'done',
    action,
    effect: r.data.decision.effect,
    effectiveRisk: r.data.effectiveRisk,
    reasonCodes: r.data.decision.reasonCodes,
    obligations: r.data.decision.obligations,
    trace: r.data.trace.map((t) => ({
      stage: t.stage,
      outcome: t.outcome,
      reasonCodes: t.reasonCodes,
    })),
    policyRevision: r.data.decision.policyRevision,
  };
}

// ------------------------------------------------------------------------------------------------ providers & grants
export type ProbeState =
  | { status: 'idle' }
  | {
      status: 'done';
      reachable: boolean;
      source: 'live' | 'catalog';
      models: string[];
      detail?: string;
    }
  | { status: 'error'; code: string };

export async function createProvider(f: FormData): Promise<void> {
  const orgId = str(f, 'orgId', 40);
  const back = '/global/providers';
  const name = str(f, 'name', 80).trim();
  const harness = str(f, 'harness', 64) as HarnessName;
  const authMode = str(f, 'authMode', 40) as AuthMode;
  const executionMode = str(f, 'executionMode', 40) as ExecutionMode;
  const capabilityStatus = str(f, 'capabilityStatus', 40) as CapabilityStatus;
  const baseUrl = str(f, 'baseUrl', 500).trim();
  const apiKey = str(f, 'apiKey', 2000).trim();
  const defaultModel = str(f, 'defaultModel', 120).trim();
  const allowedModels = str(f, 'allowedModels', 4000)
    .split(/[\n,]+/)
    .map((m) => m.trim())
    .filter(Boolean)
    .slice(0, 100);
  const region = str(f, 'region', 64).trim();
  const operatorTermsAck = str(f, 'operatorTermsAck') === 'true';

  if (!isUuid(orgId) || !name || !HARNESS_NAMES.includes(harness)) fail(back, invalid);
  if (authMode && !AUTH_MODES.includes(authMode)) fail(back, invalid);
  if (executionMode && !EXECUTION_MODES.includes(executionMode)) fail(back, invalid);
  if (capabilityStatus && !CAPABILITY_STATUSES.includes(capabilityStatus)) fail(back, invalid);

  const r = await call((c) =>
    c.post('/api/v1/orgs/{orgId}/providers', {
      path: { orgId },
      headers: { 'idempotency-key': key(f) },
      body: {
        name,
        harness,
        ...(authMode ? { authMode } : {}),
        ...(executionMode ? { executionMode } : {}),
        ...(capabilityStatus ? { capabilityStatus } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(defaultModel ? { defaultModel } : {}),
        ...(allowedModels.length > 0 ? { allowedModels } : {}),
        ...(region ? { region } : {}),
        enabled: true,
        ...(operatorTermsAck ? { operatorTermsAck: true } : {}),
      },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, 'provider.created');
}

export async function toggleProvider(f: FormData): Promise<void> {
  const orgId = str(f, 'orgId', 40);
  const providerId = str(f, 'providerId', 40);
  const version = int(f, 'version');
  const enabled = str(f, 'enabled') === 'true';
  const back = '/global/providers';
  if (!isUuid(orgId) || !isUuid(providerId) || !Number.isInteger(version)) fail(back, invalid);
  const r = await call((c) =>
    c.patch('/api/v1/orgs/{orgId}/providers/{providerId}', {
      path: { orgId, providerId },
      headers: { 'if-match': `"${version}"`, 'idempotency-key': key(f) },
      body: { enabled },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, 'provider.updated');
}

export async function deleteProvider(f: FormData): Promise<void> {
  const orgId = str(f, 'orgId', 40);
  const providerId = str(f, 'providerId', 40);
  const back = '/global/providers';
  if (!isUuid(orgId) || !isUuid(providerId)) fail(back, invalid);
  const r = await call((c) =>
    c.delete('/api/v1/orgs/{orgId}/providers/{providerId}', {
      path: { orgId, providerId },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, 'provider.deleted');
}

export async function probeProvider(_prev: ProbeState, f: FormData): Promise<ProbeState> {
  const orgId = str(f, 'orgId', 40);
  const providerId = str(f, 'providerId', 40);
  if (!isUuid(orgId) || !isUuid(providerId)) return { status: 'error', code: 'VALIDATION_ERROR' };
  const r = await call((c) =>
    c.post('/api/v1/orgs/{orgId}/providers/{providerId}/discover-models', {
      path: { orgId, providerId },
    }),
  );
  if (!r.ok) return { status: 'error', code: r.code };
  return {
    status: 'done',
    reachable: r.data.reachable,
    source: r.data.source,
    models: r.data.models,
    ...(r.data.detail ? { detail: r.data.detail } : {}),
  };
}

export async function grantProjectProvider(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const back = target(f, projectId);
  const providerConnectionId = str(f, 'providerConnectionId', 40).trim();
  const maxTokensRaw = str(f, 'maxTokensPerTask', 20).trim();
  const maxTokensPerTask = maxTokensRaw ? int(f, 'maxTokensPerTask') : undefined;
  const allowedModels = str(f, 'allowedModels', 4000)
    .split(/[\n,]+/)
    .map((m) => m.trim())
    .filter(Boolean)
    .slice(0, 100);
  if (!isUuid(providerConnectionId)) fail(back, invalid);
  if (maxTokensRaw && (!Number.isInteger(maxTokensPerTask) || (maxTokensPerTask ?? 0) < 1))
    fail(back, invalid);
  const r = await call((c) =>
    c.post('/api/v1/projects/{projectId}/providers', {
      path: { projectId },
      headers: { 'idempotency-key': key(f) },
      body: {
        providerConnectionId,
        enabled: true,
        ...(allowedModels.length > 0 ? { allowedModels } : {}),
        ...(maxTokensPerTask !== undefined ? { maxTokensPerTask } : {}),
      },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, 'grant.created');
}

export async function revokeProjectProvider(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const back = target(f, projectId);
  const providerId = str(f, 'providerId', 40).trim();
  if (!isUuid(providerId)) fail(back, invalid);
  const r = await call((c) =>
    c.delete('/api/v1/projects/{projectId}/providers/{providerId}', {
      path: { projectId, providerId },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, 'grant.revoked');
}

export async function updateProjectOperatorAttested(f: FormData): Promise<void> {
  const projectId = projectOf(f);
  const back = target(f, projectId);
  const version = int(f, 'version');
  const allowOperatorAttested = str(f, 'allowOperatorAttested') === 'true';
  if (!Number.isInteger(version)) fail(back, invalid);
  const r = await call((c) =>
    c.patch('/api/v1/projects/{projectId}', {
      path: { projectId },
      headers: { 'if-match': `"${version}"`, 'idempotency-key': key(f) },
      body: { allowOperatorAttested },
    }),
  );
  if (!r.ok) fail(back, r);
  done(back, 'project.policy_saved');
}
