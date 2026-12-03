import { createHash } from 'node:crypto';

/**
 * Per-source-IP guard for UNAUTHENTICATED worker-gateway failures (WP-05 review round 1, MINOR 10).
 *
 * Without it every request with a missing/invalid session or enrollment token costs one synchronous audit write: an
 * anonymous client could amplify requests into audit-chain growth. Within one window per IP:
 *  - the first `auditPerWindow` failures are audited individually (as before);
 *  - further failures are only COUNTED and written as ONE aggregated audit event when the window ends;
 *  - after `maxFailuresPerWindow` failures the IP is refused with 429 before any database work.
 * Authenticated traffic is never blocked here: the gateway consults `blocked()` only for requests WITHOUT a valid
 * worker session (no / malformed / unknown token, enrollment), so anonymous clients sharing a NAT or proxy IP with
 * workers cannot lock them out (review round 2). The global per-IP API rate limit still applies to everyone.
 * The IP is Fastify's `req.ip`: behind a reverse proxy set `JINXED_API_TRUST_PROXY` (hop count or proxy CIDRs) so it
 * is the real client address; otherwise every client behind the proxy shares one budget.
 * Counters are in memory per API process: lost on restart/crash and NOT shared across replicas (each replica grants
 * its own budget; N replicas → up to N× the per-IP budget). Accepted gap, ADR-0020.
 */
export interface UnauthGuardOptions {
  windowMs?: number;
  auditPerWindow?: number;
  maxFailuresPerWindow?: number;
  /** Bound on tracked IPs (memory); the oldest window is flushed first when exceeded. */
  maxTrackedIps?: number;
}

export interface UnauthAggregate {
  source: string; // pseudonymous: truncated sha256 of the IP
  windowStart: string;
  windowMs: number;
  failures: number;
  suppressed: number;
  blocked: number;
  reasons: Record<string, number>;
}

interface Window {
  start: number;
  failures: number;
  suppressed: number;
  blocked: number;
  reasons: Record<string, number>;
}

export class UnauthGuard {
  readonly windowMs: number;
  readonly auditPerWindow: number;
  readonly maxFailures: number;
  readonly #maxIps: number;
  readonly #w = new Map<string, Window>();
  #pending: UnauthAggregate[] = [];

  constructor(opts: UnauthGuardOptions = {}) {
    this.windowMs = opts.windowMs ?? 60_000;
    this.auditPerWindow = opts.auditPerWindow ?? 5;
    this.maxFailures = opts.maxFailuresPerWindow ?? 30;
    this.#maxIps = opts.maxTrackedIps ?? 10_000;
  }

  #window(ip: string, now: number): Window {
    let w = this.#w.get(ip);
    if (w && now - w.start >= this.windowMs) {
      this.#close(ip, w);
      w = undefined;
    }
    if (!w) {
      if (this.#w.size >= this.#maxIps) {
        const [oldIp, old] = this.#w.entries().next().value as [string, Window];
        this.#close(oldIp, old);
      }
      w = { start: now, failures: 0, suppressed: 0, blocked: 0, reasons: {} };
      this.#w.set(ip, w);
    }
    return w;
  }

  #close(ip: string, w: Window): void {
    this.#w.delete(ip);
    if (w.suppressed + w.blocked > 0) {
      this.#pending.push({
        source: createHash('sha256').update(ip).digest('hex').slice(0, 16),
        windowStart: new Date(w.start).toISOString(),
        windowMs: this.windowMs,
        failures: w.failures,
        suppressed: w.suppressed,
        blocked: w.blocked,
        reasons: w.reasons,
      });
    }
  }

  /** True (and counted) when the IP already exhausted its failure budget in the current window. */
  blocked(ip: string, now = Date.now()): boolean {
    const w = this.#w.get(ip);
    if (!w || now - w.start >= this.windowMs || w.failures < this.maxFailures) return false;
    w.blocked++;
    return true;
  }

  /** Records one unauthenticated failure: 'audit' (write it individually) or 'suppress' (counted only). */
  record(ip: string, reasonCode: string, now = Date.now()): 'audit' | 'suppress' {
    const w = this.#window(ip, now);
    w.failures++;
    w.reasons[reasonCode] = (w.reasons[reasonCode] ?? 0) + 1;
    if (w.failures <= this.auditPerWindow) return 'audit';
    w.suppressed++;
    return 'suppress';
  }

  /** Aggregates of windows that ended (or all, with `force`), to be written as audit events. */
  drain(now = Date.now(), force = false): UnauthAggregate[] {
    for (const [ip, w] of [...this.#w])
      if (force || now - w.start >= this.windowMs) this.#close(ip, w);
    const out = this.#pending;
    this.#pending = [];
    return out;
  }
}
