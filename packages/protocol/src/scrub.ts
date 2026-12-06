import type { Breadcrumb, ExceptionInfo, FaroEvent } from './schema.js';

export const REDACTED = '[redacted]';

/** Default sensitive key pattern (case-insensitive, matched anywhere in the key). */
export const DEFAULT_SCRUB_KEYS: readonly string[] = [
  'password',
  'passwd',
  'pwd',
  'token',
  'secret',
  'authorization',
  'cookie',
  'session',
  'api[_-]?key',
  'private[_-]?key',
  'credit[_-]?card',
  'rut',
  'email',
];

export interface ScrubOptions {
  /** Regex sources (case-insensitive) for sensitive keys. Replaces the defaults when given. */
  keys?: readonly string[];
  /** Extra regex sources appended to the defaults. */
  extraKeys?: readonly string[];
}

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BEARER = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9\-._~+/]{16,}=*/gi;
// key=value pairs inside URLs or free text (query strings, form bodies).
const QUERY_PAIR = /([?&;])([^=&#\s]+)=([^&#\s]*)/g;
const MAX_DEPTH = 8;

export interface Scrubber {
  isSensitiveKey(key: string): boolean;
  string(value: string): string;
  value(value: unknown, depth?: number): unknown;
  event(event: FaroEvent): FaroEvent;
}

export function createScrubber(options: ScrubOptions = {}): Scrubber {
  const sources = [...(options.keys ?? DEFAULT_SCRUB_KEYS), ...(options.extraKeys ?? [])];
  const keyPattern = sources.length > 0 ? new RegExp(sources.join('|'), 'i') : /$^/;

  const isSensitiveKey = (key: string): boolean => keyPattern.test(key);

  const scrubString = (value: string): string =>
    value
      .replace(QUERY_PAIR, (match, sep: string, key: string) =>
        isSensitiveKey(safeDecode(key)) ? `${sep}${key}=${REDACTED}` : match,
      )
      .replace(BEARER, (_m, scheme: string) => `${scheme} ${REDACTED}`)
      .replace(EMAIL, '[email]');

  const scrubValue = (value: unknown, depth = 0): unknown => {
    if (typeof value === 'string') return scrubString(value);
    if (value === null || typeof value !== 'object') return value;
    if (depth >= MAX_DEPTH) return '[max depth]';
    if (Array.isArray(value)) return value.map((v) => scrubValue(v, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSensitiveKey(k) ? REDACTED : scrubValue(v, depth + 1);
    }
    return out;
  };

  const scrubRecord = <T>(record: Record<string, T>): Record<string, T | string> => {
    const out: Record<string, T | string> = {};
    for (const [k, v] of Object.entries(record)) {
      out[k] = isSensitiveKey(k) ? REDACTED : typeof v === 'string' ? scrubString(v) : v;
    }
    return out;
  };

  const scrubException = (ex: ExceptionInfo): ExceptionInfo => {
    const out: ExceptionInfo = { ...ex, message: scrubString(ex.message) };
    if (ex.rawStack !== undefined) out.rawStack = scrubString(ex.rawStack);
    if (ex.cause !== undefined) out.cause = scrubException(ex.cause);
    return out;
  };

  const scrubBreadcrumb = (b: Breadcrumb): Breadcrumb => {
    const out: Breadcrumb = { ...b };
    if (b.message !== undefined) out.message = scrubString(b.message);
    if (b.data !== undefined) out.data = scrubRecord(b.data);
    return out;
  };

  const scrubEvent = (event: FaroEvent): FaroEvent => {
    const out: FaroEvent = { ...event };
    if (event.exception) out.exception = scrubException(event.exception);
    if (event.message !== undefined) out.message = scrubString(event.message);
    if (event.breadcrumbs) out.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb);
    if (event.tags) out.tags = scrubRecord(event.tags);
    if (event.extra) out.extra = scrubValue(event.extra) as Record<string, unknown>;
    if (event.context?.url !== undefined) {
      out.context = { ...event.context, url: scrubString(event.context.url) };
    }
    return out;
  };

  return { isSensitiveKey, string: scrubString, value: scrubValue, event: scrubEvent };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const defaultScrubber = createScrubber();

/** Scrub an event with the default key list. Pure: returns a new event. */
export function scrub(event: FaroEvent, options?: ScrubOptions): FaroEvent {
  return (options ? createScrubber(options) : defaultScrubber).event(event);
}
