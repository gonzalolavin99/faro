import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendToSink, postWebhook, sign, verifySignature } from '../src/alerts/deliver.js';
import { isSpike, matchesFilters } from '../src/alerts/rules.js';
import { backoffMs, newWebhookSecret } from '../src/alerts/sender.js';
import { checkLiteral, isBlockedAddress, SsrfError } from '../src/alerts/ssrf.js';

describe('SSRF guard', () => {
  it.each([
    '127.0.0.1',
    '127.255.255.254',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    'fc12:3456::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::7f00:1',
    'not-an-ip',
  ])('blocks %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '172.32.0.1',
    '192.169.0.1',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
  ])('allows %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });

  it('checks IP literals (Node never calls lookup for them) unless exempt', () => {
    const strict = { allowPrivate: false, allowedHosts: [] };
    expect(() => {
      checkLiteral('127.0.0.1', strict);
    }).toThrow(SsrfError);
    expect(() => {
      checkLiteral('[::1]', strict);
    }).toThrow(SsrfError);
    expect(() => {
      checkLiteral('example.com', strict);
    }).not.toThrow();
    expect(() => {
      checkLiteral('127.0.0.1', { allowPrivate: false, allowedHosts: ['127.0.0.1'] });
    }).not.toThrow();
    expect(() => {
      checkLiteral('10.0.0.1', { allowPrivate: true, allowedHosts: [] });
    }).not.toThrow();
  });
});

describe('signatures', () => {
  const secret = newWebhookSecret();
  it('signs t.<body> and verifies it, rejecting tampering, other secrets and replays', () => {
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const body = '{"kind":"new_issue"}';
    const header = sign(secret, 1_700_000_000, body);
    expect(header).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/);
    expect(verifySignature(secret, header, body, 1_700_000_010)).toBe(true);
    expect(verifySignature(secret, header, body + ' ', 1_700_000_010)).toBe(false);
    expect(verifySignature(newWebhookSecret(), header, body, 1_700_000_010)).toBe(false);
    expect(verifySignature(secret, header, body, 1_700_000_000 + 301)).toBe(false);
    expect(verifySignature(secret, 'garbage', body, 1_700_000_000)).toBe(false);
  });
});

describe('rule logic', () => {
  it('filters by environment and minimum level', () => {
    expect(matchesFilters({}, { environment: null, level: 'info' })).toBe(true);
    expect(matchesFilters({ environment: 'prod' }, { environment: 'prod', level: 'info' })).toBe(
      true,
    );
    expect(matchesFilters({ environment: 'prod' }, { environment: null, level: 'info' })).toBe(
      false,
    );
    expect(matchesFilters({ minLevel: 'error' }, { environment: null, level: 'fatal' })).toBe(true);
    expect(matchesFilters({ minLevel: 'error' }, { environment: null, level: 'warning' })).toBe(
      false,
    );
  });

  it('detects spikes against the rate of the 24 h before the window', () => {
    const rule = { count: 50, windowMinutes: 10, factor: 3 };
    // Quiet issue: 20 events/day before; 60 in 10 min → spike.
    expect(isSpike(rule, 60, 80)).toMatchObject({ spike: true });
    // Busy issue: 30 per 10 min usually (≈4300/day); 60 is only 2× → no spike.
    expect(isSpike(rule, 60, 60 + 30 * 143)).toMatchObject({ spike: false });
    // Below the absolute count → no spike, even from zero.
    expect(isSpike(rule, 49, 49)).toMatchObject({ spike: false, baselinePerWindow: 0 });
    // The window's own events do not raise the baseline.
    expect(isSpike(rule, 500, 500).spike).toBe(true);
  });

  it('backs off exponentially up to an hour', () => {
    expect([1, 2, 3, 4].map(backoffMs)).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect(backoffMs(20)).toBe(3_600_000);
  });
});

describe('webhook delivery', () => {
  let server: Server;
  let base: string;
  const received: { req: IncomingMessage; body: string }[] = [];
  let respond: (req: IncomingMessage, res: ServerResponse) => void;
  const allow = {
    allowPrivate: false,
    allowedHosts: ['127.0.0.1', 'localhost'],
    timeoutMs: 2000,
    headers: {},
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        received.push({ req, body });
        respond(req, res);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  it('POSTs JSON with the given headers and resolves on 2xx', async () => {
    respond = (_req, res) => res.writeHead(204).end();
    const body = JSON.stringify({ hello: 'world' });
    await expect(
      postWebhook(`${base}/hook`, body, { ...allow, headers: { 'x-faro-event': 'test' } }),
    ).resolves.toBe(204);
    const last = received.at(-1)!;
    expect(last.req.method).toBe('POST');
    expect(last.req.url).toBe('/hook');
    expect(last.req.headers['content-type']).toBe('application/json');
    expect(last.req.headers['x-faro-event']).toBe('test');
    expect(last.body).toBe(body);
  });

  it('rejects non-2xx and does not follow redirects', async () => {
    respond = (_req, res) => res.writeHead(500).end('nope');
    await expect(postWebhook(base, '{}', allow)).rejects.toThrow('HTTP 500');
    respond = (_req, res) => res.writeHead(302, { location: 'http://169.254.169.254/' }).end();
    const before = received.length;
    await expect(postWebhook(base, '{}', allow)).rejects.toThrow(/redirects are not followed/);
    expect(received.length).toBe(before + 1);
  });

  it('times out on a server that never answers', async () => {
    respond = () => undefined; // hang
    await expect(postWebhook(base, '{}', { ...allow, timeoutMs: 200 })).rejects.toThrow(
      /timed out/,
    );
  });

  it('blocks private targets by literal and by DNS name unless allowed', async () => {
    const strict = { allowPrivate: false, allowedHosts: [], timeoutMs: 2000, headers: {} };
    const port = new URL(base).port;
    const before = received.length;
    await expect(postWebhook(`${base}/x`, '{}', strict)).rejects.toBeInstanceOf(SsrfError);
    await expect(postWebhook(`http://localhost:${port}/x`, '{}', strict)).rejects.toBeInstanceOf(
      SsrfError,
    );
    await expect(
      postWebhook(`http://[::ffff:127.0.0.1]:${port}/x`, '{}', strict),
    ).rejects.toBeInstanceOf(SsrfError);
    await expect(postWebhook('ftp://example.com/', '{}', strict)).rejects.toThrow(
      'unsupported scheme',
    );
    expect(received.length).toBe(before); // nothing reached the server
    respond = (_req, res) => res.writeHead(200).end();
    await expect(
      postWebhook(`http://localhost:${port}/x`, '{}', { ...strict, allowPrivate: true }),
    ).resolves.toBe(200);
  });
});

describe('file sink', () => {
  it('appends JSON lines inside its directory only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'faro-sink-'));
    try {
      await appendToSink(dir, 'alerts.jsonl', '{"a":1}');
      await appendToSink(dir, 'alerts.jsonl', '{"a":2}');
      expect(readFileSync(join(dir, 'alerts.jsonl'), 'utf8')).toBe('{"a":1}\n{"a":2}\n');
      for (const bad of ['../x', '/etc/passwd', '.hidden', 'a/b', '']) {
        await expect(appendToSink(dir, bad, '{}'), bad).rejects.toThrow('invalid sink file name');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
