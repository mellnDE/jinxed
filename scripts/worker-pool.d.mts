export interface PoolWorkerSpec {
  name: string;
  harness: string;
  sandboxTier?: 'fake' | 'process' | 'container' | 'vm';
  authMode?: string;
  executionMode?: string;
  capabilityStatus?: string;
  modelFamily?: string;
  providerConnectionId?: string;
  models?: string[];
  servesRole?: string;
  operatorTermsAck?: boolean;
  operatorHomeDir?: string;
  nativeModeAck?: boolean;
  binary?: string;
  enrollmentTokenEnv: string;
}

export interface PoolManifest {
  apiUrl: string;
  defaults?: {
    sandboxTier?: 'fake' | 'process' | 'container' | 'vm';
    workspaceQuotaMb?: number;
    profile?: string;
    allowOperatorAttested?: boolean;
  };
  workers: PoolWorkerSpec[];
}

export function loadPoolManifest(filePath: string): PoolManifest;
export function buildWorkerEnv(
  worker: PoolWorkerSpec,
  manifest: PoolManifest,
  hostEnv?: Record<string, string | undefined>,
): Record<string, string>;
