import { describe, expect, it } from 'vitest';
import {
  compareReleases,
  compareSemver,
  newestRelease,
  parseSemver,
  type FirstSeen,
} from '../src/releases/order.js';

const seenAt = (order: string[]): FirstSeen => {
  const m = new Map(
    order.map((v, i) => [v, { at: new Date(1_000_000 + i * 1000), id: String(i + 1) }]),
  );
  return (v) => m.get(v);
};

describe('semver', () => {
  it('parses optional name@ and v prefixes, rejects the rest', () => {
    expect(parseSemver('1.2.3')).toMatchObject({ name: '', major: 1, minor: 2, patch: 3, pre: [] });
    expect(parseSemver('api@v2.0.0-rc.1+build.5')).toMatchObject({
      name: 'api',
      major: 2,
      pre: ['rc', '1'],
    });
    for (const bad of ['1.2', '01.2.3', 'abc', '2026-12-10', '1.2.3-', 'a1b2c3d']) {
      expect(parseSemver(bad), bad).toBeUndefined();
    }
  });

  it('follows the semver 2.0.0 precedence example', () => {
    const chain = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
      '1.0.1',
      '1.1.0',
      '2.0.0',
      '10.0.0',
    ].map((v) => parseSemver(v)!);
    for (let i = 0; i + 1 < chain.length; i++) {
      expect(compareSemver(chain[i]!, chain[i + 1]!)).toBe(-1);
      expect(compareSemver(chain[i + 1]!, chain[i]!)).toBe(1);
    }
    expect(compareSemver(parseSemver('1.0.0+a')!, parseSemver('1.0.0+b')!)).toBe(0);
  });
});

describe('release order', () => {
  it('uses semver when both parse with the same name, regardless of when they were seen', () => {
    const fs = seenAt(['api@2.0.0', 'api@1.9.1']); // hotfix seen after 2.0.0
    expect(compareReleases('api@1.9.1', 'api@2.0.0', fs)).toBe(-1);
    expect(compareReleases('api@2.0.1', 'api@2.0.0', fs)).toBe(1);
  });

  it('falls back to first-seen order otherwise (commit hashes, different names, dates)', () => {
    const fs = seenAt(['a1b2c3d', 'ffee001', 'web@1.0.0', 'api@0.1.0']);
    expect(compareReleases('ffee001', 'a1b2c3d', fs)).toBe(1);
    expect(compareReleases('a1b2c3d', 'ffee001', fs)).toBe(-1);
    expect(compareReleases('api@0.1.0', 'web@1.0.0', fs)).toBe(1); // different names: time
    expect(compareReleases('ffee001', 'ffee001', fs)).toBe(0);
  });

  it('a release never seen counts as newest', () => {
    const fs = seenAt(['a1b2c3d']);
    expect(compareReleases('zzz', 'a1b2c3d', fs)).toBe(1);
    expect(compareReleases('a1b2c3d', 'zzz', fs)).toBe(-1);
  });

  it('picks the newest of a list', () => {
    const fs = seenAt(['app@2.0.0', 'app@1.9.1', 'app@2.0.0-rc.1']);
    expect(newestRelease(['app@1.9.1', 'app@2.0.0', 'app@2.0.0-rc.1'], fs)).toBe('app@2.0.0');
    expect(newestRelease([], fs)).toBeUndefined();
  });
});
