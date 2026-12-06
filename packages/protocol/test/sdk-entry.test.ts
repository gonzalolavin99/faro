import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as sdk from '@faro/protocol/sdk';

describe('@faro/protocol/sdk entry', () => {
  it('exposes normalization and scrubbing', () => {
    expect(typeof sdk.normalizeEvent).toBe('function');
    expect(typeof sdk.scrub).toBe('function');
  });

  it('never imports zod (directly or through runtime imports of the schema)', () => {
    const dir = join(import.meta.dirname, '..', 'src');
    for (const f of ['sdk.ts', 'normalize.ts', 'scrub.ts', 'util.ts', 'limits.ts']) {
      const src = readFileSync(join(dir, f), 'utf8');
      expect(src).not.toMatch(/from 'zod'/);
      expect(src).not.toMatch(/^import \{[^}]*\} from '\.\/schema\.js'/m);
    }
  });
});
