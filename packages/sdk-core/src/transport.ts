import type { FaroEvent } from '@faro/protocol/sdk';

export interface SendResult {
  status: number;
  /** Seconds from a `Retry-After` header, if any. */
  retryAfterS?: number;
}

/** Platform hook: POST a JSON body (the platform may compress it). Rejects on network errors. */
export type Sender = (body: string, headers: Record<string, string>) => Promise<SendResult>;

export interface TransportOptions {
  send: Sender;
  maxBatch?: number;
  flushIntervalMs?: number;
  maxBuffer?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  onDebug?: (message: string) => void;
}

export interface TransportStats {
  sent: number;
  dropped: number;
  buffered: number;
}

/**
 * Batched transport: up to `maxBatch` events or `flushIntervalMs`, bounded buffer (drops oldest),
 * retries on 429/5xx/network errors with exponential backoff + jitter (honouring Retry-After),
 * and drops batches the server rejects permanently (other 4xx). Never throws.
 */
export class BatchTransport {
  private buffer: FaroEvent[] = [];
  private readonly seen = new Set<string>();
  private readonly o: Required<Omit<TransportOptions, 'onDebug'>> &
    Pick<TransportOptions, 'onDebug'>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private retryAt = 0;
  private attempt = 0;
  private droppedSinceReport = 0;
  private readonly stats: TransportStats = { sent: 0, dropped: 0, buffered: 0 };
  private idleWaiters: (() => void)[] = [];

  constructor(options: TransportOptions) {
    this.o = {
      maxBatch: 10,
      flushIntervalMs: 2_000,
      maxBuffer: 100,
      maxRetries: 5,
      baseBackoffMs: 1_000,
      maxBackoffMs: 60_000,
      ...options,
    };
  }

  /**
   * Remove and return everything buffered (page unload: the caller sends it with sendBeacon).
   * Events of a batch already in flight are not included.
   */
  takeAll(): FaroEvent[] {
    const start = this.inFlight ? Math.min(this.o.maxBatch, this.buffer.length) : 0;
    return this.buffer.splice(start);
  }

  getStats(): TransportStats {
    return { ...this.stats, buffered: this.buffer.length };
  }

  enqueue(event: FaroEvent): void {
    if (this.seen.has(event.eventId)) return;
    this.remember(event.eventId);
    this.buffer.push(event);
    while (this.buffer.length > this.o.maxBuffer) {
      this.buffer.shift();
      this.drop(1);
    }
    if (this.buffer.length >= this.o.maxBatch) this.schedule(0);
    else this.schedule(this.o.flushIntervalMs);
  }

  /** Send everything buffered. Resolves true if the buffer drained before `timeoutMs`. */
  async flush(timeoutMs = 2_000): Promise<boolean> {
    this.retryAt = 0;
    this.schedule(0);
    if (this.isIdle()) return true;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        resolve(false);
      }, timeoutMs);
      this.idleWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private isIdle(): boolean {
    return this.buffer.length === 0 && this.inFlight === undefined;
  }

  private remember(id: string): void {
    this.seen.add(id);
    if (this.seen.size > 1_000) {
      const first = this.seen.values().next().value;
      if (first !== undefined) this.seen.delete(first);
    }
  }

  private drop(n: number): void {
    this.stats.dropped += n;
    this.droppedSinceReport += n;
  }

  private schedule(delayMs: number): void {
    if (this.inFlight) return; // the running send reschedules itself
    const wait = Math.max(delayMs, this.retryAt - Date.now());
    if (this.timer !== undefined) {
      if (wait > 0) return; // keep the earlier timer
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.inFlight = this.sendNext().finally(() => {
        this.inFlight = undefined;
        if (this.buffer.length > 0) {
          // After a failure the wait comes from retryAt (backoff); otherwise batch as usual.
          const full = this.buffer.length >= this.o.maxBatch;
          this.schedule(this.retryAt > Date.now() || full ? 0 : this.o.flushIntervalMs);
        } else this.notifyIdle();
      });
    }, wait);
    // Never keep a Node process alive just for telemetry.
    (this.timer as { unref?: () => void }).unref?.();
  }

  private notifyIdle(): void {
    if (!this.isIdle()) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const w of waiters) w();
  }

  private async sendNext(): Promise<void> {
    const batch = this.buffer.slice(0, this.o.maxBatch);
    if (batch.length === 0) return;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.droppedSinceReport > 0) headers['x-faro-dropped'] = String(this.droppedSinceReport);
    let result: SendResult | undefined;
    try {
      result = await this.o.send(JSON.stringify(batch), headers);
    } catch (err) {
      this.o.onDebug?.(`faro: send failed: ${String(err)}`);
    }
    const status = result?.status ?? 0;
    const retryable = status === 0 || status === 429 || status >= 500;
    if (!retryable) {
      this.buffer.splice(0, batch.length);
      this.attempt = 0;
      this.retryAt = 0;
      if (status >= 200 && status < 300) {
        this.stats.sent += batch.length;
        this.droppedSinceReport = 0;
      } else {
        this.drop(batch.length);
        this.o.onDebug?.(`faro: server rejected ${batch.length} event(s) with ${status}`);
      }
      return;
    }
    this.attempt++;
    if (this.attempt > this.o.maxRetries) {
      this.buffer.splice(0, batch.length);
      this.drop(batch.length);
      this.attempt = 0;
      this.retryAt = 0;
      this.o.onDebug?.(`faro: giving up on ${batch.length} event(s) after retries`);
      return;
    }
    const backoff = Math.min(this.o.maxBackoffMs, this.o.baseBackoffMs * 2 ** (this.attempt - 1));
    const jittered = backoff / 2 + Math.random() * (backoff / 2);
    const delay = result?.retryAfterS !== undefined ? result.retryAfterS * 1_000 : jittered;
    this.retryAt = Date.now() + delay;
  }
}
