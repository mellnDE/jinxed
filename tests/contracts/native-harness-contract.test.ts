import { describe, expect, it } from 'vitest';
import { capabilityEntry, FakeHarness, REAL_ADAPTER_IDS } from '@jinxed/harness-adapters';
import { HandleRegistry, RecordingSandbox } from '@jinxed/worker-runtime';
import { defineHarnessContract, mockTarget } from '../support/harness-contract';

/**
 * WP-06 per-adapter contract suite against the deterministic MOCK protocol simulators (tests/support/harness-sims).
 * The real adapters and the real local process transport are exercised; the provider is simulated. This is NOT live
 * evidence: every real adapter stays `unverified` (see tests/live/native-harness.live.test.ts for the live G06 run).
 */
for (const id of REAL_ADAPTER_IDS) {
  describe(`native harness contract (MOCK simulator): ${id}`, () => {
    defineHarnessContract(mockTarget(id));
  });
}

describe('FakeHarness stays available and labelled fake', () => {
  it('the matrix labels it fake; real adapters are unverified', async () => {
    expect(capabilityEntry('fake').validation).toBe('fake');
    for (const id of REAL_ADAPTER_IDS) expect(capabilityEntry(id).validation).toBe('unverified');
    const h = new FakeHarness({
      sandbox: new RecordingSandbox(),
      handles: new HandleRegistry(),
      toolsDir: '/x',
    });
    expect((await h.describe()).isolationMode).toBe('external-sandbox');
  });
});
