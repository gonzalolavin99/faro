export interface Dsn {
  /** Full ingest URL: `<origin><prefix>/api/<projectId>/events`. */
  endpoint: string;
  publicKey: string;
  projectId: string;
}

/**
 * Parse `https://<publicKey>@host[:port][/prefix]/<projectId>`.
 * Throws a readable error for invalid DSNs (called once at init, never on the hot path).
 */
export function parseDsn(dsn: string): Dsn {
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    throw new Error(`faro: invalid DSN "${dsn}"`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('faro: DSN must use http or https');
  }
  const publicKey = decodeURIComponent(url.username);
  if (!publicKey) throw new Error('faro: DSN is missing the public key (https://<key>@host/<id>)');
  const parts = url.pathname.split('/').filter(Boolean);
  const projectId = parts.pop();
  if (!projectId || !/^\d+$/.test(projectId)) {
    throw new Error('faro: DSN is missing the numeric project id (https://<key>@host/<id>)');
  }
  const prefix = parts.length > 0 ? `/${parts.join('/')}` : '';
  return { endpoint: `${url.origin}${prefix}/api/${projectId}/events`, publicKey, projectId };
}
