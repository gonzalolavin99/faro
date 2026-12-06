import { promisify } from 'node:util';
import { gunzip, inflate, type InputType, type ZlibOptions } from 'node:zlib';
import { LIMITS, parseEvent, scrub, type FaroEvent } from '@faro/protocol';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Queue } from '../queue/index.js';
import type { CachedProject, ProjectCache } from './project-cache.js';
import type { RateLimiter } from './rate-limit.js';
import { isSampledIn } from './sampling.js';

export const EVENT_JOB_KIND = 'event.process';

export interface EventJobPayload {
  projectId: string;
  /** Server clock at ingest (ISO): partition key and `received_at`. */
  receivedAt: string;
  event: FaroEvent;
}

export interface IngestOptions {
  queue: Queue;
  projects: ProjectCache;
  rateLimiter: RateLimiter;
  /** Default per-project limit, events per minute (project settings may override). */
  rateLimitPerMinute: number;
  /** Above this many pending jobs ingest answers 503 (backpressure). */
  queueMaxDepth: number;
  now?: () => Date;
}

const gunzipAsync = promisify<InputType, ZlibOptions, Buffer>(gunzip);
const inflateAsync = promisify<InputType, ZlibOptions, Buffer>(inflate);
const MAX_DECODED = LIMITS.maxEventBytes * LIMITS.maxEventsPerRequest + 64 * 1024;
const PROJECT_ID = /^[1-9]\d{0,17}$/;
const CORS_ALLOW_HEADERS = 'content-type, content-encoding, x-faro-key';

class IngestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly retryAfterS?: number,
  ) {
    super(message);
  }
}

/** Caches queue depth for a second so backpressure costs at most one query per second. */
class DepthGauge {
  private value = 0;
  private checkedAt = 0;
  private pending: Promise<number> | undefined;
  constructor(private readonly queue: Queue) {}
  async get(): Promise<number> {
    if (Date.now() - this.checkedAt < 1_000) return this.value;
    this.pending ??= this.queue
      .stats()
      .then((s) => {
        this.value = s.depth;
        this.checkedAt = Date.now();
        return s.depth;
      })
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }
}

function originAllowed(project: CachedProject, origin: string): boolean {
  const allowed = project.settings.allowedOrigins ?? [];
  return allowed.includes('*') || allowed.includes(origin);
}

function setCors(reply: FastifyReply, origin: string): void {
  reply.header('access-control-allow-origin', origin);
  reply.header('vary', 'Origin');
  reply.header('access-control-expose-headers', 'retry-after');
}

async function decodeBody(req: FastifyRequest): Promise<unknown> {
  const raw = req.body;
  if (!Buffer.isBuffer(raw) || raw.length === 0) {
    throw new IngestError(400, 'empty_body', 'Request body is empty');
  }
  const encoding = (req.headers['content-encoding'] ?? 'identity').toLowerCase().trim();
  let text: Buffer;
  try {
    if (encoding === 'gzip') text = await gunzipAsync(raw, { maxOutputLength: MAX_DECODED });
    else if (encoding === 'deflate')
      text = await inflateAsync(raw, { maxOutputLength: MAX_DECODED });
    else if (encoding === 'identity') text = raw;
    else throw new IngestError(415, 'unsupported_encoding', `Unsupported encoding: ${encoding}`);
  } catch (err) {
    if (err instanceof IngestError) throw err;
    if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') {
      throw new IngestError(413, 'payload_too_large', 'Decompressed body is too large');
    }
    throw new IngestError(400, 'invalid_body', 'Body could not be decompressed');
  }
  if (text.length > MAX_DECODED) {
    throw new IngestError(413, 'payload_too_large', 'Body is too large');
  }
  try {
    return JSON.parse(text.toString('utf8'));
  } catch {
    throw new IngestError(400, 'invalid_json', 'Body is not valid JSON');
  }
}

/**
 * `POST /api/:projectId/events` (PLAN §6, docs/PROTOCOL.md). Registered in its own plugin scope:
 * it reads raw bodies so it can enforce compressed and decompressed size limits itself.
 */
