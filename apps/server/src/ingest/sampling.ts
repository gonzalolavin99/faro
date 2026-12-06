import { createHash } from 'node:crypto';

/**
 * Deterministic sampling on the event id: retries of the same event always get the same
 * decision, so a sampled-out event is never half-stored.
 */
export function isSampledIn(eventId: string, rate: number): boolean {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  const h = createHash('sha256').update(eventId.toLowerCase()).digest();
  return h.readUInt32BE(0) / 0x1_0000_0000 < rate;
}
