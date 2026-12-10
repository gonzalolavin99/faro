import { writeFile } from 'node:fs/promises';
import { buildOpenApi } from './api/openapi.js';

/** `npm run openapi -w @faro/server`: regenerate docs/openapi.json. */
const target = new URL('../../../docs/openapi.json', import.meta.url);
await writeFile(target, `${JSON.stringify(buildOpenApi(), null, 2)}\n`);
process.stdout.write(`wrote ${target.pathname}\n`);
