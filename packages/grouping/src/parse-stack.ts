import type { Frame, ParsedStack } from './types.js';

/** Max lines inspected; stacks are truncated later anyway, this only bounds parsing cost. */
const MAX_LINES = 1_000;
const MAX_LINE_LENGTH = 4_096;

const LOC_LINE_COL = /^(.*):(\d+):(\d+)$/;
const LOC_LINE = /^(.*):(\d+)$/;
const V8_EVAL_INNER = /\(([^()]+:\d+:\d+)\)/;
const GECKO_EVAL = /^(.*?) line (\d+) > (?:eval|Function)/;
const HEADER = /^([A-Za-z_$][\w$.]*(?:Error|Exception|Warning)|[A-Z][\w$.]*): ?([\s\S]*)$/;

interface Location {
  file?: string;
  line?: number;
  column?: number;
}

function parseLocation(loc: string): Location {
  const lc = LOC_LINE_COL.exec(loc);
  if (lc) return { file: lc[1] ?? '', line: Number(lc[2]), column: Number(lc[3]) };
  const l = LOC_LINE.exec(loc);
  if (l) return { file: l[1] ?? '', line: Number(l[2]) };
  if (
    loc === 'native' ||
    loc === '<anonymous>' ||
    loc === '[native code]' ||
    /^index \d+$/.test(loc)
  ) {
    return {};
  }
  return { file: loc };
}

function frame(fn: string | undefined, loc: Location): Frame {
  const f: Frame = {};
  if (fn) f.function = fn;
  if (loc.file !== undefined && loc.file !== '') f.file = loc.file;
  if (loc.line !== undefined) f.line = loc.line;
  if (loc.column !== undefined) f.column = loc.column;
  return f;
}

/** `at fn (loc)`, `at loc`, `at async fn (loc)`, `at new C (loc)`, `at eval (eval at f (loc), <anonymous>:1:2)`. */
export function parseV8Line(line: string): Frame | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('at ')) return undefined;
  const rest = trimmed.slice(3).trim();
  if (rest === '') return undefined;

  let fn: string | undefined;
  let loc: string;
  if (rest.endsWith(')')) {
    // Find the '(' matching the final ')', scanning backwards (locations may nest parens for eval).
    let depth = 0;
    let open = -1;
    for (let i = rest.length - 1; i >= 0; i--) {
      const c = rest[i];
      if (c === ')') depth++;
      else if (c === '(') {
        depth--;
        if (depth === 0) {
          open = i;
          break;
        }
      }
    }
    if (open <= 0) {
      loc = rest;
    } else {
      fn = rest.slice(0, open).trim() || undefined;
      loc = rest.slice(open + 1, -1);
    }
  } else {
    loc = rest;
  }

  if (loc.startsWith('eval at ')) {
    const inner = V8_EVAL_INNER.exec(loc);
    return frame(fn, inner ? parseLocation(inner[1] ?? '') : {});
  }
  return frame(fn, parseLocation(loc));
}

/** `fn@loc`, `@loc`, `fn/<@loc`, `fn@file line 2 > eval:1:1`, `global code@loc`. */
export function parseGeckoLine(line: string): Frame | undefined {
  const trimmed = line.trim();
  const at = trimmed.indexOf('@');
  if (at < 0) return undefined;
  const fn = trimmed.slice(0, at).trim() || undefined;
  const loc = trimmed.slice(at + 1).trim();
  if (loc === '') return undefined;
  const ev = GECKO_EVAL.exec(loc);
  if (ev) return frame(fn, { file: ev[1] ?? '', line: Number(ev[2]) });
  const parsed = parseLocation(loc);
  // A gecko frame must at least have a line number; otherwise this is not a frame (e.g. an email).
  if (parsed.line === undefined && loc !== '[native code]') return undefined;
  return frame(fn, parsed);
}

/**
 * Parse a JavaScript stack string from V8 (Node, Chrome, Edge, Deno, Bun) or
 * SpiderMonkey/JavaScriptCore (Firefox, Safari). Never throws.
 */
export function parseStack(raw: string): ParsedStack {
  const result: ParsedStack = { frames: [] };
  if (typeof raw !== 'string' || raw === '') return result;

  const lines = raw.split(/\r?\n/, MAX_LINES);
  const header: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.length > MAX_LINE_LENGTH ? rawLine.slice(0, MAX_LINE_LENGTH) : rawLine;
    if (line.trim() === '') continue;
    const f = parseV8Line(line) ?? parseGeckoLine(line);
    if (f) {
      result.frames.push(f);
    } else if (result.frames.length === 0) {
      header.push(line);
    }
  }

  if (header.length > 0) {
    const text = header.join('\n');
    const m = HEADER.exec(text);
    if (m) {
      result.type = m[1] ?? '';
      result.message = m[2] ?? '';
    } else {
      result.message = text;
    }
  }
  return result;
}
