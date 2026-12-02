import { loadConfig, loadEnv, type JinxedConfig } from '@jinxed/config';

export async function testConfig(): Promise<{
  cfg: JinxedConfig;
  env: Record<string, string | undefined>;
}> {
  const env = await loadEnv();
  return { cfg: loadConfig({ ...env, JINXED_PROFILE: env.JINXED_PROFILE ?? 'test' }), env };
}
