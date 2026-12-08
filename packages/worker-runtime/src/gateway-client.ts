import {
  SESSION_TOKEN_RE,
  type AcquireResponse,
  type EnrollResponse,
  type HeartbeatResponse,
  type LeaseRefBody,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmProxyTokenResponse,
  type ReportRequest,
  type ReportResponse,
  type WorkerMessageAckRequest,
  type WorkerMessagePollRequest,
  type WorkerMessagePollResponse,
  type WorkerMessageSendRequest,
  type WorkerMessageSendResponse,
} from './protocol';
import type { ToolResult } from './tool-gateway';

/** Typed failure of a worker-gateway call (HTTP status + API error code + optional reason). */
/** Reason of a 503 whose server transaction was rolled back by a deadlock / serialization failure (safe to retry). */
export const TRANSIENT_DB_CONFLICT = 'TRANSIENT_DB_CONFLICT';
const TRANSIENT_RETRIES = 3;
/**
 * Endpoints retried on TRANSIENT_DB_CONFLICT: each is ONE database transaction with no effect outside it, so a
 * rolled-back call left nothing behind. Tool invocations (egress, external effects), artifact uploads (object store
 * write before the DB row) and anything else that can act outside the transaction are never retried automatically
 * (WP-09 review round 3, m-b); their caller decides.
 */
export const TRANSIENT_RETRY_PATHS: ReadonlySet<string> = new Set([
  '/enroll',
  '/session/rotate',
  '/heartbeat',
  '/leases',
  '/leases/heartbeat',
  '/leases/start',
  '/leases/report',
]);

export class GatewayError extends Error {
  override name = 'GatewayError';
  constructor(
    readonly status: number,
    readonly code: string,
    readonly reason: string | null,
  ) {
    super(`worker gateway ${status} ${code}${reason ? ` (${reason})` : ''}`);
  }
  /**
   * The lease is gone (cancelled, expired, re-assigned, fenced) or the session that holds it is (401: revoked,
   * expired, rotated away): the worker must stop the attempt immediately (review round 1, MINOR 6).
   */
  get leaseLost(): boolean {
    return this.status === 409 || this.status === 404 || this.status === 401;
  }
  /** The worker session is no longer valid: only a new enrollment helps. */
  get sessionLost(): boolean {
    return this.status === 401;
  }
}

/**
 * HTTP client of the worker protocol (protocol.ts). Holds only the worker's own short-lived session secret, kept in
 * memory (never logged, never passed into a sandbox).
 */
