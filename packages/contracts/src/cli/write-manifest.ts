import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Writes schemas/v1/MANIFEST.sha256. Changing it is a PROTECTED operation (ADR-0010): a v1 contract change must be
// additive and independently reviewed; breaking changes go to schemas/v2.
const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'schemas', 'v1');
const files = (await readdir(dir)).filter((f) => f.endsWith('.schema.json')).sort();
const lines: string[] = [];
for (const f of files)
  lines.push(
    `${createHash('sha256')
      .update(await readFile(join(dir, f)))
      .digest('hex')}  ${f}`,
  );
await writeFile(join(dir, 'MANIFEST.sha256'), lines.join('\n') + '\n');
console.log(`manifest written for ${files.length} schemas`);
