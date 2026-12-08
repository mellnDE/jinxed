import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXECUTORS, executorFor } from '@jinxed/action-broker';

// G03 "no real harness and no external write before G03": structural checks over the code base. The behavioural side
// (unknown action / no executor → DENY, fake write only inside the configured scope) is in action-broker.test.ts.
const root = join(import.meta.dirname, '..', '..');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '.next') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sources(p));
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

const productSources = () =>
  ['packages', 'apps'].flatMap((top) =>
    readdirSync(join(root, top))
      .map((pkg) => join(root, top, pkg, 'src'))
      .filter((d) => {
        try {
          return statSync(d).isDirectory();
        } catch {
          return false;
        }
      })
      .flatMap(sources),
  );

describe('no real harness, no real external write (pre-G03 invariants)', () => {
  it('the Action Broker registers only internal and fake executors', () => {
    expect(Object.keys(EXECUTORS).sort()).toEqual([
      'fake.external_write',
      // WP-04: deterministic FAKE model call (budget reservation/commit only; no network, no provider)
      'fake.model.invoke',
      'internal.noop',
    ]);
    expect(Object.isFrozen(EXECUTORS)).toBe(true);
    for (const a of ['git.push', 'pr.merge', 'deploy.production', 'shell.exec', 'toString']) {
      expect(executorFor(a)).toBeUndefined();
    }
  });

  it('the git provider holds the fake + the reviewed (unverified) GitHub adapter; harness adapters the reviewed WP-06 set', () => {
    // WP-10 (ADR-0024): provider-neutral port, deterministic FAKE provider and the GitHub adapter (unverified, mock
    // contract only; its single transport call is the injected fetch below). Any new file needs a review of this list.
    expect(readdirSync(join(root, 'packages', 'git-provider', 'src')).sort()).toEqual([
      'errors.ts',
      'fake.test.ts',
      'fake.ts',
      'git-objects.ts',
      'github.test.ts',
      'github.ts',
      'index.ts',
      'paths.ts',
      'port.ts',
      'token.ts',
      'tree.ts',
      'webhook.ts',
    ]);
    const gitPkg = JSON.parse(
      readFileSync(join(root, 'packages', 'git-provider', 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    // no provider SDK (no @octokit): the adapter speaks the documented REST API through an INJECTED fetch
    expect(Object.keys(gitPkg.dependencies ?? {})).toEqual([]);
    // WP-06: the deterministic fake plus the native adapters (Pi RPC, Codex exec, Claude Code stream-json). Any new
    // file here needs a review of this list (no silent additional harness / transport).
    expect(readdirSync(join(root, 'packages', 'harness-adapters', 'src')).sort()).toEqual([
      'capabilities.ts',
      'fake-agent-script.ts',
      'fake-harness.test.ts',
      'fake-harness.ts',
      'gate.ts',
      'index.ts',
      'model-api',
      'native',
      'prompts',
      'selection.test.ts',
      'selection.ts',
    ]);
    expect(readdirSync(join(root, 'packages', 'harness-adapters', 'src', 'native')).sort()).toEqual(
      [
        'antigravity.ts',
        'base.ts',
        'claude-code.ts',
        'codex.ts',
        'errors.ts',
        'gemini-cli.ts',
        'jsonl.ts',
        'native.test.ts',
        'opencode.ts',
        'pi.ts',
        // WP-06 review round 1 (MAJOR 1 / MINOR 7): pure in-memory secret redaction, no I/O, no process, no network
        'redact.ts',
        'session-home.ts',
        'transport.ts',
      ],
    );
    const pkg = JSON.parse(
      readFileSync(join(root, 'packages', 'harness-adapters', 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    // no provider SDK: the adapters speak the CLIs' documented JSONL protocols over stdio
    expect(Object.keys(pkg.dependencies ?? {}).filter((d) => !d.startsWith('@jinxed/'))).toEqual(
      [],
    );
  });

  it('real harness processes are reachable only through the gated paths (WP-06)', () => {
    const transport = readFileSync(
      join(root, 'packages', 'harness-adapters', 'src', 'native', 'transport.ts'),
      'utf8',
    );
    // argv array, no shell, explicit env only (nothing inherited from the worker)
    expect(transport).toMatch(/shell: false/);
    expect(transport).toMatch(/env: \{ \.\.\.spec\.env \}/);
    expect(transport).not.toMatch(/process\.env/);
    // only the harness-adapters package constructs a native adapter or the local process transport; the worker reaches
    // them exclusively via selectWorkerHarness (fail closed) — and the live suite via explicit opt-in
    const users = productSources()
      .filter((f) =>
        /\b(createNativeAdapter|LocalProcessTransport|PiAdapter|CodexAdapter|ClaudeCodeAdapter|AntigravityAdapter|GeminiCliAdapter|OpenCodeAdapter)\b/.test(
          readFileSync(f, 'utf8'),
        ),
      )
      .map((f) => relative(root, f))
      .filter((f) => !f.startsWith('packages/harness-adapters/src/'));
    expect(users).toEqual([]);
  });

  it('product code has no process spawning or outbound network client except the reviewed call sites', () => {
    const NET =
      /from '(node:)?(child_process|https?|net|tls|dgram)'|from '(undici|axios|got|node-fetch|@octokit\/[^']+|openai|@anthropic-ai\/[^']+)'|\bfetch\(/;
    // Reviewed single-line call sites (file + exact line pattern), NOT whole files: any other match in the same
    // file is still reported.
    const LINE_ALLOW: Record<string, RegExp> = {
      // WP-04: the JetStream pull API on the control-plane NATS connection (`consumer.fetch`), not an HTTP client
      'packages/communication/src/consumer.ts':
        /^\s*const msgs = await c\.fetch\(\{ max_messages: max, expires: Math\.max\(1000, expiresMs\) \}\);$/,
      // WP-10: the GitHub adapter's single transport call — the INJECTED fetch (tests: a mock; production: only when
      // an operator configured an App installation; G10b BLOCKED). https-only base URL, redirect: 'error'.
      'packages/git-provider/src/github.ts':
        /^\s*res = await this\.#fetch\(`\$\{this\.#base\}\$\{path\}`, \{$/,
    };
    const hits: string[] = [];
    const allowedLines: Record<string, number> = {};
    for (const f of productSources()) {
      const rel = relative(root, f);
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        if (!NET.test(line)) continue;
        if (LINE_ALLOW[rel]?.test(line)) {
          allowedLines[rel] = (allowedLines[rel] ?? 0) + 1;
          continue;
        }
        if (!hits.includes(rel)) hits.push(rel);
      }
    }
    expect(hits.sort()).toEqual([
      // M2.5: control-plane credential-injecting LLM proxy (uses injected fetch + net.isIP SSRF block; ADR-0026)
      'apps/api/src/worker/llm-proxy.ts',
      // worker health probe to the configured gateway (WP-00)
      'apps/worker/src/main.ts',
      // `git rev-parse HEAD` via execFileSync argv for the report (no shell)
      'packages/audit/src/cli/verify.ts',
      // FAKE agent program that runs ONLY inside the sandbox; `node:net` is used by the malicious scenario to PROVE
      // that egress fails there (tests/adversarial/malicious-harness.test.ts) (WP-05)
      'packages/harness-adapters/src/fake-agent-script.ts',
      // WP-06 local native mode: spawn of the harness CLI with an argv array, shell: false, explicit env, own process
      // group (the ONLY spawn site of the native adapters; gated by selectWorkerHarness, ADR-0022)
      'packages/harness-adapters/src/native/transport.ts',
      // isIP only (no connection is opened by the egress policy itself)
      'packages/worker-runtime/src/egress.ts',
      // HTTP client to the configured worker gateway only (the worker's single control-plane channel; WP-05)
      'packages/worker-runtime/src/gateway-client.ts',
      // sandbox backends: spawn of docker / unshare+setpriv+prlimit with argv arrays, shell: false (WP-05, ADR-0020)
      'packages/worker-runtime/src/sandbox-backends.ts',
      // per-attempt tmpfs workspace: spawnSync of mount/umount with argv arrays and an empty env (review round 1,
      // MINOR 8; ADR-0020 amendments)
      'packages/worker-runtime/src/workspace.ts',
    ]);
    // the reviewed line exists exactly once (the allowlist cannot silently cover a moved or duplicated call)
    expect(allowedLines).toEqual({
      'packages/communication/src/consumer.ts': 1,
      'packages/git-provider/src/github.ts': 1,
    });
    expect(productSources().length).toBeGreaterThan(50);
  });
});
