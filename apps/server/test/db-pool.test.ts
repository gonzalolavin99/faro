import { describe, expect, it } from 'vitest';
import { createPool } from '../src/db/index.js';

describe('createPool', () => {
  it('handles errors on idle clients instead of crashing the process', async () => {
    const seen: Error[] = [];
    const pool = createPool('postgres://x:y@127.0.0.1:1/z', { onIdleError: (e) => seen.push(e) });
    expect(() => pool.emit('error', new Error('terminating connection'))).not.toThrow();
    expect(seen.map((e) => e.message)).toEqual(['terminating connection']);
    await pool.end();
  });
});
