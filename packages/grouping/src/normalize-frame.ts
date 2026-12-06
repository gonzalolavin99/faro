import type { Frame } from './types.js';

export interface NormalizeOptions {
  /**
   * Absolute project roots to strip from file paths (e.g. `/srv/app`, `C:\\app`).
   * Paths outside every root are kept as-is (after separator normalization).
   */
  roots?: readonly string[];
}

const URL_ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i;
const QUERY_OR_HASH = /[?#].*$/;
// app.3f9a1c.js · app-3f9a1c2b.js · chunk-ABCD1234.mjs · main.a1b2c3d4e5f6.min.js
const HASH_SEGMENT = /[.-](?=[0-9a-z]*\d)(?=[0-9a-z]*[a-z])[0-9a-z]{6,32}(?=\.)/gi;
const HASH_SEGMENT_UPPER = /[.-][0-9A-Z]{8}(?=\.)/g;
const NODE_MODULES = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/;

/** Normalize a frame's file into a stable, release-independent path. */
export function normalizeFile(file: string, options: NormalizeOptions = {}): string {
  let f = file.trim();
  if (f.startsWith('webpack://')) {
    // webpack:///./src/a.js · webpack://my-app/./src/a.js → src/a.js
    f = f.slice('webpack://'.length).replace(/^[^/]*\//, '');
  } else if (/^file:\/\//i.test(f)) {
    f = safeDecode(f.replace(/^file:\/\/(localhost)?/i, ''));
    if (/^\/[a-z]:\//i.test(f)) f = f.slice(1); // file:///C:/x → C:/x
  } else if (/^https?:\/\//i.test(f)) {
    f = f.replace(URL_ORIGIN, '');
  }
  f = f.replace(QUERY_OR_HASH, '');
  f = f.replace(/\\/g, '/');

  for (const root of options.roots ?? []) {
    const r = root.replace(/\\/g, '/').replace(/\/+$/, '');
    if (r !== '' && (f === r || f.startsWith(`${r}/`))) {
      f = f.slice(r.length);
      break;
    }
  }
  f = f.replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  // Drop everything before node_modules: install location is not part of identity.
  const nm = NODE_MODULES.exec(f);
  if (nm && nm.index > 0) f = f.slice(f.indexOf('node_modules/'));

  // Cache-busting hashes in the basename only.
  const slash = f.lastIndexOf('/');
  const dir = f.slice(0, slash + 1);
  const base = f
    .slice(slash + 1)
    .replace(HASH_SEGMENT_UPPER, '')
    .replace(HASH_SEGMENT, '');
  return dir + base;
}

const RECEIVER_PREFIX = /^(?:Object|Module|exports|module\.exports|Function|Proxy)\./;
const ANONYMOUS = /^(?:<anonymous>|anonymous|Anonymous function|\?|<unknown>)$/;

/** Normalize a function name: strip async/new markers, aliases, receivers and anonymous placeholders. */
export function normalizeFunction(fn: string | undefined): string | undefined {
  if (fn === undefined) return undefined;
  let f = fn.trim();
  f = f.replace(/^async\*/, ''); // firefox async marker
  f = f.replace(/^(?:async|new)\s+/, '');
  f = f.replace(/\s*\[as [^\]]+\]$/, ''); // V8 alias
  f = f.replace(/(?:\/<)+$/, ''); // firefox nested anonymous: load/< → load
  f = f.replace(/\/<\//g, '.');
  f = f.replace(RECEIVER_PREFIX, '');
  f = f.replace(/\.<anonymous>$/, '');
  if (f === '' || ANONYMOUS.test(f) || f === 'global code' || f === 'module code' || f === 'eval') {
    return undefined;
  }
  return f;
}

/** True when a frame belongs to the app rather than a dependency or the runtime. */
export function isInApp(file: string | undefined): boolean {
  if (file === undefined || file === '') return false;
  if (/(^|\/)node_modules\//.test(file)) return false;
  if (/^(node|internal|bun|deno):/.test(file) || file.startsWith('internal/')) return false;
  if (file === '[native code]' || file === '<anonymous>') return false;
  if (/^(chrome|moz|safari|webkit)-extension:\/\//.test(file)) return false;
  return true;
}

/**
 * Normalized frame used as fingerprint input. Line and column are intentionally dropped:
 * they change between releases for the same bug.
 */
export interface NormalizedFrame {
  file?: string;
  function?: string;
  module?: string;
  inApp: boolean;
}

export function normalizeFrame(frame: Frame, options: NormalizeOptions = {}): NormalizedFrame {
  const file = frame.file === undefined ? undefined : normalizeFile(frame.file, options);
  const out: NormalizedFrame = {
    inApp: frame.inApp ?? isInApp(file ?? frame.file),
  };
  if (file !== undefined && file !== '') out.file = file;
  const fn = normalizeFunction(frame.function);
  if (fn !== undefined) out.function = fn;
  if (frame.module !== undefined && frame.module !== '') out.module = frame.module;
  return out;
}

function safeDecode(s: string): string {
  try {
    return decodeURI(s);
  } catch {
    return s;
  }
}
