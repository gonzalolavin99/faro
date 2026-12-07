import type { Frame } from '@faro/grouping';
import {
  createScrubber,
  normalizeEvent,
  type Breadcrumb,
  type FaroEvent,
  type Level,
  type Platform,
  type Scrubber,
} from '@faro/protocol/sdk';
import { parseDsn } from './dsn.js';
import { safePreview, toException } from './exception.js';
import { BatchTransport, type Sender, type TransportStats } from './transport.js';
import { uuid4 } from './uuid.js';

export interface ClientOptions {
  dsn: string;
  release?: string;
  environment?: string;
  /** Client-side sampling, 0..1 (default 1). The server may sample again. */
  sampleRate?: number;
  /** Last chance to edit or drop (return null) an event. Errors in it drop the event. */
  beforeSend?: (event: FaroEvent) => FaroEvent | null;
  /** Extra sensitive key patterns (regex sources), added to the defaults. */
  scrubKeys?: string[];
  maxBreadcrumbs?: number;
  /** Log SDK problems to the console (once per kind). */
  debug?: boolean;
  /** Set false to disable sending (e.g. tests); capture still returns ids. */
  enabled?: boolean;
}

export interface PlatformHooks {
  platform: Platform;
  sdk: { name: string; version: string };
  send: (endpoint: string, publicKey: string) => Sender;
  isInApp: (frame: Frame) => boolean;
  context: () => FaroEvent['context'];
}

export interface CaptureContext {
  level?: Level;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  fingerprint?: string[];
}

/** Same error more than this many times per window is collapsed (error-loop guard). */
const GUARD_MAX = 10;
const GUARD_WINDOW_MS = 10_000;

/**
 * Platform-independent SDK client. Every public method is wrapped so it never throws into the
 * host application.
 */
export class Client {
  private readonly transport: BatchTransport;
  private readonly scrubber: Scrubber;
  private readonly tags: Record<string, string> = {};
  private user: { id?: string } | undefined;
  private breadcrumbs: Breadcrumb[] = [];
  private readonly guard = new Map<string, { count: number; since: number }>();
  private readonly warned = new Set<string>();
  private collapsed = 0;

  constructor(
    private readonly options: ClientOptions,
    private readonly hooks: PlatformHooks,
  ) {
    const dsn = parseDsn(options.dsn);
    this.scrubber = createScrubber({ extraKeys: options.scrubKeys ?? [] });
    this.transport = new BatchTransport({
      send: hooks.send(dsn.endpoint, dsn.publicKey),
      onDebug: (m) => {
        this.debug('transport', m);
      },
    });
  }

  captureException(thrown: unknown, ctx: CaptureContext = {}): string | undefined {
    return this.safely('captureException', () => {
      const exception = toException(thrown, (f) => this.hooks.isInApp(f));
      return this.send({ exception }, { level: 'error', ...ctx });
    });
  }

  captureMessage(
    message: string,
    level: Level = 'info',
    ctx: CaptureContext = {},
  ): string | undefined {
    return this.safely('captureMessage', () =>
      this.send(
        { message: typeof message === 'string' ? message : safePreview(message) },
        { ...ctx, level },
      ),
    );
  }

  addBreadcrumb(b: Omit<Breadcrumb, 'timestamp'> & { timestamp?: string }): void {
    this.safely('addBreadcrumb', () => {
      const max = this.options.maxBreadcrumbs ?? 50;
      if (max <= 0) return;
      this.breadcrumbs.push({ ...b, timestamp: b.timestamp ?? new Date().toISOString() });
      if (this.breadcrumbs.length > max) this.breadcrumbs = this.breadcrumbs.slice(-max);
    });
  }

  setTag(key: string, value: string): void {
    this.safely('setTag', () => {
      this.tags[String(key)] = String(value);
    });
  }

  setUser(user: { id?: string } | null): void {
    this.safely('setUser', () => {
      // Only the id is kept, by design: no emails, names or IPs.
      this.user = user?.id === undefined ? undefined : { id: String(user.id) };
    });
  }

