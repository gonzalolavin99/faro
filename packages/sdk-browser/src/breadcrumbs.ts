/* eslint-disable no-console, @typescript-eslint/unbound-method -- this module wraps console, history, fetch and XHR methods (keeping the originals to call with .apply and to restore) */
import { safePreview, type Client } from '@faro/sdk-core';
import { describeElement, stripQuery } from './context.js';

export interface BreadcrumbOptions {
  navigation?: boolean;
  clicks?: boolean;
  console?: boolean;
  http?: boolean;
}

type Restore = () => void;

/** Install automatic breadcrumbs. Returns a function that removes every patch and listener. */
export function installBreadcrumbs(
  client: Client,
  options: BreadcrumbOptions,
  isOwnRequest: (url: string) => boolean,
): Restore {
  const restores: Restore[] = [];
  const w = window;

  if (options.navigation !== false) {
    let last = stripQuery(location.href);
    const record = (): void => {
      const to = stripQuery(location.href);
      if (to === last) return;
      client.addBreadcrumb({ category: 'navigation', data: { from: last, to } });
      last = to;
    };
    for (const method of ['pushState', 'replaceState'] as const) {
      const original = history[method];
      history[method] = function (this: History, ...args: Parameters<History['pushState']>) {
        original.apply(this, args);
        record();
      };
      restores.push(() => {
        history[method] = original;
      });
    }
    w.addEventListener('popstate', record);
    w.addEventListener('hashchange', record);
    restores.push(() => {
      w.removeEventListener('popstate', record);
      w.removeEventListener('hashchange', record);
    });
  }

  if (options.clicks !== false) {
    const onClick = (e: Event): void => {
      client.addBreadcrumb({
        category: 'click',
        message: describeElement(e.target as Element | null),
      });
    };
    document.addEventListener('click', onClick, { capture: true, passive: true });
    restores.push(() => {
      document.removeEventListener('click', onClick, { capture: true });
    });
  }

  if (options.console !== false) {
    for (const level of ['error', 'warn'] as const) {
      const original = console[level];
      let inside = false;
      console[level] = (...args: unknown[]) => {
        if (!inside) {
          inside = true; // the SDK itself may log in debug mode
          client.addBreadcrumb({
            category: 'console',
            level: level === 'warn' ? 'warning' : 'error',
            message: args
              .map((a) => (typeof a === 'string' ? a : safePreview(a)))
              .join(' ')
              .slice(0, 300),
          });
          inside = false;
        }
        original.apply(console, args);
      };
      restores.push(() => {
        console[level] = original;
      });
    }
  }

  if (options.http !== false) {
    const http = (method: string, url: string, status: number, start: number): void => {
      if (isOwnRequest(url)) return;
      client.addBreadcrumb({
        category: 'http',
        level: status === 0 || status >= 500 ? 'error' : status >= 400 ? 'warning' : 'info',
        data: {
          method: method.toUpperCase(),
          url: stripQuery(url),
          status,
          duration: Math.round(performance.now() - start),
        },
      });
    };

    const originalFetch = w.fetch as typeof fetch | undefined;
    if (originalFetch) {
      w.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
        const start = performance.now();
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        return originalFetch.call(w, input, init).then(
          (res) => {
            http(method, url, res.status, start);
            return res;
          },
          (err: unknown) => {
            http(method, url, 0, start);
            throw err;
          },
        );
      };
      restores.push(() => {
        w.fetch = originalFetch;
      });
    }

    const proto = XMLHttpRequest.prototype;
    const open = proto.open;
    const send = proto.send;
    const meta = new WeakMap<XMLHttpRequest, { method: string; url: string }>();
    proto.open = function (
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ) {
      meta.set(this, { method, url: String(url) });
      (open as (...a: unknown[]) => void).call(this, method, url, ...rest);
    };
    proto.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
      const m = meta.get(this);
      const start = performance.now();
      if (m) {
        this.addEventListener('loadend', () => {
          http(m.method, m.url, this.status, start);
        });
      }
      send.call(this, body);
    };
    restores.push(() => {
      proto.open = open;
      proto.send = send;
    });
  }

  return () => {
    for (const r of restores.reverse()) {
      try {
        r();
      } catch {
        /* ignore */
      }
    }
  };
}
