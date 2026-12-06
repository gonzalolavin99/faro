import type { FingerprintInput, Frame } from '@faro/grouping';

/**
 * Grouping corpus: synthetic events labelled with the issue they *should* belong to.
 * Same `group` ⇒ same fingerprint; different `group` ⇒ different fingerprint.
 * Project roots used for every case: see `ROOTS`.
 */
export interface GroupingCase {
  id: string;
  group: string;
  why: string;
  event: FingerprintInput;
}

export const ROOTS = ['/srv/app', '/home/ci/work/app', 'C:\\build\\app'];

const fr = (file: string, fn?: string, line = 1, column = 1): Frame =>
  fn === undefined ? { file, line, column } : { file, function: fn, line, column };
const ex = (type: string, message: string, stack: Frame[]): FingerprintInput => ({
  exception: { type, message, stack },
});
const msg = (message: string, fingerprint?: string[]): FingerprintInput =>
  fingerprint ? { message, fingerprint } : { message };
const EXPRESS = (root: string, v = ''): Frame[] => [
  fr(
    `${root}/node_modules/express${v}/lib/router/layer.js`,
    'Layer.handle [as handle_request]',
    95,
    5,
  ),
  fr(`${root}/node_modules/express${v}/lib/router/route.js`, 'next', 149, 13),
];

