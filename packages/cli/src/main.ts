import { relative } from 'node:path';
import { parseArgs } from 'node:util';
import { FaroApiError, FaroClient } from './client.js';
import { scan } from './scan.js';

export interface Io {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
  fetch?: typeof fetch;
  cwd?: string;
}

const HELP = `faro-cli: releases and source maps for faro

Usage:
  faro-cli releases new <version>
  faro-cli sourcemaps upload --release <version> [--url-prefix ~/] [--dry-run] [--strict] <dir>...

Environment:
  FARO_URL      faro server URL (https://faro.example.com)
  FARO_PROJECT  project id
  FARO_TOKEN    secret API token (fat_…) with releases:write / sourcemaps:write

  --url-prefix  where the browser loads <dir> from: "~/assets" (any host) or a full URL.
                Default "~/". A file dist/app.js uploaded with --url-prefix ~/assets is
                matched to frames from https://<any host>/assets/app.js.
  --strict      exit 1 when a .js has no map or a .map has no .js
`;

function client(io: Io): FaroClient {
  const missing = ['FARO_URL', 'FARO_PROJECT', 'FARO_TOKEN'].filter((k) => !io.env[k]);
  if (missing.length > 0) throw new UsageError(`missing environment: ${missing.join(', ')}`);
  const token = io.env.FARO_TOKEN ?? '';
  if (token.startsWith('fpk_')) {
    throw new UsageError('FARO_TOKEN is a public ingest key; create a secret API token (fat_…)');
  }
  return new FaroClient({
    url: io.env.FARO_URL ?? '',
    projectId: io.env.FARO_PROJECT ?? '',
    token,
    ...(io.fetch ? { fetch: io.fetch } : {}),
    ...(io.env.FARO_CLI_BACKOFF_MS ? { backoffMs: Number(io.env.FARO_CLI_BACKOFF_MS) } : {}),
  });
}

class UsageError extends Error {}

/** Run the CLI; returns the exit code. Never calls process.exit (testable). */
export async function run(argv: string[], io: Io): Promise<number> {
  try {
    return await dispatch(argv, io);
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`error: ${err.message}`);
      io.err('run "faro-cli --help" for usage');
      return 2;
    }
    if (err instanceof FaroApiError) {
      io.err(
        `error: ${err.message} (${err.code}${err.status ? `, HTTP ${String(err.status)}` : ''})`,
      );
      return 1;
    }
    throw err;
  }
}

async function dispatch(argv: string[], io: Io): Promise<number> {
  const [group, command, ...rest] = argv;
  if (group === undefined || group === '--help' || group === '-h' || group === 'help') {
    io.out(HELP);
    return 0;
  }
  if (group === 'releases' && command === 'new') {
    const version = rest[0];
    if (!version || rest.length > 1) throw new UsageError('usage: faro-cli releases new <version>');
    const r = await client(io).createRelease(version);
    io.out(r.created ? `created release ${version}` : `release ${version} already exists`);
    return 0;
  }
  if (group === 'sourcemaps' && command === 'upload') return upload(rest, io);
  throw new UsageError(`unknown command: ${[group, command].filter(Boolean).join(' ')}`);
}

async function upload(args: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        release: { type: 'string', short: 'r' },
        'url-prefix': { type: 'string', default: '~/' },
        'dry-run': { type: 'boolean', default: false },
        strict: { type: 'boolean', default: false },
      },
    });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  const { values, positionals } = parsed;
  const release = values.release;
  if (!release) throw new UsageError('--release is required');
  if (positionals.length === 0) throw new UsageError('give at least one directory');
  const prefix = values['url-prefix'];
  if (!/^(~|https?:\/\/[^/]+)(\/|$)/.test(prefix)) {
    throw new UsageError('--url-prefix must start with ~ or http(s)://host');
  }
  const cwd = io.cwd ?? process.cwd();
  const rel = (p: string) => relative(cwd, p) || p;

  let problems = 0;
  const artifacts = [];
  for (const dir of positionals) {
    const r = await scan(dir, prefix);
    artifacts.push(...r.artifacts);
    for (const js of r.withoutMap) io.err(`warning: ${rel(js)} has no sourceMappingURL`);
    for (const m of r.missingMap)
      io.err(`warning: ${rel(m.jsPath)} points to a missing map: ${m.expected}`);
    for (const m of r.orphanMaps) io.err(`warning: ${rel(m)} is not referenced by any .js file`);
    problems += r.withoutMap.length + r.missingMap.length + r.orphanMaps.length;
  }
  if (artifacts.length === 0) {
    io.err('error: no source maps found');
    return 1;
  }

  const c = values['dry-run'] ? undefined : client(io);
  let failed = 0;
  for (const a of artifacts) {
    const label = `${a.name} (${(a.map.length / 1024).toFixed(1)} kB${a.mapPath ? '' : ', inline'})`;
    if (!c) {
      io.out(`would upload ${label}`);
      continue;
    }
    try {
      const r = await c.uploadSourceMap(release, a.name, a.map);
      io.out(`${r.replaced ? 'replaced' : 'uploaded'} ${label}`);
    } catch (err) {
      if (!(err instanceof FaroApiError)) throw err;
      // Auth and validation errors will fail for every file: stop early.
      if (err.status === 401 || err.status === 403 || err.status === 404) throw err;
      failed++;
      io.err(`error: ${a.name}: ${err.message} (${err.code})`);
    }
  }
  io.out(
    `${values['dry-run'] ? 'dry run: ' : ''}${String(artifacts.length - failed)}/${String(artifacts.length)} source maps for release ${release}` +
      (problems ? `, ${String(problems)} warning(s)` : ''),
  );
  if (failed > 0) return 1;
  return values.strict && problems > 0 ? 1 : 0;
}
