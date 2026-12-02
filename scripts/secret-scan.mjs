// Scans tracked files for credential material. Dev placeholders must contain "dev-only".
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';

const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);
const RULES = [
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['openai-like-key', /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{32,}\b/],
  ['aws-access-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['private-key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['url-credential', /:\/\/[A-Za-z0-9_.-]+:(?!jinxed-dev-only)[^@\s'"/]{8,}@/],
];
const ALLOW_FILES = new Set(['docs/JINXED_SPEC.md', 'scripts/secret-scan.mjs']);
const findings = [];
for (const f of files) {
  if (ALLOW_FILES.has(f)) continue;
  if (/(^|\/)\.env$/.test(f) || /(^|\/)\.env\.(?!example$)/.test(f))
    findings.push([f, 'tracked-env-file']);
  let st;
  try {
    st = statSync(f);
  } catch {
    continue;
  }
  if (!st.isFile() || st.size > 2_000_000) continue;
  const text = readFileSync(f, 'utf8');
  if (text.includes('\u0000')) continue;
  for (const [name, re] of RULES) {
    if (re.test(text) && !/fixture|test-canary/i.test(f)) findings.push([f, name]);
  }
}
if (findings.length) {
  for (const [f, n] of findings) console.error(`secret-scan: ${n} in ${f}`);
  process.exit(1);
}
console.log(`secret-scan: ${files.length} files clean`);
