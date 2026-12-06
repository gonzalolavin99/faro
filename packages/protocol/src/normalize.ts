import { LIMITS } from './limits.js';
import type { ExceptionInfo, FaroEvent, Frame } from './schema.js';
import { truncate, utf8ByteLength } from './util.js';

const TAG_KEY = /^[a-zA-Z0-9_.:-]+$/;

/** Keep the first and last half of an over-long stack: the top locates the bug, the bottom the entry point. */
export function truncateFrames(frames: readonly Frame[], max: number = LIMITS.maxFrames): Frame[] {
  if (frames.length <= max) return [...frames];
  const head = Math.ceil(max / 2);
  const tail = max - head;
  return [...frames.slice(0, head), ...frames.slice(frames.length - tail)];
}

function normalizeException(ex: ExceptionInfo, depth: number): ExceptionInfo {
  const out: ExceptionInfo = {
    type: ex.type,
    message: truncate(ex.message, LIMITS.maxMessageLength),
    stack: truncateFrames(ex.stack),
  };
  if (ex.rawStack !== undefined) out.rawStack = truncate(ex.rawStack, LIMITS.maxMessageLength * 4);
  if (ex.cause !== undefined && depth < LIMITS.maxCauseDepth) {
    out.cause = normalizeException(ex.cause, depth + 1);
  }
  return out;
}

function normalizeTags(tags: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  let n = 0;
  for (const [key, value] of Object.entries(tags)) {
    if (n >= LIMITS.maxTags) break;
    if (key.length === 0 || key.length > LIMITS.maxTagKeyLength || !TAG_KEY.test(key)) continue;
    out[key] = truncate(value, LIMITS.maxTagValueLength);
    n++;
  }
  return out;
}

/**
 * Apply the documented truncation rules to a schema-valid event. Pure and idempotent:
 * `normalizeEvent(normalizeEvent(e))` deep-equals `normalizeEvent(e)`.
 * Shared by SDKs (before sending) and the server (after validation).
 */
export function normalizeEvent(event: FaroEvent): FaroEvent {
  const out: FaroEvent = { ...event };
  if (event.exception) out.exception = normalizeException(event.exception, 0);
  if (event.message !== undefined) out.message = truncate(event.message, LIMITS.maxMessageLength);
  if (event.breadcrumbs) {
    out.breadcrumbs = event.breadcrumbs.slice(-LIMITS.maxBreadcrumbs).map((b) => {
      if (b.message === undefined) return b;
      return { ...b, message: truncate(b.message, LIMITS.maxMessageLength / 8) };
    });
  }
  if (event.tags) out.tags = normalizeTags(event.tags);
  if (event.extra) {
    let size: number | undefined;
    try {
      size = utf8ByteLength(JSON.stringify(event.extra));
    } catch {
      size = undefined; // not serializable (cycle, BigInt…)
    }
    if (size === undefined) out.extra = { _faroTruncated: true };
    else if (size > LIMITS.maxExtraBytes) out.extra = { _faroTruncated: true, originalBytes: size };
  }
  return out;
}
