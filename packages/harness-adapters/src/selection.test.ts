import { describe, expect, it } from 'vitest';
import { FakeSecretBroker } from '@jinxed/secret-broker';
import { CAPABILITY_MATRIX, REAL_ADAPTER_IDS, capabilityEntry } from './capabilities';
import { gateTask, harnessMayRunSensitive, isSensitiveTask } from './gate';
import { HarnessSelectionError, NATIVE_MODE_ACK, selectWorkerHarness } from './selection';

const reasons = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof HarnessSelectionError ? e.reasons : [String(e)];
  }
  return [];
};

describe('capability matrix (never validated without live evidence)', () => {
  it('fake is fake; real adapters are unverified with unmediated tools and unverified isolation', () => {
    expect(capabilityEntry('fake').validation).toBe('fake');
    for (const id of REAL_ADAPTER_IDS) {
      const e = capabilityEntry(id);
      expect(e.validation).toBe('unverified');
      expect(e.capabilities.mediatedTools).toBe(false);
      expect(e.capabilities.isolationMode).toBe('unverified');
      expect(e.capabilities.nativeSubagents).toBe(false);
      expect(Object.values(e.evidence)).not.toContain('validated');
    }
    expect(JSON.stringify(CAPABILITY_MATRIX)).not.toMatch(/"validated"/);
  });
});

describe('sensitive-task gate (same rule as migration 0018)', () => {
  const ok = {
    classification: 'internal',
    riskClass: 'low',
    requestedCapabilities: [],
    zone: 'A_EXECUTION',
    role: 'executor',
  };
  it('non-sensitive only when public/internal, low risk, no capabilities, zone A, non-sensitive role', () => {
    expect(isSensitiveTask(ok)).toBe(false);
    expect(isSensitiveTask({ ...ok, classification: 'public', role: undefined })).toBe(false);
    for (const bad of [
      { ...ok, classification: 'confidential' },
      { ...ok, classification: undefined },
      { ...ok, riskClass: 'high' },
      { ...ok, requestedCapabilities: undefined },
      { ...ok, requestedCapabilities: ['network'] },
      { ...ok, zone: 'B_VERIFICATION' },
      { ...ok, role: 'co_orchestrator' },
      { ...ok, role: 'verifier' },
    ]) {
      expect(isSensitiveTask(bad)).toBe(true);
    }
  });
  it('unverified → CAPABILITY_UNVERIFIED; evidenced but unmediated / unisolated → still locked', () => {
    const real = capabilityEntry('codex');
    const sens = { ...ok, riskClass: 'high' };
    expect(gateTask(real, sens)).toEqual({ allowed: false, reason: 'CAPABILITY_UNVERIFIED' });
    expect(gateTask(real, ok)).toEqual({ allowed: true });
    const validated = { ...real, validation: 'validated' as const };
    expect(gateTask(validated, sens)).toEqual({ allowed: false, reason: 'TOOLS_NOT_MEDIATED' });
    const mediated = { ...validated, capabilities: { ...real.capabilities, mediatedTools: true } };
    expect(gateTask(mediated, sens)).toEqual({ allowed: false, reason: 'ISOLATION_UNVERIFIED' });
    expect(harnessMayRunSensitive(capabilityEntry('fake'))).toBe(true);
    expect(harnessMayRunSensitive(real)).toBe(false);
  });
});

describe('worker harness selection (fail closed)', () => {
  it('fake is always selectable; unknown kinds are refused', () => {
    expect(selectWorkerHarness({ kind: 'fake', profile: 'production' })).toEqual({ kind: 'fake' });
    expect(reasons(() => selectWorkerHarness({ kind: 'gpt', profile: 'dev' }))).toEqual([
      'UNKNOWN_HARNESS',
    ]);
  });
  it('a real adapter needs non-production, explicit native-mode ack, absolute binary, broker and ref', () => {
    expect(reasons(() => selectWorkerHarness({ kind: 'pi', profile: undefined }))).toEqual([
      'UNVERIFIED_ADAPTER_IN_PRODUCTION',
      'NATIVE_MODE_NOT_ACKNOWLEDGED',
      'EXECUTABLE_NOT_ABSOLUTE',
      'NO_WORKER_SECRET_BROKER',
      'CREDENTIAL_REF_MISSING',
    ]);
    expect(
      reasons(() =>
        selectWorkerHarness({
          kind: 'claude-code',
          profile: 'production',
          nativeModeAck: NATIVE_MODE_ACK,
          executable: '/usr/bin/claude',
          credentialRef: 'fake://x',
          secrets: new FakeSecretBroker(),
        }),
      ),
    ).toEqual(['UNVERIFIED_ADAPTER_IN_PRODUCTION']);
    expect(
      selectWorkerHarness({
        kind: 'codex',
        profile: 'dev',
        nativeModeAck: NATIVE_MODE_ACK,
        executable: '/opt/codex',
        credentialRef: 'fake://x',
        secrets: new FakeSecretBroker(),
      }),
    ).toEqual({ kind: 'codex' });
    expect(
      reasons(() =>
        selectWorkerHarness({
          kind: 'codex',
          profile: 'dev',
          nativeModeAck: 'yes',
          executable: 'codex',
        }),
      ),
    ).toEqual([
      'NATIVE_MODE_NOT_ACKNOWLEDGED',
      'EXECUTABLE_NOT_ABSOLUTE',
      'NO_WORKER_SECRET_BROKER',
      'CREDENTIAL_REF_MISSING',
    ]);
  });
});
