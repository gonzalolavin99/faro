import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BatchTransport, type FaroEvent, type SendResult } from '@faro/sdk-core';

let n = 0;
const ev = (): FaroEvent => ({
  v: 1,
  eventId: `00000000-0000-4000-8000-${String(n++).padStart(12, '0')}`,
  timestamp: '2026-12-06T00:00:00.000Z',
  platform: 'node',
  level: 'error',
  message: 'x',
  sdk: { name: 't', version: '0' },
});

function fakeSender(responses: (SendResult | Error)[]) {
  const calls: { events: FaroEvent[]; headers: Record<string, string> }[] = [];
  const send = vi.fn((body: string, headers: Record<string, string>) => {
    calls.push({ events: JSON.parse(body) as FaroEvent[], headers });
    const r = responses.shift() ?? { status: 202 };
    return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
  });
  return { send, calls };
}

describe('BatchTransport', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('batches up to 10 events and sends immediately when full', async () => {
    const { send, calls } = fakeSender([]);
    const t = new BatchTransport({ send });
    for (let i = 0; i < 12; i++) t.enqueue(ev());
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.map((c) => c.events.length)).toEqual([10]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls.map((c) => c.events.length)).toEqual([10, 2]);
  });

  it('waits for the flush interval for small batches', async () => {
    const { calls, send } = fakeSender([]);
    const t = new BatchTransport({ send });
    t.enqueue(ev());
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(1);
  });

  it('retries 5xx and network errors with backoff, then succeeds', async () => {
    const { calls, send } = fakeSender([{ status: 503 }, new Error('ECONNRESET'), { status: 202 }]);
    const t = new BatchTransport({ send, baseBackoffMs: 1_000 });
    t.enqueue(ev());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000); // backoff 500..1000 ms
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2_000); // backoff 1000..2000 ms
    expect(calls).toHaveLength(3);
    expect(t.getStats()).toEqual({ sent: 1, dropped: 0, buffered: 0 });
  });

  it('honours Retry-After on 429', async () => {
    const { calls, send } = fakeSender([{ status: 429, retryAfterS: 30 }, { status: 202 }]);
    const t = new BatchTransport({ send });
    t.enqueue(ev());
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(2);
  });

  it('drops batches the server rejects permanently', async () => {
    const { send } = fakeSender([{ status: 400 }]);
    const t = new BatchTransport({ send });
    t.enqueue(ev());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.getStats()).toEqual({ sent: 0, dropped: 1, buffered: 0 });
  });

  it('gives up after maxRetries', async () => {
    const { calls, send } = fakeSender(Array.from({ length: 10 }, () => ({ status: 500 })));
    const t = new BatchTransport({ send, maxRetries: 2, baseBackoffMs: 10 });
    t.enqueue(ev());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(3);
    expect(t.getStats().dropped).toBe(1);
  });

  it('bounds the buffer, drops the oldest and reports drops to the server', async () => {
    const { calls, send } = fakeSender([{ status: 500 }]);
    const t = new BatchTransport({ send, maxBuffer: 5, maxBatch: 10, baseBackoffMs: 100 });
    const events = Array.from({ length: 8 }, ev);
    for (const e of events) t.enqueue(e);
    expect(t.getStats()).toMatchObject({ dropped: 3, buffered: 5 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls[0]?.events.map((e) => e.eventId)).toEqual(events.slice(3).map((e) => e.eventId));
    expect(calls[0]?.headers['x-faro-dropped']).toBe('3');
  });

  it('ignores duplicate event ids', async () => {
    const { calls, send } = fakeSender([]);
    const t = new BatchTransport({ send });
    const e = ev();
    t.enqueue(e);
    t.enqueue(e);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls[0]?.events).toHaveLength(1);
  });

  it('flush sends immediately and resolves true when drained, false on timeout', async () => {
    const { calls, send } = fakeSender([]);
    const t = new BatchTransport({ send });
    t.enqueue(ev());
    const p = t.flush(1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    await expect(p).resolves.toBe(true);

    const never = new BatchTransport({ send: () => new Promise(() => undefined) });
    never.enqueue(ev());
    const q = never.flush(500);
    await vi.advanceTimersByTimeAsync(500);
    await expect(q).resolves.toBe(false);
  });
});
