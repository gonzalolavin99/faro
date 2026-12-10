import type { Kysely } from 'kysely';
import type { Database } from '../db/schema.js';

/**
 * Release ordering (PLAN §2, ADR 0006): two versions compare by semver when both parse (an
 * optional `name@` prefix, which must then be the same, and an optional `v`); otherwise by when
 * faro first saw each release.
 */

export interface SemVer {
  name: string;
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

const SEMVER =
  /^(?:(.+)@)?v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function parseSemver(version: string): SemVer | undefined {
  const m = SEMVER.exec(version.trim());
  if (!m) return undefined;
  const nums = [m[2], m[3], m[4]].map(Number);
  if (nums.some((n) => !Number.isSafeInteger(n))) return undefined;
  return {
    name: m[1] ?? '',
    major: nums[0] ?? 0,
    minor: nums[1] ?? 0,
    patch: nums[2] ?? 0,
    pre: m[5] === undefined ? [] : m[5].split('.'),
  };
}

const sign = (n: number): -1 | 0 | 1 => (n < 0 ? -1 : n > 0 ? 1 : 0);

/** semver 2.0.0 precedence (build metadata ignored). */
export function compareSemver(a: SemVer, b: SemVer): -1 | 0 | 1 {
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (a[k] !== b[k]) return sign(a[k] - b[k]);
  }
  // A version without pre-release identifiers is greater than one with them.
  if (a.pre.length === 0 || b.pre.length === 0) {
    return sign(b.pre.length - a.pre.length);
  }
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return sign(Number(x) - Number(y));
    if (xn) return -1; // numeric identifiers have lower precedence
    if (yn) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** When faro first saw a release, for versions that are not comparable as semver. */
export type FirstSeen = (version: string) => { at: Date; id: string } | undefined;

/**
 * -1 if `a` is older than `b`, 1 if newer, 0 if the same release. A version faro has never
 * seen counts as the newest (it can only have been seen after the known ones).
 */
export function compareReleases(a: string, b: string, firstSeen: FirstSeen): -1 | 0 | 1 {
  if (a === b) return 0;
  const sa = parseSemver(a);
  const sb = parseSemver(b);
  if (sa && sb && sa.name === sb.name) {
    const c = compareSemver(sa, sb);
    if (c !== 0) return c;
  }
  const fa = firstSeen(a);
  const fb = firstSeen(b);
  if (!fa || !fb) return !fa && !fb ? (a < b ? -1 : 1) : fa ? -1 : 1;
  const t = fa.at.getTime() - fb.at.getTime();
  if (t !== 0) return sign(t);
  return BigInt(fa.id) < BigInt(fb.id) ? -1 : 1;
}

/** First-seen lookup for some versions of a project (one query). */
export async function loadFirstSeen(
  db: Kysely<Database>,
  projectId: string,
  versions: Iterable<string>,
): Promise<FirstSeen> {
  const list = [...new Set(versions)];
  const rows =
    list.length === 0
      ? []
      : await db
          .selectFrom('releases')
          .select(['version', 'created_at', 'id'])
          .where('project_id', '=', projectId)
          .where('version', 'in', list)
          .execute();
  const map = new Map(rows.map((r) => [r.version, { at: r.created_at, id: r.id }]));
  return (v) => map.get(v);
}

/** The newest of `versions` by release order (undefined for an empty list). */
export function newestRelease(versions: string[], firstSeen: FirstSeen): string | undefined {
  let best: string | undefined;
  for (const v of versions) {
    if (best === undefined || compareReleases(v, best, firstSeen) > 0) best = v;
  }
  return best;
}
