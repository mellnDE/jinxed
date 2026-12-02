import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateOpenApi, serializeOpenApi } from '../openapi';

// Writes docs/api/openapi.json (committed; tests/integration/api-contract.test.ts fails if it is stale).
const out = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  'docs',
  'api',
  'openapi.json',
);
await mkdir(dirname(out), { recursive: true });
await writeFile(out, serializeOpenApi(await generateOpenApi()));
console.log(`wrote ${out}`);
