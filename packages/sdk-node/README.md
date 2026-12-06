# faro SDK for Node.js

Captures errors in Node.js apps and sends them to a faro server. Zero runtime dependencies once published (internal packages are bundled at release time, FA-27).

```ts
import * as faro from '@faro/sdk-node'; // published name: @gonzalolavin99/faro-node

faro.init({
  dsn: 'https://<public key>@faro.example.com/<project id>',
  release: 'api@1.4.2',
  environment: 'production',
});

try {
  await chargeCard(order);
} catch (err) {
  faro.captureException(err, { tags: { feature: 'checkout' }, extra: { orderId: order.id } });
}

faro.captureMessage('Cache rebuilt in 12s', 'info');
faro.setUser({ id: 'u_123' }); // only the id is ever sent
faro.addBreadcrumb({ category: 'custom', message: 'started import' });
```

## Behaviour

- **Never crashes your app.** Every SDK call is guarded; a bad DSN only disables the SDK (`debug: true` prints why).
- **Uncaught exceptions and unhandled rejections** are captured (`level: fatal` / `error`), flushed for up to `fatalFlushTimeoutMs` (2 s), then the process exits with code 1 like Node would. If your app registers its own `uncaughtException` listener, faro captures and flushes but does not exit for you. `--unhandled-rejections=warn|none` is respected. Disable with `captureUnhandled: false`.
- **Transport:** batches of up to 10 events or every 2 s, gzip for bodies over 1 kB, retries on 429/5xx/network errors with exponential backoff + jitter (honours `Retry-After`), at most 100 buffered events (oldest dropped and reported to the server). Timers never keep the process alive.
- **Privacy:** passwords, tokens, cookies, sessions, API keys, emails and similar keys are redacted from `extra`, tags and breadcrumbs; emails and bearer tokens are masked in messages; sensitive URL query parameters are redacted. Add patterns with `scrubKeys`.
- **Error loops** (the same error more than 10 times in 10 s) are collapsed.
- `beforeSend(event)` can edit an event or return `null` to drop it.

## Serverless and CLIs

```ts
await faro.flush(2000); // before the function returns or the CLI exits
await faro.close();     // flush + remove process hooks
```

## Frameworks

```ts
// Express, after your routes
app.use(faro.expressErrorHandler());

// Fastify: captures 5xx errors only
app.addHook('onError', faro.fastifyOnError);
```

## Options

| Option | Default | |
|---|---|---|
| `dsn` | — | `https://<public key>@host[/prefix]/<project id>` |
| `release`, `environment` | — | Used for regressions and filtering |
| `sampleRate` | `1` | Client-side sampling, 0..1 |
| `beforeSend` | — | Edit or drop events |
| `scrubKeys` | — | Extra sensitive key patterns (regex sources) |
| `maxBreadcrumbs` | `50` | |
| `captureUnhandled` | `true` | Install process hooks |
| `fatalFlushTimeoutMs` | `2000` | Wait before exiting on a fatal error |
| `onFatalError` | print + `exit(1)` | Override the crash behaviour |
| `enabled` | `true` | `false` disables sending |
| `debug` | `false` | Log SDK problems to the console (once each) |
