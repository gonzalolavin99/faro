interface Entry<V> {
  value: V;
  bytes: number;
  expiresAt: number;
}

/**
 * LRU cache bounded by an estimate of **bytes**, not entry count: one 15 MB source map must not
 * be treated like a 2 kB one. Entries can also expire (used for negative lookups).
 */
export class ByteLru<K, V> {
  private readonly map = new Map<K, Entry<V>>();
  private used = 0;
  hits = 0;
  misses = 0;

  constructor(
    readonly maxBytes: number,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.map.size;
  }

  get bytes(): number {
    return this.used;
  }

  get(key: K): V | undefined {
    const e = this.map.get(key);
    if (!e || e.expiresAt <= this.now()) {
      if (e) this.delete(key);
      this.misses++;
      return undefined;
    }
    // Re-insert: Map keeps insertion order, so the first key is the least recently used.
    this.map.delete(key);
    this.map.set(key, e);
    this.hits++;
    return e.value;
  }

  has(key: K): boolean {
    const e = this.map.get(key);
    return e !== undefined && e.expiresAt > this.now();
  }

  /** Values bigger than the whole cache are not stored. */
  set(key: K, value: V, bytes: number, ttlMs = Infinity): void {
    this.delete(key);
    if (bytes > this.maxBytes) return;
    this.map.set(key, { value, bytes, expiresAt: this.now() + ttlMs });
    this.used += bytes;
    for (const [k, e] of this.map) {
      if (this.used <= this.maxBytes) break;
      this.map.delete(k);
      this.used -= e.bytes;
    }
  }

  delete(key: K): void {
    const e = this.map.get(key);
    if (!e) return;
    this.map.delete(key);
    this.used -= e.bytes;
  }

  /** Remove every entry whose key matches. */
  deleteWhere(match: (key: K) => boolean): void {
    for (const k of [...this.map.keys()]) if (match(k)) this.delete(k);
  }
}
