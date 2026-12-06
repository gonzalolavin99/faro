import { parseStack, type Frame } from '@faro/grouping';
import { LIMITS, type ExceptionInfo } from '@faro/protocol/sdk';

const PREVIEW_MAX = 500;

/** A bounded, never-throwing string preview of any value. */
export function safePreview(value: unknown): string {
  try {
    if (typeof value === 'string') return value.slice(0, PREVIEW_MAX);
    if (value === undefined) return 'undefined';
    if (typeof value === 'symbol' || typeof value === 'bigint' || typeof value === 'function') {
      return String(value).slice(0, PREVIEW_MAX);
    }
    const seen = new WeakSet<object>();
    const json = JSON.stringify(value, (_k, v: unknown) => {
      if (typeof v === 'bigint') return `${v.toString()}n`;
      if (typeof v === 'object' && v !== null) {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      return v;
    });
    return (json ?? String(value)).slice(0, PREVIEW_MAX);
  } catch {
    return '[unserializable value]';
  }
}

function readString(obj: object, key: string): string | undefined {
  try {
    const v = (obj as Record<string, unknown>)[key];
    return typeof v === 'string' ? v : undefined;
  } catch {
    return undefined; // throwing getters, proxies
  }
}

function isErrorLike(v: unknown): v is object {
  if (typeof v !== 'object' || v === null) return false;
  try {
    return (
      v instanceof Error ||
      (readString(v, 'message') !== undefined && readString(v, 'stack') !== undefined)
    );
  } catch {
    return false;
  }
}

/**
 * Convert anything thrown into an `ExceptionInfo`. Errors keep their type, message, parsed stack
 * and `cause` chain (bounded); other values become `NonError` with a safe preview.
 */
export function toException(
  thrown: unknown,
  markInApp: (frame: Frame) => boolean,
  depth = 0,
): ExceptionInfo {
  if (!isErrorLike(thrown)) {
    return { type: 'NonError', message: safePreview(thrown), stack: [] };
  }
  const rawStack = readString(thrown, 'stack');
  const parsed = rawStack ? parseStack(rawStack) : { frames: [] as Frame[] };
  const type =
    readString(thrown, 'name') ??
    parsed.type ??
    (thrown.constructor as { name?: string } | undefined)?.name ??
    'Error';
  const ex: ExceptionInfo = {
    type: type.slice(0, LIMITS.maxShortString) || 'Error',
    message: readString(thrown, 'message') ?? '',
    stack: parsed.frames.map((f) => ({ ...f, inApp: markInApp(f) })),
  };
  if (rawStack !== undefined) ex.rawStack = rawStack;
  let cause: unknown;
  try {
    cause = (thrown as { cause?: unknown }).cause;
  } catch {
    cause = undefined;
  }
  if (cause !== undefined && cause !== thrown && depth < LIMITS.maxCauseDepth) {
    ex.cause = toException(cause, markInApp, depth + 1);
  }
  return ex;
}
