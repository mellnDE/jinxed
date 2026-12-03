import { describe, expect, it } from 'vitest';
import { FAKE_AGENT_SCRIPT, FAKE_SCENARIOS, FakeHarness, scenarioOf } from './index';
import { HandleRegistry, RecordingSandbox } from '@jinxed/worker-runtime';

describe('FakeHarness (deterministic, labelled fake)', () => {
  it('scenario selection is deterministic; unknown scenarios fail closed (functional failure)', () => {
    expect(scenarioOf('do things')).toBe('success');
    expect(scenarioOf('x fake-scenario:crash y')).toBe('crash');
    expect(scenarioOf('fake-scenario:rm-rf')).toBe('functional');
    for (const s of FAKE_SCENARIOS) expect(scenarioOf(`fake-scenario:${s}`)).toBe(s);
  });
  it('declares itself fake and external-sandbox isolated; the agent program says FAKE', async () => {
    const h = new FakeHarness({
      sandbox: new RecordingSandbox(),
      handles: new HandleRegistry(),
      toolsDir: '/x',
    });
    expect((await h.describe()).isolationMode).toBe('external-sandbox');
    expect(FAKE_AGENT_SCRIPT).toMatch(/^\/\/ FAKE AGENT/);
  });
  it('refuses an unknown sandbox handle', async () => {
    const h = new FakeHarness({
      sandbox: new RecordingSandbox(),
      handles: new HandleRegistry(),
      toolsDir: '/x',
    });
    await expect(
      h.start({ sandboxHandle: 'sbx_forged' } as Parameters<FakeHarness['start']>[0]),
    ).rejects.toThrow(/unknown sandbox handle/);
  });
});
