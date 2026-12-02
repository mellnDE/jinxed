// Scans tracked files (and optionally git history) for credential material.
// Allowed dev placeholders must equal EXACTLY the documented placeholder value.
// Exemptions: exact file paths below, or a line carrying the marker `secret-scan:allow` with a reason.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';

export const DEV_PLACEHOLDER = 'jinxed-dev-only-not-a-secret';
const RULES = [
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['github-fine-grained-pat', /\bgithub_pat_[A-Za-z0-9_]{40,}\b/],
  ['openai-anthropic-like-key', /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{32,}\b/],
  ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  [
    'private-key',
    /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/,
  ],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  [
    'url-credential',
    /[a-z][a-z0-9+.-]*:\/\/[^\s:@/'"]+:([^@\s'"/]{6,})@/i,
    (m) => m[1] !== DEV_PLACEHOLDER,
  ],
  [
    'secret-assignment',
    /\b[A-Z0-9_]*(?:SECRET|PASSWORD|PASSWD|TOKEN|API_KEY)[A-Z0-9_]*\s*[=:]\s*['"]?([^\s'"#]{8,})/,
    (m) => m[1] !== DEV_PLACEHOLDER && !/^\$\{|^process\.env|^<|^\{\{/.test(m[1]),
  ],
  [
    'quoted-secret-value',
    /\b[a-z_]*(?:password|passwd|secret|token|api_?key)[a-z_]*["']?\s*[:=]\s*["']([^"'\s]{8,})["']/i,
    (m) =>
      m[1] !== DEV_PLACEHOLDER &&
      !/^\$\{|^<|^\{\{|^(string|number|boolean|undefined|null)$/.test(m[1]),
  ],
];
const ALLOW_FILES = new Set(['docs/JINXED_SPEC.md', 'scripts/secret-scan.mjs', 'pnpm-lock.yaml']);

export function scanText(text) {
  const hits = [];
  text.split('\n').forEach((line, i) => {
    // The marker only counts with a written reason (>= 10 chars), e.g. `secret-scan:allow regex source only`.
    const allow = line.match(/secret-scan:allow\s+(\S.{9,})/);
    if (allow) return;
    for (const [name, re, accept] of RULES) {
      const m = line.match(re);
      if (m && (!accept || accept(m))) hits.push({ rule: name, line: i + 1 });
    }
  });
  return hits;
}

function scanWorkingTree() {
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  const findings = [];
  for (const f of files) {
    if (ALLOW_FILES.has(f)) continue;
    if (/(^|\/)\.env$/.test(f) || /(^|\/)\.env\.(?!example$)/.test(f))
      findings.push(`${f}: tracked-env-file`);
    let st;
    try {
      st = statSync(f);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 2_000_000) continue;
    const text = readFileSync(f, 'utf8');
    if (text.includes('\u0000')) continue;
    for (const h of scanText(text)) findings.push(`${f}:${h.line}: ${h.rule}`);
  }
  return { count: files.length, findings };
}

// History scan: added lines of every commit. Known non-functional fixtures can be listed by
// "<commit>:<rule>" in .secret-scan-history-allow (each entry needs a justification comment).
function scanHistory() {
  let allow = new Set();
  try {
    allow = new Set(
      readFileSync('.secret-scan-history-allow', 'utf8')
        .split('\n')
        .map((l) => l.split('#')[0].trim())
        .filter(Boolean),
    );
  } catch {
    // no allowlist file: every history finding counts
  }
  const log = execFileSync(
    'git',
    [
      'log',
      '-p',
      '--no-color',
      '--unified=0',
      '--format=COMMIT %H',
      '--',
      '.',
      ':!docs/JINXED_SPEC.md',
      ':!pnpm-lock.yaml',
      ':!scripts/secret-scan.mjs',
    ],
    { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 },
  );
  const findings = [];
  let commit = '';
  for (const line of log.split('\n')) {
    if (line.startsWith('COMMIT ')) commit = line.slice(7);
    else if (line.startsWith('+') && !line.startsWith('+++')) {
      for (const h of scanText(line.slice(1))) {
        if (!allow.has(`${commit.slice(0, 7)}:${h.rule}`))
          findings.push(`${commit.slice(0, 12)}: ${h.rule}`);
      }
    }
  }
  return [...new Set(findings)];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { count, findings } = scanWorkingTree();
  const hist = process.argv.includes('--history') ? scanHistory() : [];
  for (const f of [...findings, ...hist.map((h) => `history ${h}`)])
    console.error(`secret-scan: ${f}`);
  if (findings.length || hist.length) process.exit(1);
  console.log(
    `secret-scan: ${count} files clean${process.argv.includes('--history') ? ', history clean' : ''}`,
  );
}