export const groupingCorpus: GroupingCase[] = [
  // G1 — node TypeError in getUser: line numbers, deploy roots and async markers must not matter.
  {
    id: 'g1-a',
    group: 'g1',
    why: 'baseline',
    event: ex('TypeError', "Cannot read properties of undefined (reading 'id')", [
      fr('/srv/app/src/users.ts', 'getUser', 42, 17),
      fr('/srv/app/src/routes.ts', 'async handler', 10, 3),
      ...EXPRESS('/srv/app'),
    ]),
  },
  {
    id: 'g1-b',
    group: 'g1',
    why: 'new release moved lines',
    event: ex('TypeError', "Cannot read properties of undefined (reading 'id')", [
      fr('/srv/app/src/users.ts', 'getUser', 47, 9),
      fr('/srv/app/src/routes.ts', 'async handler', 12, 3),
      ...EXPRESS('/srv/app'),
    ]),
  },
  {
    id: 'g1-c',
    group: 'g1',
    why: 'different deploy root',
    event: ex('TypeError', "Cannot read properties of undefined (reading 'id')", [
      fr('/home/ci/work/app/src/users.ts', 'getUser', 42, 17),
      fr('/home/ci/work/app/src/routes.ts', 'handler', 10, 3),
      ...EXPRESS('/home/ci/work/app'),
    ]),
  },
  {
    id: 'g1-d',
    group: 'g1',
    why: 'message mentions another property, same code path',
    event: ex('TypeError', "Cannot read properties of undefined (reading 'email')", [
      fr('/srv/app/src/users.ts', 'getUser', 43, 2),
      fr('/srv/app/src/routes.ts', 'handler', 10, 3),
    ]),
  },
  {
    id: 'g1-e',
    group: 'g1',
    why: 'only rawStack sent (server-side parsing)',
    event: {
      exception: {
        type: 'TypeError',
        message: "Cannot read properties of undefined (reading 'id')",
        stack: [],
        rawStack:
          "TypeError: Cannot read properties of undefined (reading 'id')\n    at getUser (/srv/app/src/users.ts:44:1)\n    at async handler (/srv/app/src/routes.ts:10:3)",
      },
    },
  },

  // G2 — same message as G1 but a different function: different bug.
  {
    id: 'g2-a',
    group: 'g2',
    why: 'same message, other in-app function',
    event: ex('TypeError', "Cannot read properties of undefined (reading 'id')", [
      fr('/srv/app/src/orders.ts', 'createOrder', 8, 1),
      fr('/srv/app/src/routes.ts', 'handler', 30, 3),
    ]),
  },
  {
    id: 'g2-b',
    group: 'g2',
    why: 'line change',
    event: ex('TypeError', "Cannot read properties of undefined (reading 'id')", [
      fr('/srv/app/src/orders.ts', 'createOrder', 11, 5),
      fr('/srv/app/src/routes.ts', 'handler', 31, 3),
    ]),
  },
  {
    id: 'g2-c',
    group: 'g2',
    why: 'windows build of the same app',
    event: ex('TypeError', "Cannot read properties of undefined (reading 'id')", [
      fr('C:\\build\\app\\src\\orders.ts', 'createOrder', 8, 1),
      fr('C:\\build\\app\\src\\routes.ts', 'handler', 30, 3),
    ]),
  },

  // G3 — same frames as G1 but a different exception type.
  {
    id: 'g3-a',
    group: 'g3',
    why: 'RangeError at the G1 location',
    event: ex('RangeError', 'Invalid array length', [
      fr('/srv/app/src/users.ts', 'getUser', 42, 17),
      fr('/srv/app/src/routes.ts', 'handler', 10, 3),
    ]),
  },
  {
    id: 'g3-b',
    group: 'g3',
    why: 'different length in message',
    event: ex('RangeError', 'Invalid array length -1', [
      fr('/srv/app/src/users.ts', 'getUser', 50, 1),
      fr('/srv/app/src/routes.ts', 'handler', 10, 3),
    ]),
  },
  {
    id: 'g3-c',
    group: 'g3',
    why: 'other root',
    event: ex('RangeError', 'Invalid array length', [
      fr('/home/ci/work/app/src/users.ts', 'getUser', 42, 17),
      fr('/home/ci/work/app/src/routes.ts', 'handler', 10, 3),
    ]),
  },

  // G4 — same top frame as G1 but called from a different place (different call path).
  {
    id: 'g4-a',
    group: 'g4',
    why: 'getUser called from the admin route',
    event: ex('TypeError', "Cannot read properties of undefined (reading 'id')", [
      fr('/srv/app/src/users.ts', 'getUser', 42, 17),
      fr('/srv/app/src/admin.ts', 'listAdmins', 5, 3),
    ]),
  },
  {
    id: 'g4-b',
    group: 'g4',
    why: 'line change',
    event: ex('TypeError', "Cannot read properties of undefined (reading 'id')", [
      fr('/srv/app/src/users.ts', 'getUser', 40, 1),
      fr('/srv/app/src/admin.ts', 'listAdmins', 6, 3),
    ]),
  },
  {
    id: 'g4-c',
    group: 'g4',
    why: 'more vendor frames below',
    event: ex('TypeError', "Cannot read properties of undefined (reading 'id')", [
      fr('/srv/app/src/users.ts', 'getUser', 42, 17),
      fr('/srv/app/src/admin.ts', 'listAdmins', 5, 3),
      ...EXPRESS('/srv/app', '-5'),
    ]),
  },

  // G5 — browser minified bundle: cache-busting hashes and columns change every deploy.
  {
    id: 'g5-a',
    group: 'g5',
    why: 'baseline',
    event: ex('TypeError', 'e is not a function', [
      fr('https://shop.example/assets/app.3f9a1c.js', 't.onClick', 1, 52310),
      fr(
        'https://shop.example/assets/vendor-ABCD1234.js',
        'HTMLButtonElement.<anonymous>',
        2,
        1044,
      ),
    ]),
  },
  {
    id: 'g5-b',
    group: 'g5',
    why: 'new deploy hash and column',
    event: ex('TypeError', 'e is not a function', [
      fr('https://shop.example/assets/app.88aa77.js', 't.onClick', 1, 52999),
      fr(
        'https://shop.example/assets/vendor-EFGH5678.js',
        'HTMLButtonElement.<anonymous>',
        2,
        1044,
      ),
    ]),
  },
  {
    id: 'g5-c',
    group: 'g5',
    why: 'served from a CDN origin with query string',
    event: ex('TypeError', 'e is not a function', [
      fr('https://cdn.example.net/assets/app.12ab34.js?v=3', 't.onClick', 1, 52310),
      fr(
        'https://cdn.example.net/assets/vendor-IJKL9012.js',
        'HTMLButtonElement.<anonymous>',
        2,
        1,
      ),
    ]),
  },

  // G6 — same bug seen in Chrome and Firefox.
  {
    id: 'g6-a',
    group: 'g6',
    why: 'chrome',
    event: ex('Error', 'cart failed', [
      fr('https://shop.example/src/cart.js', 'load', 10, 5),
      fr('https://shop.example/src/main.js', 'start', 3, 1),
    ]),
  },
  {
    id: 'g6-b',
    group: 'g6',
    why: 'firefox nested anonymous marker',
    event: ex('Error', 'cart failed', [
      fr('https://shop.example/src/cart.js', 'load/<', 10, 7),
      fr('https://shop.example/src/main.js', 'start', 3, 1),
    ]),
  },
  {
    id: 'g6-c',
    group: 'g6',
    why: 'firefox async marker',
    event: ex('Error', 'cart failed', [
      fr('https://shop.example/src/cart.js', 'load', 11, 1),
      fr('https://shop.example/src/main.js', 'async*start', 3, 1),
    ]),
  },

  // G7 — only vendor frames → message-based; IPs/ports vary.
  {
    id: 'g7-a',
    group: 'g7',
    why: 'baseline',
    event: ex('Error', 'connect ECONNREFUSED 10.0.0.12:5432', [
      fr('/srv/app/node_modules/pg/lib/client.js', 'Client._connect', 132, 9),
      fr('node:net', 'TCPConnectWrap.afterConnect', 1, 1),
    ]),
  },
  {
    id: 'g7-b',
    group: 'g7',
    why: 'other replica IP',
    event: ex('Error', 'connect ECONNREFUSED 10.0.0.13:5433', [
      fr('/srv/app/node_modules/pg/lib/client.js', 'Client._connect', 140, 9),
    ]),
  },
  {
    id: 'g7-c',
    group: 'g7',
    why: 'no frames at all',
    event: ex('Error', 'connect ECONNREFUSED 192.168.1.20:5432', []),
  },

  // G8 — different vendor-only message: different issue.
  {
    id: 'g8-a',
    group: 'g8',
    why: 'DNS failure',
    event: ex('Error', 'getaddrinfo ENOTFOUND db.internal', [
      fr('/srv/app/node_modules/pg/lib/client.js', 'Client._connect', 132, 9),
    ]),
  },
  {
    id: 'g8-b',
    group: 'g8',
    why: 'same, other install path',
    event: ex('Error', 'getaddrinfo ENOTFOUND db.internal', [
      fr('/home/ci/work/app/node_modules/pg/lib/client.js', 'Client._connect', 133, 1),
    ]),
  },
  {
    id: 'g8-c',
    group: 'g8',
    why: 'no frames',
    event: ex('Error', 'getaddrinfo ENOTFOUND db.internal', []),
  },

  // G9 — captureMessage with numbers.
  { id: 'g9-a', group: 'g9', why: 'baseline', event: msg('Checkout took 12s') },
  { id: 'g9-b', group: 'g9', why: 'other duration', event: msg('Checkout took 15s') },
  { id: 'g9-c', group: 'g9', why: 'decimal duration', event: msg('Checkout took 10.5s') },

  // G10 — different captureMessage text.
  { id: 'g10-a', group: 'g10', why: 'baseline', event: msg('Payment provider down') },
  { id: 'g10-b', group: 'g10', why: 'extra whitespace', event: msg('Payment  provider down ') },
  { id: 'g10-c', group: 'g10', why: 'trailing newline', event: msg('Payment provider down\n') },

  // G11 — custom fingerprint overrides everything.
  {
    id: 'g11-a',
    group: 'g11',
    why: 'custom key on an exception',
    event: {
      ...ex('TimeoutError', 'took 31s', [fr('/srv/app/src/pay.ts', 'charge', 3, 1)]),
      fingerprint: ['payments-timeout'],
    },
  },
  {
    id: 'g11-b',
    group: 'g11',
    why: 'custom key, different code',
    event: {
      ...ex('AbortError', 'aborted', [fr('/srv/app/src/refund.ts', 'refund', 9, 1)]),
      fingerprint: ['payments-timeout'],
    },
  },
  {
    id: 'g11-c',
    group: 'g11',
    why: 'custom key on a message event',
    event: msg('slow payment', ['payments-timeout']),
  },

  // G12/G13 — custom fingerprint combined with the default: split by tenant.
  {
    id: 'g12-a',
    group: 'g12',
    why: 'tenant a',
    event: {
      ...ex('Error', 'quota', [fr('/srv/app/src/q.ts', 'check', 1, 1)]),
      fingerprint: ['{{ default }}', 'tenant-a'],
    },
  },
  {
    id: 'g12-b',
    group: 'g12',
    why: 'tenant a, lines moved',
    event: {
      ...ex('Error', 'quota', [fr('/srv/app/src/q.ts', 'check', 9, 9)]),
      fingerprint: ['{{ default }}', 'tenant-a'],
    },
  },
  {
    id: 'g12-c',
    group: 'g12',
    why: 'tenant a, other root',
    event: {
      ...ex('Error', 'quota', [fr('/home/ci/work/app/src/q.ts', 'check', 1, 1)]),
      fingerprint: ['{{ default }}', 'tenant-a'],
    },
  },
  {
    id: 'g13-a',
    group: 'g13',
    why: 'tenant b',
    event: {
      ...ex('Error', 'quota', [fr('/srv/app/src/q.ts', 'check', 1, 1)]),
      fingerprint: ['{{ default }}', 'tenant-b'],
    },
  },
  {
    id: 'g13-b',
    group: 'g13',
    why: 'tenant b, lines moved',
    event: {
      ...ex('Error', 'quota', [fr('/srv/app/src/q.ts', 'check', 2, 2)]),
      fingerprint: ['{{ default }}', 'tenant-b'],
    },
  },
  {
    id: 'g13-c',
    group: 'g13',
    why: 'tenant b, message changed',
    event: {
      ...ex('Error', 'quota 2', [fr('/srv/app/src/q.ts', 'check', 2, 2)]),
      fingerprint: ['{{ default }}', 'tenant-b'],
    },
  },

  // G14 — differences below the top 5 in-app frames do not split issues.
  {
    id: 'g14-a',
    group: 'g14',
    why: 'deep stack A',
    event: ex(
      'Error',
      'parse',
      ['p1', 'p2', 'p3', 'p4', 'p5', 'caller-a'].map((f, i) =>
        fr(`/srv/app/src/parser/${f}.ts`, f, i + 1, 1),
      ),
    ),
  },
  {
    id: 'g14-b',
    group: 'g14',
    why: 'deep stack, 6th frame differs',
    event: ex(
      'Error',
      'parse',
      ['p1', 'p2', 'p3', 'p4', 'p5', 'caller-b'].map((f, i) =>
        fr(`/srv/app/src/parser/${f}.ts`, f, i + 1, 1),
      ),
    ),
  },
  {
    id: 'g14-c',
    group: 'g14',
    why: 'deep stack, 7 frames',
    event: ex(
      'Error',
      'parse',
      ['p1', 'p2', 'p3', 'p4', 'p5', 'x', 'y'].map((f, i) =>
        fr(`/srv/app/src/parser/${f}.ts`, f, i + 9, 1),
      ),
    ),
  },

  // G15 — module-level code (Object.<anonymous>) in a script.
  {
    id: 'g15-a',
    group: 'g15',
    why: 'baseline',
    event: ex('Error', 'missing env FOO', [
      fr('/srv/app/scripts/seed.js', 'Object.<anonymous>', 3, 7),
      fr('node:internal/modules/cjs/loader', 'Module._compile', 1554, 14),
    ]),
  },
  {
    id: 'g15-b',
    group: 'g15',
    why: 'line change',
    event: ex('Error', 'missing env BAR', [
      fr('/srv/app/scripts/seed.js', 'Object.<anonymous>', 5, 7),
      fr('node:internal/modules/cjs/loader', 'Module._compile', 1600, 1),
    ]),
  },
  {
    id: 'g15-c',
    group: 'g15',
    why: 'ESM file URL',
    event: ex('Error', 'missing env FOO', [fr('file:///srv/app/scripts/seed.js', undefined, 3, 7)]),
  },

  // G16 — webpack dev-server URLs.
  {
    id: 'g16-a',
    group: 'g16',
    why: 'webpack:///',
    event: ex('Error', 'render', [fr('webpack:///./src/Cart.tsx', 'Cart.render', 12, 9)]),
  },
  {
    id: 'g16-b',
    group: 'g16',
    why: 'webpack://name/',
    event: ex('Error', 'render', [
      fr('webpack://my-app/./src/Cart.tsx?a1b2', 'Cart.render', 14, 1),
    ]),
  },
  {
    id: 'g16-c',
    group: 'g16',
    why: 'production path after source maps',
    event: ex('Error', 'render', [fr('src/Cart.tsx', 'Cart.render', 12, 9)]),
  },

  // G17 — non-Error throwables without frames → message.
  {
    id: 'g17-a',
    group: 'g17',
    why: 'thrown string',
    event: ex('NonError', 'something went wrong', []),
  },
  {
    id: 'g17-b',
    group: 'g17',
    why: 'thrown string, extra spaces',
    event: ex('NonError', ' something  went wrong', []),
  },
  {
    id: 'g17-c',
    group: 'g17',
    why: 'thrown string, vendor frame',
    event: ex('NonError', 'something went wrong', [
      fr('/srv/app/node_modules/x/index.js', 'x', 1, 1),
    ]),
  },

  // G18 — empty error: type only.
  { id: 'g18-a', group: 'g18', why: 'no message, no frames', event: ex('AbortError', '', []) },
  { id: 'g18-b', group: 'g18', why: 'whitespace message', event: ex('AbortError', '   ', []) },
  {
    id: 'g18-c',
    group: 'g18',
    why: 'frames without file or function',
    event: ex('AbortError', '', [{ line: 3 }, { column: 2 }]),
  },

  // G19 — UUIDs and ids in messages, no in-app frames.
  {
    id: 'g19-a',
    group: 'g19',
    why: 'uuid',
    event: ex('NotFoundError', 'Order 9f1c2b8e-4c1a-4f7e-9a51-0d7c3a1b2c3d not found', []),
  },
  {
    id: 'g19-b',
    group: 'g19',
    why: 'other uuid',
    event: ex('NotFoundError', 'Order 00000000-1111-4222-8333-444444444444 not found', []),
  },
  {
    id: 'g19-c',
    group: 'g19',
    why: 'upper-case uuid',
    event: ex('NotFoundError', 'Order 9F1C2B8E-4C1A-4F7E-9A51-0D7C3A1B2C3D not found', []),
  },

  // G20 — same message as G19 but a different type.
  {
    id: 'g20-a',
    group: 'g20',
    why: 'different type',
    event: ex('Error', 'Order 1234 not found', []),
  },
  {
    id: 'g20-b',
    group: 'g20',
    why: 'different type, other number',
    event: ex('Error', 'Order 77 not found', []),
  },

  // G21 — SDK-provided inApp flags win over path heuristics (monorepo linked package).
  {
    id: 'g21-a',
    group: 'g21',
    why: 'linked workspace package flagged in-app',
    event: ex('Error', 'bad config', [
      { ...fr('/srv/app/node_modules/@acme/config/index.js', 'load', 3, 1), inApp: true },
      fr('/srv/app/node_modules/x/y.js', 'z', 1, 1),
    ]),
  },
  {
    id: 'g21-b',
    group: 'g21',
    why: 'same, other install path',
    event: ex('Error', 'bad config 2', [
      { ...fr('/home/ci/work/app/node_modules/@acme/config/index.js', 'load', 9, 1), inApp: true },
    ]),
  },

  // G22 — exported function receivers.
  {
    id: 'g22-a',
    group: 'g22',
    why: 'exports receiver',
    event: ex('Error', 'x', [fr('/srv/app/src/lambda.js', 'exports.handler', 3, 1)]),
  },
  {
    id: 'g22-b',
    group: 'g22',
    why: 'Object receiver',
    event: ex('Error', 'x', [fr('/srv/app/src/lambda.js', 'Object.handler', 3, 1)]),
  },
  {
    id: 'g22-c',
    group: 'g22',
    why: 'plain name',
    event: ex('Error', 'y', [fr('/srv/app/src/lambda.js', 'handler', 4, 1)]),
  },
];
