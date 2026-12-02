import { mkdir, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTRACT_SCHEMAS_V1 } from '../registry';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'schemas', 'v1');
await mkdir(out, { recursive: true });
for (const [name, schema] of Object.entries(CONTRACT_SCHEMAS_V1)) {
  await writeFile(join(out, `${name}.schema.json`), JSON.stringify(schema, null, 2) + '\n');
}
console.log(`exported ${Object.keys(CONTRACT_SCHEMAS_V1).length} schemas to ${out}`);
