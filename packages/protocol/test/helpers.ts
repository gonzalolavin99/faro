import type { FaroEvent } from '@faro/protocol';

export function baseEvent(overrides: Partial<FaroEvent> = {}): FaroEvent {
  return {
    v: 1,
    eventId: '8f1c2b8e-4c1a-4f7e-9a51-0d7c3a1b2c3d',
    timestamp: '2026-12-06T10:15:30.000Z',
    platform: 'node',
    level: 'error',
    exception: { type: 'Error', message: 'boom', stack: [] },
    sdk: { name: 'test', version: '0.0.0' },
    ...overrides,
  };
}
