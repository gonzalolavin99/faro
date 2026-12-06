import type { Db } from '../db/index.js';
import type { ProjectSettings } from '../db/schema.js';

export interface CachedProject {
  id: string;
  settings: ProjectSettings;
  publicKeys: ReadonlySet<string>;
}

interface Entry {
  value: CachedProject | null;
  expiresAt: number;
  pending?: Promise<CachedProject | null>;
}

/**
 * In-process cache of project settings and active public keys for the ingest hot path.
 * Revocations and settings changes take effect within `ttlMs` (documented). Unknown projects
 * are cached briefly too, so random project ids cannot hammer the database.
 */
export class ProjectCache {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly db: Db,
    private readonly ttlMs = 60_000,
    private readonly negativeTtlMs = 10_000,
    private readonly maxEntries = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  async get(projectId: string): Promise<CachedProject | null> {
    const hit = this.entries.get(projectId);
    if (hit && hit.expiresAt > this.now()) return hit.value;
    if (hit?.pending) return hit.pending;

    const pending = this.load(projectId);
    this.entries.set(projectId, { value: hit?.value ?? null, expiresAt: 0, pending });
    try {
      const value = await pending;
      if (this.entries.size > this.maxEntries) this.entries.clear();
      this.entries.set(projectId, {
        value,
        expiresAt: this.now() + (value ? this.ttlMs : this.negativeTtlMs),
      });
      return value;
    } catch (err) {
      this.entries.delete(projectId);
      throw err;
    }
  }

  invalidate(projectId?: string): void {
    if (projectId === undefined) this.entries.clear();
    else this.entries.delete(projectId);
  }

  private async load(projectId: string): Promise<CachedProject | null> {
    const project = await this.db
      .selectFrom('projects')
      .select(['id', 'settings'])
      .where('id', '=', projectId)
      .executeTakeFirst();
    if (!project) return null;
    const keys = await this.db
      .selectFrom('project_keys')
      .select('public_key')
      .where('project_id', '=', projectId)
      .where('revoked_at', 'is', null)
      .execute();
    return {
      id: project.id,
      settings: project.settings,
      publicKeys: new Set(keys.map((k) => k.public_key)),
    };
  }
}
