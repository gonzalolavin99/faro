import { createHmac, timingSafeEqual } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { checkLiteral, guardedLookup, type SsrfPolicy } from './ssrf.js';

/** Header: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` (docs/ALERTS in API.md). */
export const SIGNATURE_HEADER = 'x-faro-signature';

export function sign(secret: string, timestampS: number, body: string): string {
  const mac = createHmac('sha256', secret)
    .update(`${String(timestampS)}.${body}`)
    .digest('hex');
  return `t=${String(timestampS)},v1=${mac}`;
}

/**
 * Reference verifier for receivers (also used by tests): rejects bad signatures and
 * timestamps older than `toleranceS` (replay protection).
 */
export function verifySignature(
  secret: string,
  header: string,
  body: string,
  nowS: number,
  toleranceS = 300,
): boolean {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
  if (!m?.[1] || !m[2]) return false;
  const t = Number(m[1]);
  if (Math.abs(nowS - t) > toleranceS) return false;
  const expected = Buffer.from(sign(secret, t, body).slice(-64), 'hex');
  return timingSafeEqual(expected, Buffer.from(m[2], 'hex'));
}

/** File names a file-sink rule may use: no paths, no hidden files. */
export const SINK_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** Append one JSON line to `<dir>/<file>` (operator-chosen directory only). */
export async function appendToSink(dir: string, file: string, line: string): Promise<void> {
  if (!SINK_FILE.test(file)) throw new Error('invalid sink file name');
  await appendFile(join(dir, file), `${line}\n`, { mode: 0o600 });
}

export interface WebhookOptions extends SsrfPolicy {
  timeoutMs: number;
  headers: Record<string, string>;
}

const MAX_RESPONSE_BYTES = 64 * 1024;

/**
 * POST a JSON body. Resolves on 2xx; rejects on any other status (redirects are not followed:
 * they could point anywhere), on timeout and on blocked addresses.
 */
export function postWebhook(url: string, body: string, o: WebhookOptions): Promise<number> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try {
      u = new URL(url);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('unsupported scheme');
      checkLiteral(u.hostname, o);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    const send = u.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(
      u,
      {
        method: 'POST',
        lookup: guardedLookup(o) as never,
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
          'user-agent': 'faro-alerts/1',
          ...o.headers,
        },
      },
      (res) => {
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) res.destroy();
        });
        res.on('error', () => undefined);
        res.on('close', () => {
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) resolve(status);
          else if (status >= 300 && status < 400) {
            reject(new Error(`HTTP ${String(status)} (redirects are not followed)`));
          } else reject(new Error(`HTTP ${String(status)}`));
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error(`timed out after ${String(o.timeoutMs)} ms`));
    }, o.timeoutMs);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.on('close', () => {
      clearTimeout(timer);
    });
    req.end(body);
  });
}
