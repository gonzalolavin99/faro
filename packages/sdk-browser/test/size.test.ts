import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

/** Bundle budget (PLAN §5.3): the whole browser SDK, minified + gzipped, ≤ 8 kB. */
const BUDGET_BYTES = 8 * 1024;

describe('browser bundle size', () => {
  it.each(['esm', 'iife'] as const)('%s build stays within 8 kB gzipped', async (format) => {
    const result = await build({
      entryPoints: [join(import.meta.dirname, '..', 'src', 'index.ts')],
      bundle: true,
      minify: true,
      format,
      ...(format === 'iife' ? { globalName: 'faro' } : {}),
      platform: 'browser',
      target: 'es2020',
      conditions: ['source'],
      write: false,
      metafile: true,
    });
    const code = result.outputFiles[0]!.contents;
    const gz = gzipSync(code, { level: 9 }).length;
    process.stdout.write(
      `sdk-browser ${format}: ${String(code.length)} B min, ${String(gz)} B gzip\n`,
    );
    // Nothing heavy may sneak in (zod, the server-side fingerprinting code…).
    const output = Object.values(result.metafile.outputs)[0]!;
    const inputs = Object.entries(output.inputs)
      .filter(([, i]) => i.bytesInOutput > 0)
      .map(([file]) => file)
      .join('\n');
    expect(inputs).not.toMatch(/node_modules\/zod/);
    expect(inputs).not.toMatch(/grouping\/src\/(fingerprint|sha256)/);
    expect(gz).toBeLessThanOrEqual(BUDGET_BYTES);
  });
});
