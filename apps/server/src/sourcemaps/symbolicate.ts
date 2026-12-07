import type { FaroEvent, Frame } from '@faro/protocol';
import { SourceMapConsumer } from 'source-map-js';
import type { Db } from '../db/index.js';
import { ByteLru } from './lru.js';

/** A frame after source maps: `minified` keeps what the browser reported. */
export type SymbolicatedFrame = Frame & { minified?: Frame; unresolved?: boolean };

type Consumer = SourceMapConsumer;

/** What `originalPositionFor` really returns: every field is null when the position is unmapped. */
interface OriginalPosition {
  source: string | null;
  line: number | null;
  column: number | null;
  name: string | null;
}

interface MappedPosition {
  source: string;
  line: number;
  column: number;
  name: string | null;
}

/** Parsed consumers take several times the JSON size in memory (mappings get decoded). */
const PARSED_BYTES_FACTOR = 3;
const NEGATIVE_TTL_MS = 60_000;
const RELEASE_TTL_MS = 5 * 60_000;

/**
 * Names a minified file can have been uploaded under, most specific first:
 * `https://cdn.example/assets/app.js?v=3` → that URL without query, then `~/assets/app.js`.
 */
export function artifactCandidates(file: string): string[] {
  const clean = file.replace(/[?#].*$/, '');
  const m = /^https?:\/\/[^/]+(\/.*)?$/i.exec(clean);
  if (!m) return [];
  const path = m[1] ?? '/';
  return [clean, `~${path}`];
}

interface ExceptionLike {
  stack: Frame[];
  cause?: ExceptionLike | undefined;
}

/**
 * Resolves minified browser frames to original file/line/column/function with uploaded source
 * maps (PLAN §7.2). Never throws on bad data: a frame that cannot be resolved keeps its minified
 * location and gets `unresolved: true`.
 */
export class Symbolicator {
  /** `releaseId\0artifact` → consumer, or null when no map exists (short TTL). */
  readonly cache: ByteLru<string, Consumer | null>;
  /** `projectId\0version` → release id, or null. */
  private readonly releases: ByteLru<string, string | null>;

  constructor(
    private readonly db: Db,
    options: { cacheBytes: number; now?: () => number },
  ) {
    this.cache = new ByteLru(options.cacheBytes, options.now);
    this.releases = new ByteLru(1_000_000, options.now);
  }

  /** Forget negative lookups for a release (called when maps are uploaded). */
  invalidate(projectId: string, version: string): void {
    this.releases.delete(`${projectId}\0${version}`);
    const prefix = this.releaseIdHint.get(`${projectId}\0${version}`);
    if (prefix !== undefined) this.cache.deleteWhere((k) => k.startsWith(`${prefix}\0`));
  }

  private readonly releaseIdHint = new Map<string, string>();

  /** Returns a new event with resolved frames, or the same event when nothing applies. */
  async symbolicate(projectId: string, event: FaroEvent): Promise<FaroEvent> {
    if (!event.release || !event.exception) return event;
    const chain: ExceptionLike[] = [];
    for (let e: ExceptionLike | undefined = event.exception; e && chain.length < 10; e = e.cause) {
      chain.push(e);
    }
    const files = new Set<string>();
    for (const e of chain) {
      for (const f of e.stack) {
        const base = (f as SymbolicatedFrame).minified ?? f;
        if (base.file && artifactCandidates(base.file).length > 0) files.add(base.file);
      }
    }
    if (files.size === 0) return event;

    const releaseId = await this.releaseId(projectId, event.release);
    const consumers = new Map<string, Consumer | null>();
    for (const file of files) {
      consumers.set(file, releaseId === null ? null : await this.consumer(releaseId, file));
    }

    const mapChain = (e: ExceptionLike): ExceptionLike => ({
      ...e,
      stack: this.resolveFrames(e.stack, consumers),
      ...(e.cause ? { cause: mapChain(e.cause) } : {}),
    });
    return { ...event, exception: mapChain(event.exception) as FaroEvent['exception'] };
  }

  private resolveFrames(
    stack: Frame[],
    consumers: Map<string, Consumer | null>,
  ): SymbolicatedFrame[] {
    // Re-symbolication starts again from the minified frames.
    const minified = stack.map((f) => (f as SymbolicatedFrame).minified ?? stripMarks(f));
    const positions = minified.map(
      (f): { c: Consumer | null | undefined; pos?: MappedPosition | undefined } => {
        const c = f.file === undefined ? undefined : consumers.get(f.file);
        if (!c || f.line === undefined || f.column === undefined) return { c, pos: undefined };
        try {
          const pos = c.originalPositionFor({
            line: f.line,
            column: Math.max(0, f.column - 1),
          }) as OriginalPosition;
          const mapped: MappedPosition | undefined =
            pos.source !== null && pos.line !== null
              ? { source: pos.source, line: pos.line, column: pos.column ?? 0, name: pos.name }
              : undefined;
          return { c, pos: mapped };
        } catch {
          return { c, pos: undefined };
        }
      },
    );
    return minified.map((f, i): SymbolicatedFrame => {
      const p = positions[i];
      if (p?.c === undefined) return f; // not a minified browser file
      if (!p.pos) return { ...f, unresolved: true };
      // A frame's own position points inside the function; its original name is the name at the
      // call site in the caller (the next frame), when that one was resolved too.
      const callerName = positions[i + 1]?.pos?.name ?? undefined;
      const source = p.pos.source;
      const resolved: SymbolicatedFrame = {
        ...f,
        file: source,
        line: p.pos.line,
        column: p.pos.column + 1,
        minified: f,
      };
      const fn = callerName ?? f.function;
      if (fn !== undefined) resolved.function = fn;
      if (/(^|\/)node_modules\//.test(source)) resolved.inApp = false;
      return resolved;
    });
  }

  private async releaseId(projectId: string, version: string): Promise<string | null> {
    const key = `${projectId}\0${version}`;
    const hit = this.releases.get(key);
    if (hit !== undefined) return hit;
    const row = await this.db
      .selectFrom('releases')
      .select('id')
      .where('project_id', '=', projectId)
      .where('version', '=', version)
      .executeTakeFirst();
    const id = row?.id ?? null;
    if (id !== null) {
      if (this.releaseIdHint.size > 10_000) this.releaseIdHint.clear();
      this.releaseIdHint.set(key, id);
    }
    this.releases.set(key, id, 64, id === null ? NEGATIVE_TTL_MS : RELEASE_TTL_MS);
    return id;
  }

  private async consumer(releaseId: string, file: string): Promise<Consumer | null> {
    const candidates = artifactCandidates(file);
    for (const name of candidates) {
      const hit = this.cache.get(`${releaseId}\0${name}`);
      if (hit !== undefined) return hit;
    }
    const rows = await this.db
      .selectFrom('sourcemaps')
      .select(['artifact_name', 'content'])
      .where('release_id', '=', releaseId)
      .where('artifact_name', 'in', candidates)
      .execute();
    const row = candidates.map((n) => rows.find((r) => r.artifact_name === n)).find(Boolean);
    const key = `${releaseId}\0${candidates[0] ?? file}`;
    if (!row) {
      this.cache.set(key, null, 64, NEGATIVE_TTL_MS);
      return null;
    }
    let consumer: Consumer | null;
    try {
      consumer = new SourceMapConsumer(JSON.parse(row.content.toString('utf8')) as never);
    } catch {
      consumer = null; // corrupt map: treat as missing
    }
    this.cache.set(
      `${releaseId}\0${row.artifact_name}`,
      consumer,
      consumer ? row.content.length * PARSED_BYTES_FACTOR : 64,
      consumer ? Infinity : NEGATIVE_TTL_MS,
    );
    return consumer;
  }
}

function stripMarks(f: Frame): Frame {
  const rest: SymbolicatedFrame = { ...f };
  delete rest.minified;
  delete rest.unresolved;
  return rest;
}
