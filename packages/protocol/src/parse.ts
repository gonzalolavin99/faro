import { LIMITS } from './limits.js';
import { normalizeEvent } from './normalize.js';
import { eventSchema, type FaroEvent } from './schema.js';

export type ParseResult =
  { success: true; event: FaroEvent } | { success: false; errors: string[] };

const MAX_ERRORS = 10;

/**
 * Validate unknown input as a v1 event and normalize it (truncation rules).
 * Errors are short, human-readable strings (`path: message`), at most 10.
 */
export function parseEvent(input: unknown): ParseResult {
  const result = eventSchema.safeParse(input);
  if (!result.success) {
    const errors = result.error.issues.slice(0, MAX_ERRORS).map((issue) => {
      const path = issue.path.map(String).join('.');
      return path ? `${path}: ${issue.message}` : issue.message;
    });
    return { success: false, errors };
  }
  return { success: true, event: normalizeEvent(result.data) };
}

/** Accept one event or an array of up to `LIMITS.maxEventsPerRequest` events. */
export function parseEventBatch(
  input: unknown,
): ParseResult[] | { success: false; errors: string[] } {
  const items = Array.isArray(input) ? input : [input];
  if (items.length === 0) return { success: false, errors: ['batch is empty'] };
  if (items.length > LIMITS.maxEventsPerRequest) {
    return {
      success: false,
      errors: [`batch has ${items.length} events, max is ${LIMITS.maxEventsPerRequest}`],
    };
  }
  return items.map(parseEvent);
}
