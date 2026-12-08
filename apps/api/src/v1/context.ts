import type { Profile } from '@jinxed/config';
import type { ActionBroker } from '@jinxed/action-broker';
import type { ArtifactGateway, ObjectStore, Scanner } from '@jinxed/artifact-gateway';
import type { AuthzPrincipal } from '@jinxed/authz';
import type { SecretBroker } from '@jinxed/secret-broker';
import type { GitProviderRegistry } from '@jinxed/git-provider';
import type { GitLifecycleService } from '@jinxed/software-lifecycle';
import type { Authenticator, PrincipalDirectory } from '@jinxed/identity';
import type { Logger } from '@jinxed/observability';
import type pg from 'pg';
import type { UnauthGuardOptions } from '../worker/unauth-guard';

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

export interface LlmProxyOptions {
  allowLocalProviders?: boolean;
  localProviderAllowlist?: readonly string[];
  signingSecret?: string;
  fetchImpl?: typeof fetch;
  lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export interface ApiDeps {
  pool: pg.Pool;
  authenticator: Authenticator;
  directory: PrincipalDirectory;
  /** Secret Broker port (fake in dev/test; production fails closed without a backend, ADR-0007). */
  secrets: SecretBroker;
  /** Runtime profile (default 'development' in unit/test helpers unless explicitly overridden). */
  profile?: Profile;
  /** Artifact storage (content-addressed object store + malware scanner). Absent → artifact routes return 503. */
  artifacts?: { store: ObjectStore; scanner: Scanner };
  sse?: Partial<SseOptions>;
  /** WP-05 worker gateway options (mounted at /api/v1/worker whenever the API is). */
  worker?: {
    sessionTtlSeconds?: number;
    fetchAllowlist?: readonly string[];
    unauthenticated?: UnauthGuardOptions;
  };
  /** M2.5: control-plane credential-injecting LLM proxy options (ADR-0026). */
  llmProxy?: LlmProxyOptions;
  rateLimit?: { max: number; timeWindowMs: number };
  /**
   * WP-10 Git lifecycle (ADR-0024). Absent → the git routes and the webhook endpoint answer 503 and the broker has no
   * provider executors (git/issue/pr/review/release actions are refused as UNSUPPORTED_ACTION).
   */
  git?: { providers: GitProviderRegistry; timeoutMs?: number };
}

export interface ApiContext {
  pool: pg.Pool;
  logger: Logger;
  authenticator: Authenticator;
  directory: PrincipalDirectory;
  profile: Profile;
  secrets: SecretBroker;
  sse: SseOptions;
  broker: ActionBroker;
  artifacts: ArtifactGateway | null;
  llmProxy: {
    allowLocalProviders: boolean;
    localProviderAllowlist: readonly string[];
    signingSecret: string;
    fetchImpl?: typeof fetch;
    lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  };
  /** WP-10: null when no provider is configured (routes answer 503 DEPENDENCY_UNAVAILABLE). */
  git: GitLifecycleService | null;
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
