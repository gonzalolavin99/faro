import { arch, platform, release as osRelease } from 'node:os';
import { gzipSync } from 'node:zlib';
import {
  Client,
  type CaptureContext,
  type ClientOptions,
  type Level,
  type Sender,
} from '@faro/sdk-core';

export type { CaptureContext, FaroEvent, Level } from '@faro/sdk-core';

export const SDK_NAME = 'faro.node';
export const SDK_VERSION = '0.0.0';

export interface NodeOptions extends ClientOptions {
  /** Capture `uncaughtException` and `unhandledRejection` (default true). */
  captureUnhandled?: boolean;
  /** How long to wait for pending events before the process exits on a fatal error. */
  fatalFlushTimeoutMs?: number;
  /**
   * Called after a fatal error was captured and flushed, when the process would have crashed.
   * Default: print the error like Node does and exit with code 1.
   */
  onFatalError?: (error: unknown) => void;
}

/** Frames under node_modules or from Node internals are not part of the app. */
export function isInAppNode(frame: { file?: string | undefined }): boolean {
  const f = frame.file;
  if (f === undefined || f === '') return false;
  if (/[\\/]node_modules[\\/]/.test(f)) return false;
  if (/^(node|internal):/.test(f) || f.startsWith('internal/')) return false;
  return true;
}

function nodeSender(endpoint: string, publicKey: string): Sender {
  return async (body, headers) => {
    const gz = body.length > 1_024;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        ...headers,
        'x-faro-key': publicKey,
        ...(gz ? { 'content-encoding': 'gzip' } : {}),
      },
      body: gz ? gzipSync(body) : body,
      signal: AbortSignal.timeout(10_000),
    });
    // Drain the body so the connection can be reused.
    await res.arrayBuffer().catch(() => undefined);
    const retryAfter = Number(res.headers.get('retry-after'));
    return Number.isFinite(retryAfter) && retryAfter > 0
      ? { status: res.status, retryAfterS: retryAfter }
      : { status: res.status };
  };
}

let client: Client | undefined;
let removeHooks: (() => void) | undefined;

function defaultFatal(error: unknown): void {
  const text = error instanceof Error ? (error.stack ?? String(error)) : String(error);
  process.stderr.write(`${text}\n`);
  process.exit(1);
}

function rejectionMode(): string {
  const args = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? '').split(/\s+/)];
  const flag = args.find((a) => a.startsWith('--unhandled-rejections='));
  return flag?.split('=')[1] ?? 'throw';
}

function installHooks(c: Client, o: NodeOptions): () => void {
  const flushTimeout = o.fatalFlushTimeoutMs ?? 2_000;
  const onFatal = o.onFatalError ?? defaultFatal;
  let dying = false;

  const die = (error: unknown): void => {
    if (dying) return;
    dying = true;
    void c.flush(flushTimeout).finally(() => {
      onFatal(error);
    });
  };

  const onUncaught = (error: unknown): void => {
    c.captureException(error, { level: 'fatal', tags: { mechanism: 'uncaughtException' } });
    // Other listeners mean the app decided how to handle crashes: do not exit for it,
    // but send right away since the app is probably about to exit on its own.
    if (process.listenerCount('uncaughtException') <= 1) die(error);
    else void c.flush(flushTimeout);
  };

  const onRejection = (reason: unknown): void => {
    c.captureException(reason, { level: 'error', tags: { mechanism: 'unhandledRejection' } });
    const mode = rejectionMode();
    const crashes = mode === 'throw' || mode === 'strict';
    if (crashes && process.listenerCount('unhandledRejection') <= 1) die(reason);
  };

  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejection);
  return () => {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onRejection);
  };
}

/** Initialize the SDK. Calling it again replaces the previous client. */
export function init(options: NodeOptions): void {
  try {
    removeHooks?.();
    removeHooks = undefined;
    client = new Client(options, {
      platform: 'node',
      sdk: { name: SDK_NAME, version: SDK_VERSION },
      send: nodeSender,
      isInApp: isInAppNode,
      context: () => ({
        runtime: { name: 'node', version: process.versions.node },
        os: { name: platform(), version: `${osRelease()} ${arch()}` },
      }),
    });
    if (options.captureUnhandled !== false) removeHooks = installHooks(client, options);
  } catch (err) {
    // A bad DSN must not crash the app.
    if (options.debug) process.stderr.write(`${String(err)}\n`);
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

/** Wait for pending events (serverless handlers, CLIs). Resolves false on timeout. */
export function flush(timeoutMs = 2_000): Promise<boolean> {
  return client?.flush(timeoutMs) ?? Promise.resolve(true);
}

/** Flush, remove process hooks and disable the SDK. */
export async function close(timeoutMs = 2_000): Promise<boolean> {
  const ok = await flush(timeoutMs);
  removeHooks?.();
  removeHooks = undefined;
  client = undefined;
  return ok;
}

/** Express error middleware: `app.use(faroExpressErrorHandler())` after your routes. */
export function expressErrorHandler() {
  return (
    err: unknown,
    req: { method?: string; path?: string },
    _res: unknown,
    next: (e: unknown) => void,
  ): void => {
    captureException(err, {
      tags: { 'http.method': req.method ?? '', 'http.route': req.path ?? '' },
    });
    next(err);
  };
}

/** Fastify: `app.addHook('onError', fastifyOnError)`. 4xx errors are not captured. */
export function fastifyOnError(
  request: { method: string; routeOptions?: { url?: string } },
  _reply: unknown,
  error: Error & { statusCode?: number },
  done: () => void,
): void {
  if ((error.statusCode ?? 500) >= 500) {
    captureException(error, {
      tags: { 'http.method': request.method, 'http.route': request.routeOptions?.url ?? '' },
    });
  }
  done();
}
