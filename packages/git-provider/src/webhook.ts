import { createHmac, timingSafeEqual } from 'node:crypto';
import type { KeyUse, ProviderKind } from './port';

/**
 * Signed provider webhooks (spec §10.1, T-018; ADR-0024). A webhook is a HINT, never an authorization: after the
 * signature check and the delivery-id dedup the receiver only learns WHICH object changed and re-reads it from the
 * provider with its own scoped read token. Nothing in a payload is trusted beyond the ids used for routing.
 */
export const MAX_WEBHOOK_BYTES = 1_048_576; // jinxed cap (GitHub may send up to 25 MB; larger events are refused)
export const FAKE_WEBHOOK_REPLAY_WINDOW_S = 300;

export interface WebhookHeaders {
  deliveryId: string;
  event: string;
  signature: string;
  /** Signed timestamp (unix seconds) when the provider signs one; null otherwise (GitHub). */
  timestamp: number | null;
}

export type NormalizedKind =
  'issue' | 'pull_request' | 'review' | 'check' | 'push' | 'installation' | 'ping' | 'unsupported';

export interface NormalizedEvent {
  kind: NormalizedKind;
  action: string;
  installationExternalId: string | null;
  providerRepoId: string | null;
  number: number | null;
  sha: string | null;
}

export interface WebhookVerifier {
  readonly provider: ProviderKind;
  /** null when a required header is missing / malformed (→ rejected, never processed). */
  headers(h: Record<string, string | string[] | undefined>): WebhookHeaders | null;
  verify(rawBody: Buffer, h: WebhookHeaders, secret: KeyUse): boolean;
}

const DELIVERY_RE = /^[A-Za-z0-9-]{8,100}$/;
const EVENT_RE = /^[a-z_]{1,50}$/;
const SIG_RE = /^sha256=[0-9a-f]{64}$/;

const one = (v: string | string[] | undefined): string | null =>
  typeof v === 'string' ? v : Array.isArray(v) && v.length === 1 ? (v[0] ?? null) : null;

/** Constant-time comparison of two `sha256=<hex>` strings (never `===`). */
export function signatureMatches(expected: string, given: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given, 'utf8');
  if (a.length !== b.length) {
    timingSafeEqual(a, a); // keep the timing independent of the length mismatch path
    return false;
  }
  return timingSafeEqual(a, b);
}

export const hmacHex = (key: string, data: Buffer | string) =>
  createHmac('sha256', key).update(data).digest('hex');

/** GitHub: `X-Hub-Signature-256: sha256=HMAC(secret, raw body)`, dedup by `X-GitHub-Delivery` (stable on redelivery). */
export const githubWebhookVerifier: WebhookVerifier = Object.freeze({
  provider: 'github' as const,
  headers(h: Record<string, string | string[] | undefined>): WebhookHeaders | null {
    const deliveryId = one(h['x-github-delivery']);
    const event = one(h['x-github-event']);
    const signature = one(h['x-hub-signature-256']);
    if (!deliveryId || !DELIVERY_RE.test(deliveryId)) return null;
    if (!event || !EVENT_RE.test(event) || !signature || !SIG_RE.test(signature)) return null;
    return { deliveryId, event, signature, timestamp: null };
  },
  verify(rawBody: Buffer, h: WebhookHeaders, secret: KeyUse): boolean {
    return secret((s) => signatureMatches(`sha256=${hmacHex(s, rawBody)}`, h.signature));
  },
});

/**
 * FAKE provider format: the signature covers `<timestamp>.<raw body>` (like Standard Webhooks), so the fake also
 * exercises the replay window in addition to delivery-id dedup.
 */
export const fakeWebhookVerifier: WebhookVerifier = Object.freeze({
  provider: 'fake' as const,
  headers(h: Record<string, string | string[] | undefined>): WebhookHeaders | null {
    const deliveryId = one(h['x-jinxed-fake-delivery']);
    const event = one(h['x-jinxed-fake-event']);
    const signature = one(h['x-jinxed-fake-signature']);
    const ts = one(h['x-jinxed-fake-timestamp']);
    if (!deliveryId || !DELIVERY_RE.test(deliveryId)) return null;
    if (!event || !EVENT_RE.test(event) || !signature || !SIG_RE.test(signature)) return null;
    if (!ts || !/^[0-9]{1,12}$/.test(ts)) return null;
    return { deliveryId, event, signature, timestamp: Number(ts) };
  },
  verify(rawBody: Buffer, h: WebhookHeaders, secret: KeyUse): boolean {
    const signed = Buffer.concat([Buffer.from(`${h.timestamp}.`), rawBody]);
    return secret((s) => signatureMatches(`sha256=${hmacHex(s, signed)}`, h.signature));
  },
});

export const WEBHOOK_VERIFIERS: Readonly<Record<ProviderKind, WebhookVerifier>> = Object.freeze({
  github: githubWebhookVerifier,
  fake: fakeWebhookVerifier,
});

const idOf = (v: unknown): string | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0
    ? String(v)
    : typeof v === 'string' && /^[0-9]{1,20}$/.test(v)
      ? v
      : null;
const numOf = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v < 2 ** 31 ? v : null;
const shaOf = (v: unknown): string | null =>
  typeof v === 'string' && /^[0-9a-f]{40}$/.test(v) ? v : null;
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * Extracts routing ids from a (GitHub-shaped) payload. Fields are type-checked; anything malformed becomes null and
 * the event is ignored. Titles, bodies, logins etc. are deliberately NOT extracted — the reconciler re-reads them.
 */
export function normalizeEvent(event: string, payload: unknown): NormalizedEvent {
  const p = obj(payload);
  const action = typeof p['action'] === 'string' ? String(p['action']).slice(0, 50) : '';
  const base = {
    action: /^[a-z_]{0,50}$/.test(action) ? action : '',
    installationExternalId: idOf(obj(p['installation'])['id']),
    providerRepoId: idOf(obj(p['repository'])['id']),
    number: null as number | null,
    sha: null as string | null,
  };
  switch (event) {
    case 'issues':
    case 'issue_comment':
      return { ...base, kind: 'issue', number: numOf(obj(p['issue'])['number']) };
    case 'pull_request': {
      const pr = obj(p['pull_request']);
      return {
        ...base,
        kind: 'pull_request',
        number: numOf(pr['number']),
        sha: shaOf(obj(pr['head'])['sha']),
      };
    }
    case 'pull_request_review':
      return {
        ...base,
        kind: 'review',
        number: numOf(obj(p['pull_request'])['number']),
        sha: shaOf(obj(p['review'])['commit_id']),
      };
    case 'check_run':
      return { ...base, kind: 'check', sha: shaOf(obj(p['check_run'])['head_sha']) };
    case 'check_suite':
      return { ...base, kind: 'check', sha: shaOf(obj(p['check_suite'])['head_sha']) };
    case 'status':
      return { ...base, kind: 'check', sha: shaOf(p['sha']) };
    case 'push':
      return { ...base, kind: 'push', sha: shaOf(p['after']) };
    case 'installation':
    case 'installation_repositories':
      return { ...base, kind: 'installation' };
    case 'ping':
      return { ...base, kind: 'ping' };
    default:
      return { ...base, kind: 'unsupported' };
  }
}
