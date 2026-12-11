import type { AlertConditions, AlertTrigger, IssueLevel } from '../db/schema.js';

const LEVEL_RANK: Record<IssueLevel, number> = { info: 0, warning: 1, error: 2, fatal: 3 };

export interface RuleRow {
  id: string;
  project_id: string;
  name: string;
  trigger: AlertTrigger;
  conditions: AlertConditions;
  throttle_minutes: number;
}

/** Does an event (environment, level) pass the rule's filters? */
export function matchesFilters(
  c: AlertConditions,
  e: { environment: string | null; level: IssueLevel },
): boolean {
  if (c.environment !== undefined && c.environment !== e.environment) return false;
  if (c.minLevel !== undefined && LEVEL_RANK[e.level] < LEVEL_RANK[c.minLevel]) return false;
  return true;
}

/**
 * Spike test (PLAN §7.5): at least `count` events in the window, and at least `factor` times
 * the issue's usual rate for a window of that length. The usual rate comes from the 24 hours
 * before, excluding the window itself, so the spike does not raise its own baseline.
 */
export function isSpike(
  spike: { count: number; windowMinutes: number; factor: number },
  inWindow: number,
  last24h: number,
): { spike: boolean; baselinePerWindow: number } {
  const before = Math.max(0, last24h - inWindow);
  const minutesBefore = Math.max(1, 24 * 60 - spike.windowMinutes);
  const baselinePerWindow = (before / minutesBefore) * spike.windowMinutes;
  return {
    spike: inWindow >= spike.count && inWindow >= spike.factor * baselinePerWindow,
    baselinePerWindow: Math.round(baselinePerWindow * 100) / 100,
  };
}
