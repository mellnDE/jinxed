import type { AuthzPrincipal } from '@jinxed/authz';
import type { Authenticator, PrincipalDirectory } from '@jinxed/identity';
import type { Logger } from '@jinxed/observability';
import type pg from 'pg';

export interface SseOptions {
  /** How often the stream polls for new events AND re-checks membership. */
  pollIntervalMs: number;
  /** Streams are closed after this duration; clients reconnect with Last-Event-ID. */
  maxStreamMs: number;
  /** Concurrent streams per principal (per API instance). */
  maxStreamsPerPrincipal: number;
  retryMs: number;
}

export const DEFAULT_SSE: SseOptions = {
  pollIntervalMs: 1000,
  maxStreamMs: 5 * 60_000,
  maxStreamsPerPrincipal: 5,
  retryMs: 3000,
};

export interface ApiDeps {
  pool: pg.Pool;
  authenticator: Authenticator;
  directory: PrincipalDirectory;
  sse?: Partial<SseOptions>;
  rateLimit?: { max: number; timeWindowMs: number };
}

export interface ApiContext {
  pool: pg.Pool;
  logger: Logger;
  authenticator: Authenticator;
  directory: PrincipalDirectory;
  sse: SseOptions;
}

/** A denial to be written to the tamper-evident audit store when the response is sent (own transaction). */
export interface DenialRecord {
  action: string;
  reasonCode: string;
  organizationId?: string | undefined;
  projectId?: string | undefined;
  resourceId: string;
  policyRevision?: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    principal: AuthzPrincipal | null;
    /** Denials collected during the request; written to the audit chain in onSend (see access.ts). */
    denials: DenialRecord[] | null;
  }
}
