import { describe, expect, it } from 'vitest';
import type { RealAdapterId } from '@jinxed/harness-adapters';
import { defineHarnessContract, type ContractTarget } from '../support/harness-contract';
import { LiveFileSecretBroker } from './live-broker';
// @ts-expect-error plain ESM script without type declarations
import { piKeyEnv, preflight } from '../../scripts/live-preflight.mjs';

/**
 * WP-06 LIVE G06: the SAME contract suite as tests/contracts/native-harness-contract.test.ts, against the real CLIs
 * with operator-provided keys from dedicated, approved accounts. Runs only through `pnpm test:live` after a READY
 * preflight (JINXED_LIVE=1 + approval reference + binaries + credentials file). Protocol fault cases are simulator
 * only. A pass here is the evidence G06 needs; capabilities change from `unverified` only by a reviewed code change
 * citing that evidence (ADR-0022).
 */
const pre = preflight(process.env) as {
  status: string;
  missing: string[];
  adapters: { id: string; missing: string[] }[];
};

describe('live G06 preflight', () => {
  it('is READY (otherwise the suite must not report success)', () => {
    expect({ status: pre.status, missing: pre.missing, adapters: pre.adapters }).toMatchObject({
      status: 'READY',
    });
  });
});

const BIN: Record<RealAdapterId, string> = {
  pi: 'JINXED_LIVE_PI_BIN',
  codex: 'JINXED_LIVE_CODEX_BIN',
  'claude-code': 'JINXED_LIVE_CLAUDE_CODE_BIN',
  antigravity: 'JINXED_LIVE_ANTIGRAVITY_BIN',
  'gemini-cli': 'JINXED_LIVE_GEMINI_BIN',
  opencode: 'JINXED_LIVE_OPENCODE_BIN',
};

if (pre.status === 'READY') {
  const broker = new LiveFileSecretBroker(process.env.JINXED_LIVE_CREDENTIALS_FILE!);
  for (const id of ['pi', 'codex', 'claude-code'] as RealAdapterId[]) {
    const model = process.env[`JINXED_LIVE_MODEL_${id.replace('-', '_').toUpperCase()}`] ?? null;
    const target: ContractTarget = {
      id,
      mode: 'live',
      executable: { command: process.env[BIN[id]]! },
      broker,
      refFor: (p) => `vault://live/${id}/${p}`,
      model,
      faults: false,
      timeoutMs: 240_000,
      // Pi can run on the Anthropic or the OpenAI path: JINXED_LIVE_PI_KEY_ENV names the variable (round 1 MINOR 8)
      ...(id === 'pi' ? { credentialEnv: piKeyEnv(process.env) as string } : {}),
    };
    describe(`native harness contract (LIVE): ${id}`, () => {
      defineHarnessContract(target);
    });
  }
}
