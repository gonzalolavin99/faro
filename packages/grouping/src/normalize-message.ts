/**
 * Replace the variable parts of an error message with placeholders so that
 * `User 123 not found` and `User 456 not found` group together.
 * Order matters: more specific patterns run first.
 */
const RULES: readonly (readonly [RegExp, string])[] = [
  [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<email>'],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>()]+/gi, '<url>'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>'],
  [
    /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g,
    '<date>',
  ],
  [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<ip>'],
  [/\b0x[0-9a-f]+\b/gi, '<hex>'],
  // Hex/base62-ish ids: long tokens mixing letters and digits (mongo ids, hashes, request ids).
  [/\b(?=[0-9a-z_-]*\d)(?=[0-9a-z_-]*[a-z])[0-9a-z_-]{12,}\b/gi, '<id>'],
  [/(["'`])(?:(?!\1)[^\\\n]|\\.){0,200}\1/g, '<str>'],
  // Numbers, including ones glued to a unit (`30s`, `512MB`), but not inside words (`HTTP2`, `utf8`).
  [/(?<![\w<.])-?\d+(?:[.,]\d+)?(?![\d>])/g, '<num>'],
];

const MAX_INPUT = 1_024;

export function normalizeMessage(message: string): string {
  let m = message.length > MAX_INPUT ? message.slice(0, MAX_INPUT) : message;
  for (const [pattern, replacement] of RULES) m = m.replace(pattern, replacement);
  return m.replace(/\s+/g, ' ').trim();
}
