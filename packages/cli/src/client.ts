import { gzipSync } from 'node:zlib';

export interface ClientOptions {
  /** faro server, e.g. https://faro.example.com */
  url: string;
  projectId: string;
  /** Secret API token (`fat_…`). */
  token: string;
  fetch?: typeof fetch;
  retries?: number;
  /** Base backoff in ms (doubled per attempt). */
  backoffMs?: number;
}

export class FaroApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'FaroApiError';
  }
}

const sleep = (ms: number) =>
  new Promise((r) => {
    setTimeout(r, ms);
  });

/** Minimal client for the CI-facing endpoints, with retries on 429/5xx/network errors. */
export class FaroClient {
  private readonly base: string;
  private readonly f: typeof fetch;

  constructor(private readonly o: ClientOptions) {
    this.base = `${o.url.replace(/\/+$/, '')}/api/v1/projects/${encodeURIComponent(o.projectId)}`;
    this.f = o.fetch ?? fetch;
  }

  createRelease(version: string): Promise<{ created: boolean }> {
    return this.request('POST', '/releases', JSON.stringify({ version }), {
      'content-type': 'application/json',
    }) as Promise<{ created: boolean }>;
  }

  uploadSourceMap(
    version: string,
    name: string,
    map: Buffer,
  ): Promise<{ replaced: boolean; size: number }> {
    const path = `/releases/${encodeURIComponent(version)}/sourcemaps?name=${encodeURIComponent(name)}`;
    return this.request('PUT', path, gzipSync(map), {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
    }) as Promise<{ replaced: boolean; size: number }>;
  }

  private async request(
    method: string,
    path: string,
    body: string | Buffer,
    headers: Record<string, string>,
  ): Promise<unknown> {
    const retries = this.o.retries ?? 3;
    const backoff = this.o.backoffMs ?? 500;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.f(this.base + path, {
          method,
          headers: { ...headers, authorization: `Bearer ${this.o.token}` },
          body: typeof body === 'string' ? body : new Uint8Array(body),
        });
      } catch (err) {
        if (attempt < retries) {
          await sleep(backoff * 2 ** attempt);
          continue;
        }
        throw new FaroApiError(0, 'network', `Cannot reach ${this.o.url}: ${String(err)}`);
      }
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const retryAfter = Number(res.headers.get('retry-after'));
        await sleep(retryAfter > 0 ? retryAfter * 1000 : backoff * 2 ** attempt);
        continue;
      }
      const text = await res.text();
      let json: unknown;
      try {
        json = text === '' ? {} : JSON.parse(text);
      } catch {
        json = {};
      }
      if (!res.ok) {
        const e = (json as { error?: { code?: string; message?: string } }).error;
        throw new FaroApiError(
          res.status,
          e?.code ?? 'http_error',
          e?.message ?? `HTTP ${String(res.status)}`,
        );
      }
      return json;
    }
  }
}
