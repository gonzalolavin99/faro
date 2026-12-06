/**
 * Lightweight entry for SDKs: normalization, scrubbing, limits and types, without the Zod
 * schema (keeps browser bundles small; SDK events are built correct by construction).
 */
export { LIMITS, TRUNCATION_MARK } from './limits.js';
export { normalizeEvent, truncateFrames } from './normalize.js';
export {
  DEFAULT_SCRUB_KEYS,
  REDACTED,
  createScrubber,
  scrub,
  type ScrubOptions,
  type Scrubber,
} from './scrub.js';
export { truncate, utf8ByteLength } from './util.js';
export type { Breadcrumb, ExceptionInfo, FaroEvent, Frame, Level, Platform } from './schema.js';
