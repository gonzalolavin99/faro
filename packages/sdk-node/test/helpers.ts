import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import type { FaroEvent } from '@faro/sdk-node';

export interface Received {
  headers: IncomingMessage['headers'];
  events: FaroEvent[];
}

/** Minimal fake faro ingest endpoint. */
export async function fakeFaro(status = 202): Promise<{
  dsn: string;
  received: Received[];
  close(): Promise<void>;
}> {
  const received: Received[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let body = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') body = gunzipSync(body);
      received.push({
        headers: req.headers,
        events: JSON.parse(body.toString('utf8')) as FaroEvent[],
      });
      res.writeHead(status).end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    dsn: `http://fpk_node@127.0.0.1:${String(port)}/9`,
    received,
    close: () =>
      new Promise<void>((r) =>
        server.close(() => {
          r();
        }),
      ),
  };
}
