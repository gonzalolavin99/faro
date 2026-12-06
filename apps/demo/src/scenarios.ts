/** Bugs on purpose. Each scenario throws (or reports) a different, realistic error. */

interface User {
  id: string;
  profile?: { email: string };
}

const users = new Map<string, User>([['u1', { id: 'u1' }]]);

export function readUserEmail(id: string): string {
  const user = users.get(id) as User;
  // Bug: profile is optional.
  return (user.profile as { email: string }).email;
}

export function allocateSlots(count: number): unknown[] {
  return new Array(count); // RangeError for negative counts
}

export class PaymentDeclinedError extends Error {
  override name = 'PaymentDeclinedError';
}

export function chargeCard(amount: number): never {
  const gateway = new Error(`gateway timeout after ${String(amount * 10)}ms`);
  throw new PaymentDeclinedError(`payment of ${String(amount)} declined`, { cause: gateway });
}

export function parseConfig(text: string): unknown {
  return JSON.parse(text);
}

export const scenarios = {
  type: () => readUserEmail('u1'),
  range: () => allocateSlots(-1),
  payment: () => chargeCard(42),
  json: () => parseConfig('{ not json'),
} as const;

export type ScenarioName = keyof typeof scenarios;
