import { normalizeMessage } from './normalize-message.js';
import { normalizeFrame, type NormalizeOptions, type NormalizedFrame } from './normalize-frame.js';
import { parseStack } from './parse-stack.js';
import { sha256Hex } from './sha256.js';
import type { Frame } from './types.js';

export const FINGERPRINT_VERSION = 1;
export const DEFAULT_TOKEN = '{{ default }}';

export type FingerprintRule = 'custom' | 'in-app-frames' | 'message' | 'any-frames' | 'type';

/** The subset of an event the fingerprint depends on. */
export interface FingerprintInput {
  exception?:
    | { type: string; message: string; stack: readonly Frame[]; rawStack?: string | undefined }
    | undefined;
  message?: string | undefined;
  fingerprint?: readonly string[] | undefined;
}

export interface FingerprintOptions extends NormalizeOptions {
  /** How many top frames identify an issue. Default 5. */
  frameCount?: number;
}

export interface Fingerprint {
  /** 32 hex chars: first 128 bits of SHA-256 of `input`. */
  hash: string;
  /** Canonical, human-readable string that was hashed (stored for debugging). */
  input: string;
  rule: FingerprintRule;
  version: typeof FINGERPRINT_VERSION;
}

const SEP = '|';
const MESSAGE_EVENT_TYPE = '<message>';

const escapePart = (s: string): string => s.replace(/[\\|]/g, (c) => `\\${c}`);

function frameKey(f: NormalizedFrame): string | undefined {
  const where = f.module ?? f.file;
  if (where === undefined && f.function === undefined) return undefined;
  return `${where ?? '?'}:${f.function ?? '?'}`;
}

function frames(input: FingerprintInput, options: FingerprintOptions): NormalizedFrame[] {
  const ex = input.exception;
  if (!ex) return [];
  const raw = ex.stack.length > 0 ? ex.stack : ex.rawStack ? parseStack(ex.rawStack).frames : [];
  return raw.map((f) => normalizeFrame(f, options));
}

function canonicalDefault(
  input: FingerprintInput,
  options: FingerprintOptions,
): {
  rule: Exclude<FingerprintRule, 'custom'>;
  parts: string[];
} {
  const n = options.frameCount ?? 5;
  const type = input.exception?.type ?? MESSAGE_EVENT_TYPE;
  const all = frames(input, options);

  const inApp = all
    .filter((f) => f.inApp)
    .map(frameKey)
    .filter((k) => k !== undefined);
  if (inApp.length > 0) return { rule: 'in-app-frames', parts: [type, ...inApp.slice(0, n)] };

  const message = normalizeMessage(input.exception?.message ?? input.message ?? '');
  if (message !== '') return { rule: 'message', parts: [type, message] };

  const any = all.map(frameKey).filter((k) => k !== undefined);
  if (any.length > 0) return { rule: 'any-frames', parts: [type, ...any.slice(0, n)] };

  return { rule: 'type', parts: [type] };
}

/**
 * Fingerprint algorithm v1 (docs/GROUPING.md):
 * 1. custom `fingerprint` parts (`{{ default }}` expands to the default fingerprint input);
 * 2. exception type + top N in-app frames (file/module + function, no line numbers);
 * 3. exception type + normalized message;
 * 4. exception type + top N frames of any kind;
 * 5. exception type alone.
 */
export function computeFingerprint(
  input: FingerprintInput,
  options: FingerprintOptions = {},
): Fingerprint {
  let rule: FingerprintRule;
  let canonical: string;
  const custom = input.fingerprint?.filter((p) => p !== '');
  if (custom && custom.length > 0) {
    rule = 'custom';
    const parts = custom.map((p) => {
      if (p !== DEFAULT_TOKEN) return escapePart(p);
      const d = canonicalDefault(input, options);
      return `${d.rule}(${d.parts.map(escapePart).join(SEP)})`;
    });
    canonical = [`v${FINGERPRINT_VERSION}`, rule, ...parts].join(SEP);
  } else {
    const d = canonicalDefault(input, options);
    rule = d.rule;
    canonical = [`v${FINGERPRINT_VERSION}`, rule, ...d.parts.map(escapePart)].join(SEP);
  }
  return {
    hash: sha256Hex(canonical).slice(0, 32),
    input: canonical,
    rule,
    version: FINGERPRINT_VERSION,
  };
}

/** Title and culprit shown in issue lists. */
export function describeIssue(
  input: FingerprintInput,
  options: NormalizeOptions = {},
): { title: string; culprit?: string } {
  const ex = input.exception;
  const text = (ex?.message ?? input.message ?? '').split('\n', 1)[0] ?? '';
  const title = ex ? (text ? `${ex.type}: ${text}` : ex.type) : text || '(empty message)';
  const all = frames(input, options);
  const top = all.find((f) => f.inApp) ?? all[0];
  const result: { title: string; culprit?: string } = { title: title.slice(0, 200) };
  if (top && (top.file ?? top.function)) {
    result.culprit =
      top.function && top.file ? `${top.function} (${top.file})` : (top.function ?? top.file ?? '');
  }
  return result;
}
