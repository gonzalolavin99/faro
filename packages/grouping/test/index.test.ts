import { describe, expect, it } from 'vitest';
import { FINGERPRINT_VERSION } from '@faro/grouping';

describe('grouping', () => {
  it('exposes the fingerprint version', () => {
    expect(FINGERPRINT_VERSION).toBe(1);
  });
});