export function ingestRoutes(app: FastifyInstance, opts: IngestOptions): Promise<void> {
  const now = opts.now ?? (() => new Date());
  const depth = new DepthGauge(opts.queue);

  app.removeAllContentTypeParsers();
  app.addContentTypeParser(
    '*',
    { parseAs: 'buffer', bodyLimit: LIMITS.maxRequestBytes },
    (_r, body, done) => {
      done(null, body);
    },
  );

  const authenticate = async (req: FastifyRequest<{ Params: { projectId: string } }>) => {
    const { projectId } = req.params;
    if (!PROJECT_ID.test(projectId)) throw new IngestError(404, 'not_found', 'Unknown project');
    const project = await opts.projects.get(projectId);
    if (!project) throw new IngestError(404, 'not_found', 'Unknown project');
    return project;
  };

  const checkOrigin = (req: FastifyRequest, reply: FastifyReply, project: CachedProject) => {
    const origin = req.headers.origin;
    if (origin === undefined) return; // server-side SDKs send no Origin
    if (!originAllowed(project, origin)) {
      throw new IngestError(403, 'origin_not_allowed', 'Origin is not allowed for this project');
    }
    setCors(reply, origin);
  };

  const sendError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof IngestError) {
      if (err.retryAfterS !== undefined) reply.header('retry-after', String(err.retryAfterS));
      const error: Record<string, unknown> = { code: err.code, message: err.message };
      if (err.details !== undefined) error.details = err.details;
      return reply.code(err.status).send({ error });
    }
    throw err;
  };

  app.options<{ Params: { projectId: string } }>('/api/:projectId/events', async (req, reply) => {
    try {
      const project = await authenticate(req);
      checkOrigin(req, reply, project);
      return await reply
        .code(204)
        .header('access-control-allow-methods', 'POST')
        .header('access-control-allow-headers', CORS_ALLOW_HEADERS)
        .header('access-control-max-age', '600')
        .send();
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { projectId: string }; Querystring: { key?: string } }>(
    '/api/:projectId/events',
    async (req, reply) => {
      try {
        const project = await authenticate(req);
        const headerKey = req.headers['x-faro-key'];
        const key = (Array.isArray(headerKey) ? headerKey[0] : headerKey) ?? req.query.key;
        if (key === undefined || key === '') {
          throw new IngestError(401, 'missing_key', 'Missing X-Faro-Key header');
        }
        if (!project.publicKeys.has(key)) {
          throw new IngestError(401, 'invalid_key', 'Unknown or revoked key');
        }
        checkOrigin(req, reply, project);

        if ((await depth.get()) >= opts.queueMaxDepth) {
          throw new IngestError(503, 'overloaded', 'Server is busy, retry later', undefined, 5);
        }

        const body = await decodeBody(req);
        const items: unknown[] = Array.isArray(body) ? body : [body];
        if (items.length === 0) throw new IngestError(400, 'empty_batch', 'Batch is empty');
        if (items.length > LIMITS.maxEventsPerRequest) {
          throw new IngestError(
            400,
            'too_many_events',
            `At most ${LIMITS.maxEventsPerRequest} events per request`,
          );
        }

        const valid: FaroEvent[] = [];
        const rejected: { index: number; errors: string[] }[] = [];
        items.forEach((item, index) => {
          if (Buffer.byteLength(JSON.stringify(item), 'utf8') > LIMITS.maxEventBytes) {
            rejected.push({ index, errors: [`event exceeds ${LIMITS.maxEventBytes} bytes`] });
            return;
          }
          const r = parseEvent(item);
          if (r.success) valid.push(r.event);
          else rejected.push({ index, errors: r.errors });
        });
        if (valid.length === 0) {
          const tooBig = rejected.every((r) => r.errors[0]?.startsWith('event exceeds'));
          throw new IngestError(
            tooBig ? 413 : 400,
            tooBig ? 'event_too_large' : 'invalid_event',
            tooBig ? 'Event is too large' : 'No valid events in request',
            rejected,
          );
        }

        const perMinute = project.settings.rateLimitPerMinute ?? opts.rateLimitPerMinute;
        const limit = await opts.rateLimiter.take(`project:${project.id}`, valid.length, perMinute);
        if (!limit.ok) {
          throw new IngestError(
            429,
            'rate_limited',
            'Rate limit exceeded',
            undefined,
            limit.retryAfterS,
          );
        }

        const rate = project.settings.sampleRate ?? 1;
        const kept = valid.filter((e) => isSampledIn(e.eventId, rate));
        const receivedAt = now().toISOString();
        await opts.queue.enqueue<EventJobPayload>(
          kept.map((event) => ({
            kind: EVENT_JOB_KIND,
            payload: { projectId: project.id, receivedAt, event: scrub(event) },
          })),
        );

        return await reply.code(202).send({
          accepted: valid.map((e) => e.eventId),
          sampledOut: valid.length - kept.length,
          rejected,
        });
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );
  return Promise.resolve();
}
