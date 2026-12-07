# faro SDK for browsers

Captures errors in web apps and sends them to a faro server. **≤ 8 kB gzipped** (checked in CI), no runtime dependencies.

```ts
import * as faro from '@faro/sdk-browser'; // published name: @gonzalolavin99/faro-browser

faro.init({
  dsn: 'https://<public key>@faro.example.com/<project id>',
  release: 'web@2.3.0',
  environment: 'production',
});

faro.captureException(err, { tags: { feature: 'checkout' } });
faro.captureMessage('Payment widget failed to load', 'warning');
faro.setUser({ id: 'u_123' }); // only the id is ever sent
```

The DSN contains a **public** ingest key: it is meant to ship in your JavaScript. It can only send events, and only from the origins allowed in the project settings (CORS).

## What is captured

- **Uncaught errors** (`window.onerror`) and **unhandled promise rejections**. Opaque `Script error.` messages from cross-origin scripts are ignored: serve your scripts with `crossorigin="anonymous"` and CORS headers to get the real error. Disable with `captureUnhandled: false`.
- **Breadcrumbs** (the last 50, attached to each event):
  - navigation (`pushState`, `replaceState`, `popstate`, `hashchange`);
  - clicks, described as a CSS-like path (`form#checkout > button.btn.primary[type="submit"]`), **never the element's text**;
  - `console.error` / `console.warn`;
  - `fetch` and `XMLHttpRequest`: method, URL **without query string**, status and duration. faro's own requests are not recorded.

  Turn any of them off with `breadcrumbs: { navigation, clicks, console, http }` set to `false`.
- **Context:** page URL and route, browser and OS name + major version.
- **In-app frames:** frames from `location.origin` are in-app; CDNs, extensions and third-party scripts are not. Override with `inAppOrigins: ['https://app.example.com', 'https://static.example.com']`.

## Delivery

- Batches of up to 10 events or every 2 s; gzip (`CompressionStream`) for bodies over 1 kB; `keepalive` so requests survive navigation; cookies are never sent.
- Retries on 429/5xx/network errors with exponential backoff + jitter, honouring `Retry-After`. At most 100 buffered events; the oldest are dropped and the server is told how many.
- When the page is hidden (tab closed, app switched on mobile), buffered events are sent with `navigator.sendBeacon`.
- The same error more than 10 times in 10 s (render loops) is collapsed.

## Privacy

Passwords, tokens, cookies, API keys, emails and similar keys are redacted from `extra`, tags and breadcrumbs; emails and bearer tokens are masked in messages; sensitive URL query parameters are redacted. Add patterns with `scrubKeys`, or edit/drop events with `beforeSend(event)`.

## Single-page apps and tests

```ts
await faro.flush(); // e.g. before a test ends
await faro.close(); // flush, then remove every listener and patch
```

Calling `init` again replaces the previous configuration and patches. No SDK call ever throws; a bad DSN only disables the SDK (`debug: true` prints why).
