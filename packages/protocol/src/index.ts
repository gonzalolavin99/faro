export const PROTOCOL_VERSION = 1;

export { LIMITS, TRUNCATION_MARK } from './limits.js';
export {
  BREADCRUMB_CATEGORIES,
  LEVELS,
  PLATFORMS,
  breadcrumbSchema,
  contextSchema,
  eventSchema,
  exceptionSchema,
  frameSchema,
  levelSchema,
  type Breadcrumb,
  type ExceptionInfo,
  type FaroEvent,
  type Frame,
  type Level,
  type Platform,
} from './schema.js';
export { normalizeEvent, truncateFrames } from './normalize.js';
export {
  DEFAULT_SCRUB_KEYS,
  REDACTED,
  createScrubber,
  scrub,
  type ScrubOptions,
  type Scrubber,
} from './scrub.js';
export { parseEvent, parseEventBatch, type ParseResult } from './parse.js';
export { truncate, utf8ByteLength } from './util.js';