export class WorkerGatewayClient {
  #session: string | null = null;
  #sessionExpiresAt = 0;
  #sessionLifetimeMs = 0;
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = 10_000,
  ) {
    const u = new URL(baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('invalid gateway url');
    if (u.username || u.password) throw new Error('gateway url must not carry credentials');
  }

  get enrolled(): boolean {
    return this.#session !== null;
  }

  setSession(token: string): void {
    if (!SESSION_TOKEN_RE.test(token)) throw new Error('invalid session token format');
    this.#session = token;
  }

  /**
   * A database deadlock / serialization failure is answered 503 TRANSIENT_DB_CONFLICT: the server's transaction was
   * rolled back, so nothing of the call took effect and it is retried (bounded) instead of abandoning the attempt
   * (an abandoned start left the lease to expire as LOST — WP-09 review round 2, m5). Only TRANSIENT_RETRY_PATHS.
   */
  async #call<T>(
    path: string,
    body: unknown,
    auth = true,
  ): Promise<{ status: number; body: T | null }> {
    for (let i = 1; ; i++) {
      try {
        return await this.#callOnce<T>(path, body, auth);
      } catch (err) {
        const transient =
          err instanceof GatewayError && err.status === 503 && err.reason === TRANSIENT_DB_CONFLICT;
        if (!transient || !TRANSIENT_RETRY_PATHS.has(path) || i >= TRANSIENT_RETRIES) throw err;
        await new Promise((r) => setTimeout(r, 50 * i + Math.floor(Math.random() * 50)));
      }
    }
  }

  async #callOnce<T>(
    path: string,
    body: unknown,
    auth: boolean,
  ): Promise<{ status: number; body: T | null }> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (auth) {
      if (!this.#session) throw new GatewayError(401, 'UNAUTHENTICATED', 'NOT_ENROLLED');
      headers.authorization = `Bearer ${this.#session}`;
    }
    const res = await fetch(new URL(`/api/v1/worker${path}`, this.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: 'error',
    });
    if (res.status === 204) return { status: 204, body: null };
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const e = (json as { error?: { code?: string; details?: { reason?: string } } } | null)
        ?.error;
      throw new GatewayError(res.status, e?.code ?? 'UNKNOWN', e?.details?.reason ?? null);
    }
    return { status: res.status, body: json as T };
  }

  async enroll(
    token: string,
    name: string,
    capabilities: Record<string, unknown>,
  ): Promise<EnrollResponse> {
    const r = await this.#call<EnrollResponse>('/enroll', { token, name, capabilities }, false);
    this.setSession(r.body!.session.token);
    this.#trackExpiry(r.body!.session.expiresAt);
    return r.body!;
  }

  async rotateSession(): Promise<{ expiresAt: string }> {
    const r = await this.#call<{ session: { token: string; expiresAt: string } }>(
      '/session/rotate',
      {},
    );
    this.setSession(r.body!.session.token);
    this.#trackExpiry(r.body!.session.expiresAt);
    return { expiresAt: r.body!.session.expiresAt };
  }

  #trackExpiry(iso: string): void {
    const at = Date.parse(iso);
    this.#sessionExpiresAt = at;
    this.#sessionLifetimeMs = Math.max(0, at - Date.now());
  }

  /** Milliseconds until the current session expires (0 when unknown or expired). */
  get sessionRemainingMs(): number {
    return Math.max(0, this.#sessionExpiresAt - Date.now());
  }

  /**
   * Rotates the session before it expires (review round 1, MINOR 6): when less than a third of its lifetime — or
   * less than `minRemainingMs` (the longest attempt that may start now; capped at 2/3 of the lifetime) — is left. Call between attempts only, so
   * no in-flight request uses the secret being revoked.
   */
  async rotateIfDue(minRemainingMs = 0): Promise<boolean> {
    if (!this.#session || this.#sessionExpiresAt === 0) return false;
    const left = this.sessionRemainingMs;
    // The requested headroom is capped at 2/3 of the lifetime: a session shorter than the longest attempt is still
    // rotated at most once per third of its lifetime (never on every poll; review round 2).
    const life = this.#sessionLifetimeMs;
    if (left > Math.max(life / 3, Math.min(minRemainingMs, (2 * life) / 3))) return false;
    await this.rotateSession();
    return true;
  }

  async heartbeat(): Promise<HeartbeatResponse> {
    return (await this.#call<HeartbeatResponse>('/heartbeat', {})).body!;
  }

  async acquire(ttlSeconds: number, projectId?: string): Promise<AcquireResponse | null> {
    const r = await this.#call<AcquireResponse>('/leases', {
      ttlSeconds,
      ...(projectId ? { projectId } : {}),
    });
    return r.status === 204 ? null : r.body;
  }

  async leaseHeartbeat(lease: LeaseRefBody, ttlSeconds: number): Promise<{ expiresAt: string }> {
    return (await this.#call<{ expiresAt: string }>('/leases/heartbeat', { lease, ttlSeconds }))
      .body!;
  }

  async start(lease: LeaseRefBody): Promise<{ taskState: string }> {
    return (await this.#call<{ taskState: string }>('/leases/start', { lease })).body!;
  }

  async submitArtifact(
    lease: LeaseRefBody,
    a: { name: string; mimeType: string; bytes: Uint8Array },
  ): Promise<{ ref: string; state: string; sha256: string }> {
    return (
      await this.#call<{ ref: string; state: string; sha256: string }>('/leases/artifacts', {
        lease,
        name: a.name,
        mimeType: a.mimeType,
        contentBase64: Buffer.from(a.bytes).toString('base64'),
      })
    ).body!;
  }

  /** WP-08: zone C/D read of one candidate artifact of the attempt's verification run (404 otherwise). */
  async readArtifact(
    lease: LeaseRefBody,
    ref: string,
  ): Promise<{
    ref: string;
    name: string;
    mimeType: string;
    sha256: string;
    contentBase64: string;
  }> {
    return (
      await this.#call<{
        ref: string;
        name: string;
        mimeType: string;
        sha256: string;
        contentBase64: string;
      }>('/leases/artifacts/read', { lease, ref })
    ).body!;
  }

  async invokeTool(lease: LeaseRefBody, tool: string, input: unknown): Promise<ToolResult> {
    return (await this.#call<ToolResult>('/leases/tools', { lease, tool, input })).body!;
  }

  async report(req: ReportRequest): Promise<ReportResponse> {
    return (await this.#call<ReportResponse>('/leases/report', req)).body!;
  }

  /** Control-plane credential-injecting inference proxy (never auto-retried because upstream calls are billable). */
  async llmChat(req: LlmChatRequest): Promise<LlmChatResponse> {
    return (await this.#call<LlmChatResponse>('/llm/chat', req)).body!;
  }

  async createLlmProxyToken(
    lease: LeaseRefBody,
    providerConnectionId: string,
    ttlSeconds?: number,
  ): Promise<LlmProxyTokenResponse> {
    return (
      await this.#call<LlmProxyTokenResponse>('/llm/proxy-token', {
        lease,
        providerConnectionId,
        ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      })
    ).body!;
  }

  /** M2.5: send an inter-agent message within the leased attempt's project (never Zone B blind). */
  async sendMessage(
    lease: LeaseRefBody,
    message: WorkerMessageSendRequest['message'],
  ): Promise<WorkerMessageSendResponse> {
    const req: WorkerMessageSendRequest = { lease, message };
    return (await this.#call<WorkerMessageSendResponse>('/messages/send', req)).body!;
  }

  /** M2.5: poll undelivered messages addressed to the leased task (never Zone B blind). */
  async pollMessages(lease: LeaseRefBody): Promise<WorkerMessagePollResponse> {
    const req: WorkerMessagePollRequest = { lease };
    return (await this.#call<WorkerMessagePollResponse>('/messages/poll', req)).body!;
  }

  /** M2.5: acknowledge receipt of a delivered message for the leased task (never Zone B blind). */
  async ackMessage(lease: LeaseRefBody, messageId: string): Promise<{ acknowledged: boolean }> {
    const req: WorkerMessageAckRequest = { lease, messageId };
    return (await this.#call<{ acknowledged: boolean }>('/messages/ack', req)).body!;
  }
}
