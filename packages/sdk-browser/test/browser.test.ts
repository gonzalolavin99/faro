/* eslint-disable no-console, @typescript-eslint/unbound-method -- patches are compared by identity */
// @vitest-environment jsdom
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as Sdk from '@faro/sdk-browser';
import type { FaroEvent } from '@faro/sdk-browser';

const DSN = 'https://fpk_web@faro.example/5';
const sent: { url: string; headers: Record<string, string>; events: FaroEvent[] }[] = [];
let faro: typeof Sdk;

const fetchMock = vi.fn((input: string | URL, init?: RequestInit) => {
  const url = input.toString();
  if (url.startsWith('https://faro.example/')) {
    const headers = init?.headers as Record<string, string>;
    let body = init?.body as string | ArrayBuffer;
    if (headers['content-encoding'] === 'gzip')
      body = gunzipSync(Buffer.from(body as ArrayBuffer)).toString();
    sent.push({ url, headers, events: JSON.parse(body as string) as FaroEvent[] });
    return Promise.resolve(new Response('{}', { status: 202 }));
  }
  return Promise.resolve(new Response('ok', { status: url.includes('missing') ? 404 : 200 }));
});

const lastEvents = () => sent.flatMap((s) => s.events);

beforeAll(async () => {
  vi.stubGlobal('fetch', fetchMock);
  faro = await import('@faro/sdk-browser'); // captures the stubbed fetch as its transport
});

afterEach(async () => {
  await faro.close();
  sent.length = 0;
});

describe('sdk-browser', () => {
  it('captures window errors with browser context and in-app frames', async () => {
    faro.init({ dsn: DSN, release: 'web@3', inAppOrigins: ['https://shop.example'] });
    const error = new TypeError('cart is undefined');
    error.stack = `TypeError: cart is undefined
    at renderCart (https://shop.example/assets/app.3f9a1c.js:1:500)
    at https://cdn.example/react.js:10:20`;
    window.dispatchEvent(new ErrorEvent('error', { error, message: error.message }));
    await faro.flush();
    const [e] = lastEvents();
    expect(sent[0]?.url).toBe('https://faro.example/api/5/events');
    expect(sent[0]?.headers['x-faro-key']).toBe('fpk_web');
    expect(e).toMatchObject({
      platform: 'browser',
      release: 'web@3',
      tags: { mechanism: 'onerror' },
      exception: { type: 'TypeError', message: 'cart is undefined' },
      context: { url: 'http://localhost:3000/', route: '/' },
      sdk: { name: 'faro.browser' },
    });
    expect(e?.exception?.stack.map((f) => f.inApp)).toEqual([true, false]);
  });

  it('captures unhandled promise rejections', async () => {
    faro.init({ dsn: DSN });
    const ev = Object.assign(new Event('unhandledrejection'), { reason: new Error('async boom') });
    window.dispatchEvent(ev);
    await faro.flush();
    expect(lastEvents()[0]).toMatchObject({
      exception: { message: 'async boom' },
      tags: { mechanism: 'unhandledrejection' },
    });
  });

  it('ignores opaque cross-origin "Script error."', async () => {
    faro.init({ dsn: DSN });
    window.dispatchEvent(new ErrorEvent('error', { message: 'Script error.' }));
    await faro.flush();
    expect(lastEvents()).toHaveLength(0);
  });

  it('records navigation, clicks, console and fetch breadcrumbs without text or query strings', async () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    faro.init({ dsn: DSN });
    history.pushState({}, '', '/checkout?coupon=SECRET');
    document.body.innerHTML = '<button id="pay" class="btn">Pay with card 4111</button>';
    document.getElementById('pay')!.click();
    console.error('payment failed', { code: 42 });
    await fetch('https://api.example/orders?token=abc', { method: 'POST' });
    await fetch('https://api.example/missing');
    faro.captureMessage('checkout failed', 'error');
    await faro.flush();

    const crumbs = lastEvents()[0]?.breadcrumbs ?? [];
    expect(crumbs.map((b) => b.category)).toEqual([
      'navigation',
      'click',
      'console',
      'http',
      'http',
    ]);
    expect(crumbs[0]?.data).toEqual({
      from: 'http://localhost:3000/',
      to: 'http://localhost:3000/checkout',
    });
    expect(crumbs[1]?.message).toBe('button#pay.btn');
    expect(crumbs[2]).toMatchObject({ level: 'error', message: 'payment failed {"code":42}' });
    expect(crumbs[3]?.data).toMatchObject({
      method: 'POST',
      url: 'https://api.example/orders',
      status: 200,
    });
    expect(crumbs[4]).toMatchObject({ level: 'warning', data: { status: 404 } });
    expect(JSON.stringify(crumbs)).not.toMatch(/SECRET|4111|token=abc/);
    history.pushState({}, '', '/');
    await faro.close();
    silence.mockRestore();
  });

  it('does not record its own requests to faro as breadcrumbs', async () => {
    faro.init({ dsn: DSN });
    faro.captureMessage('first');
    await faro.flush();
    faro.captureMessage('second');
    await faro.flush();
    const second = lastEvents().find((e) => e.message === 'second');
    expect(second?.breadcrumbs ?? []).toEqual([]);
  });

  it('sends buffered events with sendBeacon when the page is hidden', () => {
    const beacon = vi.fn(() => true);
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    faro.init({ dsn: DSN });
    faro.captureMessage('leaving');
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    expect(beacon).toHaveBeenCalledTimes(1);
    const [url, body] = beacon.mock.calls[0] as unknown as [string, string];
    expect(url).toBe('https://faro.example/api/5/events?key=fpk_web');
    expect((JSON.parse(body) as FaroEvent[])[0]?.message).toBe('leaving');
  });

  it('close() removes every patch and listener', async () => {
    const before = {
      push: history.pushState,
      fetch: window.fetch,
      error: console.error,
      open: XMLHttpRequest.prototype.open,
    };
    faro.init({ dsn: DSN });
    expect(history.pushState).not.toBe(before.push);
    await faro.close();
    expect(history.pushState).toBe(before.push);
    expect(window.fetch).toBe(before.fetch);
    expect(console.error).toBe(before.error);
    expect(XMLHttpRequest.prototype.open).toBe(before.open);
    window.dispatchEvent(new ErrorEvent('error', { message: 'after close' }));
    await faro.flush();
    expect(lastEvents()).toHaveLength(0);
  });

  it('records XHR breadcrumbs', async () => {
    faro.init({ dsn: DSN });
    await new Promise<void>((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', 'http://127.0.0.1:1/unreachable?x=1');
      xhr.addEventListener('loadend', () => {
        resolve();
      });
      xhr.send();
    });
    faro.captureMessage('after xhr');
    await faro.flush();
    const crumb = lastEvents()[0]?.breadcrumbs?.find((b) => b.category === 'http');
    expect(crumb).toMatchObject({
      level: 'error',
      data: { method: 'GET', url: 'http://127.0.0.1:1/unreachable', status: 0 },
    });
  });

  it('never throws on a bad DSN', () => {
    expect(() => {
      faro.init({ dsn: 'nope' });
    }).not.toThrow();
    expect(faro.captureMessage('x')).toBeUndefined();
  });
});
