import { writeFile } from 'node:fs/promises';
import { generateSchemaTypes, SCHEMA_PATH } from '../generate';

await writeFile(SCHEMA_PATH, await generateSchemaTypes());
console.log(`wrote ${SCHEMA_PATH}`);
