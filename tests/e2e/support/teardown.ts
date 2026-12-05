import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * `next dev` with JINXED_WEB_DIST_DIR rewrites apps/web/next-env.d.ts to reference its own build directory. Restore
 * the committed reference so a gate run leaves the working tree clean.
 */
export default function teardown(): void {
  const file = resolve(process.cwd(), 'apps/web/next-env.d.ts');
  const s = readFileSync(file, 'utf8');
  const restored = s.replaceAll('./.next-e2e/types/', './.next/types/');
  if (restored !== s) writeFileSync(file, restored);
}
