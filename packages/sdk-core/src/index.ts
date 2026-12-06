export { Client, type CaptureContext, type ClientOptions, type PlatformHooks } from './client.js';
export { parseDsn, type Dsn } from './dsn.js';
export { safePreview, toException } from './exception.js';
export {
  BatchTransport,
  type SendResult,
  type Sender,
  type TransportOptions,
  type TransportStats,
} from './transport.js';
export { uuid4 } from './uuid.js';
export type { Breadcrumb, FaroEvent, Level } from '@faro/protocol/sdk';
