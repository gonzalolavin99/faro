/** Protocol limits. Documented in docs/PROTOCOL.md; keep both in sync. */
export const LIMITS = {
  /** Max compressed request body accepted by ingest, in bytes. */
  maxRequestBytes: 1_000_000,
  /** Max size of one event serialized as JSON (uncompressed), in bytes. */
  maxEventBytes: 200_000,
  /** Max events in one ingest request. */
  maxEventsPerRequest: 10,
  /** Messages longer than this (in characters) are truncated. */
  maxMessageLength: 8_192,
  /** Stacks longer than this keep the first and last half. */
  maxFrames: 100,
  /** Only the newest breadcrumbs are kept. */
  maxBreadcrumbs: 50,
  /** Error.cause chain depth kept (the top-level exception is depth 0). */
  maxCauseDepth: 5,
  maxTags: 20,
  maxTagKeyLength: 32,
  maxTagValueLength: 200,
  /** Max size of `extra` serialized as JSON, in bytes. */
  maxExtraBytes: 16_384,
  maxFingerprintParts: 10,
  maxFingerprintPartLength: 200,
  /** Generic cap for short identifiers (release, environment, type, file names…). */
  maxShortString: 200,
  maxUrlLength: 2_048,
} as const;

export const TRUNCATION_MARK = '…';
