/**
 * Liveness/readiness. Minimal output, never secrets or connection strings. Spec ref: §15 /health.
 */
export type DependencyName = 'postgres' | 'nats' | 'objectStorage';
export type DependencyCheck = () => Promise<boolean>;

export interface ReadinessReport {
  status: 'ready' | 'not_ready';
  dependencies: Record<DependencyName, 'up' | 'down'>;
}

export async function checkReadiness(
  checks: Record<DependencyName, DependencyCheck>,
  timeoutMs = 2000,
): Promise<ReadinessReport> {
  const entries = await Promise.all(
    (Object.entries(checks) as [DependencyName, DependencyCheck][]).map(async ([name, fn]) => {
      const ok = await Promise.race([
        fn().catch(() => false),
        new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs)),
      ]);
      return [name, ok ? 'up' : 'down'] as const;
    }),
  );
  const dependencies = Object.fromEntries(entries) as ReadinessReport['dependencies'];
  const status = Object.values(dependencies).every((s) => s === 'up') ? 'ready' : 'not_ready';
  return { status, dependencies };
}