  flush(timeoutMs = 2_000): Promise<boolean> {
    try {
      return this.transport.flush(timeoutMs).catch(() => false);
    } catch {
      return Promise.resolve(false);
    }
  }

  /** Take buffered events for a last-chance synchronous send (page unload). Never throws. */
  drain(): FaroEvent[] {
    return this.safely('drain', () => this.transport.takeAll()) ?? [];
  }

  stats(): TransportStats & { collapsed: number } {
    return { ...this.transport.getStats(), collapsed: this.collapsed };
  }

  private send(
    body: Pick<FaroEvent, 'exception' | 'message'>,
    ctx: CaptureContext & { level: Level },
  ): string | undefined {
    const rate = this.options.sampleRate ?? 1;
    if (rate < 1 && Math.random() >= rate) return undefined;
    if (this.isLooping(body)) return undefined;

    let event: FaroEvent = {
      v: 1,
      eventId: uuid4(),
      timestamp: new Date().toISOString(),
      platform: this.hooks.platform,
      level: ctx.level,
      ...body,
      sdk: this.hooks.sdk,
    };
    if (this.options.release) event.release = this.options.release;
    if (this.options.environment) event.environment = this.options.environment;
    if (ctx.fingerprint && ctx.fingerprint.length > 0)
      event.fingerprint = ctx.fingerprint.map(String);
    const tags = { ...this.tags, ...ctx.tags };
    if (Object.keys(tags).length > 0) event.tags = tags;
    if (ctx.extra) event.extra = JSON.parse(safeJson(ctx.extra)) as Record<string, unknown>;
    if (this.user) event.user = this.user;
    if (this.breadcrumbs.length > 0) event.breadcrumbs = [...this.breadcrumbs];
    const context = this.hooks.context();
    if (context) event.context = context;

    if (this.options.beforeSend) {
      let edited: FaroEvent | null;
      try {
        edited = this.options.beforeSend(event);
      } catch (err) {
        this.debug('beforeSend', `faro: beforeSend threw, event dropped: ${String(err)}`);
        return undefined;
      }
      if (!edited) return undefined;
      event = edited;
    }
    event = normalizeEvent(this.scrubber.event(event));
    if (this.options.enabled !== false) this.transport.enqueue(event);
    return event.eventId;
  }

  /** Collapse an error that repeats more than GUARD_MAX times per window (e.g. in a render loop). */
  private isLooping(body: Pick<FaroEvent, 'exception' | 'message'>): boolean {
    const top = body.exception?.stack[0];
    const key = `${body.exception?.type ?? ''}|${body.exception?.message ?? body.message ?? ''}|${top?.file ?? ''}:${String(top?.line ?? '')}`;
    const now = Date.now();
    const g = this.guard.get(key);
    if (!g || now - g.since > GUARD_WINDOW_MS) {
      if (this.guard.size > 500) this.guard.clear();
      this.guard.set(key, { count: 1, since: now });
      return false;
    }
    g.count++;
    if (g.count > GUARD_MAX) {
      this.collapsed++;
      return true;
    }
    return false;
  }

  private safely<T>(where: string, fn: () => T): T | undefined {
    try {
      return fn();
    } catch (err) {
      this.debug(where, `faro: internal error in ${where}: ${String(err)}`);
      return undefined;
    }
  }

  private debug(kind: string, message: string): void {
    if (!this.options.debug || this.warned.has(kind)) return;
    this.warned.add(kind);
    try {
      // eslint-disable-next-line no-console
      console.warn(message);
    } catch {
      /* ignore */
    }
  }
}

function safeJson(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return (
      JSON.stringify(value, (_k, v: unknown) => {
        if (typeof v === 'bigint') return `${v.toString()}n`;
        if (typeof v === 'function' || typeof v === 'symbol') return undefined;
        if (typeof v === 'object' && v !== null) {
          if (seen.has(v)) return '[Circular]';
          seen.add(v);
        }
        return v;
      }) ?? '{}'
    );
  } catch {
    return '{"_faroUnserializable":true}';
  }
}
