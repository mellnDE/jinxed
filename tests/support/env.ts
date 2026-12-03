import { loadConfig, loadEnv, type JinxedConfig } from '@jinxed/config';

export async function testConfig(): Promise<{
  cfg: JinxedConfig;
  env: Record<string, string | undefined>;
}> {
  // The test harness is a provisioning client (creates per-run streams with the admin identity).
  const env = await loadEnv(process.cwd(), { provisioning: true });
  return { cfg: loadConfig({ ...env, JINXED_PROFILE: env.JINXED_PROFILE ?? 'test' }), env };
}
