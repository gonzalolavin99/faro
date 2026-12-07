import {
  Client,
  parseDsn,
  type CaptureContext,
  type ClientOptions,
  type Level,
  type Sender,
} from '@faro/sdk-core';
import { installBreadcrumbs, type BreadcrumbOptions } from './breadcrumbs.js';
import { parseUserAgent, stripQuery } from './context.js';

export type { CaptureContext, FaroEvent, Level } from '@faro/sdk-core';
export { describeElement, parseUserAgent } from './context.js';

export const SDK_NAME = 'faro.browser';
export const SDK_VERSION = '0.0.0';

export interface BrowserOptions extends ClientOptions {
  /** Capture `error` and `unhandledrejection` events (default true). */
  captureUnhandled?: boolean;
  /** Automatic breadcrumbs; each kind can be turned off. */
  breadcrumbs?: BreadcrumbOptions;
  /**
   * Origins whose scripts count as your app (default: the page's origin). Frames from other
   * origins (CDNs, extensions, third-party widgets) are marked not in-app.
   */
  inAppOrigins?: string[];
}

const KEEPALIVE_MAX = 60_000;

// Captured at module load so the SDK's own requests never go through the breadcrumb wrapper.
const bootFetch: typeof fetch | undefined =
  typeof fetch === 'function' ? fetch.bind(globalThis) : undefined;
const originalFetch: typeof fetch = (...args) => (bootFetch ?? fetch)(...args);

function browserSender(endpoint: string, publicKey: string): Sender {
  return async (body, headers) => {
    let payload: BodyInit = body;
    const h: Record<string, string> = { ...headers, 'x-faro-key': publicKey };
    if (body.length > 1_024 && typeof CompressionStream === 'function') {
      try {
        payload = await new Response(
          new Response(body).body?.pipeThrough(new CompressionStream('gzip')),
        ).arrayBuffer();
        h['content-encoding'] = 'gzip';
      } catch {
        payload = body; // compression unavailable: send it as is
      }
    }
    const size = typeof payload === 'string' ? payload.length : payload.byteLength;
    const res = await originalFetch(endpoint, {
      method: 'POST',
      headers: h,
      body: payload,
      keepalive: size < KEEPALIVE_MAX,
      credentials: 'omit',
    });
    const retryAfter = Number(res.headers.get('retry-after'));
    return retryAfter > 0
      ? { status: res.status, retryAfterS: retryAfter }
      : { status: res.status };
  };
}

let client: Client | undefined;
let teardown: (() => void) | undefined;

export function init(options: BrowserOptions): void {
  try {
    teardown?.();
    teardown = undefined;
    const dsn = parseDsn(options.dsn);
    const origins = options.inAppOrigins ?? [location.origin];
    const c = new Client(options, {
      platform: 'browser',
      sdk: { name: SDK_NAME, version: SDK_VERSION },
      send: browserSender,
      isInApp: (f) => {
        const file = f.file ?? '';
        if (!/^[a-z][a-z0-9+.-]*:/i.test(file)) return file !== '' && file !== '[native code]';
        return origins.some((o) => file.startsWith(`${o}/`));
      },
      context: () => ({
        ...parseUserAgent(navigator.userAgent),
        url: location.href,
        route: location.pathname,
      }),
    });
    client = c;
    const removers: (() => void)[] = [];

    if (options.captureUnhandled !== false) {
      const onError = (e: ErrorEvent): void => {
        // "Script error." without details comes from cross-origin scripts: nothing useful to send.
        if (!e.error && /^Script error\.?$/.test(e.message)) return;
        c.captureException(e.error ?? e.message, { tags: { mechanism: 'onerror' } });
      };
      const onRejection = (e: PromiseRejectionEvent): void => {
        c.captureException(e.reason, { tags: { mechanism: 'unhandledrejection' } });
      };
      window.addEventListener('error', onError);
      window.addEventListener('unhandledrejection', onRejection);
      removers.push(() => {
        window.removeEventListener('error', onError);
        window.removeEventListener('unhandledrejection', onRejection);
      });
    }

    removers.push(
      installBreadcrumbs(c, options.breadcrumbs ?? {}, (url) =>
        stripQuery(url).startsWith(dsn.endpoint),
      ),
    );

    // Last chance when the page goes away: send what is buffered with sendBeacon.
    const onHide = (): void => {
      if (document.visibilityState !== 'hidden') return;
      const events = c.drain();
      if (events.length === 0) return;
      const url = `${dsn.endpoint}?key=${encodeURIComponent(dsn.publicKey)}`;
      for (let i = 0; i < events.length; i += 10) {
        navigator.sendBeacon(url, JSON.stringify(events.slice(i, i + 10)));
      }
    };
    document.addEventListener('visibilitychange', onHide);
    removers.push(() => {
      document.removeEventListener('visibilitychange', onHide);
    });

    teardown = () => {
      for (const r of removers) r();
    };
  } catch (err) {
    // eslint-disable-next-line no-console -- opt-in diagnostics
    if (options.debug) console.warn(String(err));
    client = undefined;
  }
}

export function captureException(error: unknown, ctx?: CaptureContext): string | undefined {
  return client?.captureException(error, ctx);
}

export function captureMessage(
  message: string,
  level?: Level,
  ctx?: CaptureContext,
): string | undefined {
  return client?.captureMessage(message, level, ctx);
}

export function addBreadcrumb(...args: Parameters<Client['addBreadcrumb']>): void {
  client?.addBreadcrumb(...args);
}

export function setTag(key: string, value: string): void {
  client?.setTag(key, value);
}

export function setUser(user: { id?: string } | null): void {
  client?.setUser(user);
}

export function flush(timeoutMs = 2_000): Promise<boolean> {
  return client?.flush(timeoutMs) ?? Promise.resolve(true);
}

/** Flush, remove every listener and patch, and disable the SDK. */
export async function close(timeoutMs = 2_000): Promise<boolean> {
  const ok = await flush(timeoutMs);
  teardown?.();
  teardown = undefined;
  client = undefined;
  return ok;
}
