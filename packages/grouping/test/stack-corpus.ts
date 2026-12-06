import type { Frame } from '@faro/grouping';

/**
 * Stack parsing corpus. All stacks are synthetic but follow the exact formats emitted by each
 * engine. Add a case for every parser bug before fixing it.
 */
export interface StackCase {
  name: string;
  engine: 'v8' | 'gecko' | 'jsc';
  raw: string;
  type?: string;
  message?: string;
  frames: Frame[];
}

export const stackCorpus: StackCase[] = [
  {
    name: 'node: named function',
    engine: 'v8',
    raw: `TypeError: Cannot read properties of undefined (reading 'id')
    at getUser (/srv/app/src/users.js:42:17)
    at processTicksAndRejections (node:internal/process/task_queues:95:5)`,
    type: 'TypeError',
    message: "Cannot read properties of undefined (reading 'id')",
    frames: [
      { function: 'getUser', file: '/srv/app/src/users.js', line: 42, column: 17 },
      {
        function: 'processTicksAndRejections',
        file: 'node:internal/process/task_queues',
        line: 95,
        column: 5,
      },
    ],
  },
  {
    name: 'node: anonymous location-only frame',
    engine: 'v8',
    raw: `Error: boom
    at /srv/app/index.js:10:3`,
    type: 'Error',
    message: 'boom',
    frames: [{ file: '/srv/app/index.js', line: 10, column: 3 }],
  },
  {
    name: 'node: async frame',
    engine: 'v8',
    raw: `Error: db down
    at query (/srv/app/db.js:5:11)
    at async handler (/srv/app/routes.js:20:5)`,
    type: 'Error',
    message: 'db down',
    frames: [
      { function: 'query', file: '/srv/app/db.js', line: 5, column: 11 },
      { function: 'async handler', file: '/srv/app/routes.js', line: 20, column: 5 },
    ],
  },
  {
    name: 'node: constructor',
    engine: 'v8',
    raw: `RangeError: bad size
    at new Matrix (/srv/app/matrix.js:3:9)`,
    type: 'RangeError',
    message: 'bad size',
    frames: [{ function: 'new Matrix', file: '/srv/app/matrix.js', line: 3, column: 9 }],
  },
  {
    name: 'node: Object.<anonymous> module body',
    engine: 'v8',
    raw: `Error: x
    at Object.<anonymous> (/srv/app/main.js:1:7)
    at Module._compile (node:internal/modules/cjs/loader:1554:14)`,
    type: 'Error',
    message: 'x',
    frames: [
      { function: 'Object.<anonymous>', file: '/srv/app/main.js', line: 1, column: 7 },
      {
        function: 'Module._compile',
        file: 'node:internal/modules/cjs/loader',
        line: 1554,
        column: 14,
      },
    ],
  },
  {
    name: 'node: method alias',
    engine: 'v8',
    raw: `Error: x
    at Router.handle [as handle_request] (/srv/app/node_modules/express/lib/router/layer.js:95:5)`,
    type: 'Error',
    message: 'x',
    frames: [
      {
        function: 'Router.handle [as handle_request]',
        file: '/srv/app/node_modules/express/lib/router/layer.js',
        line: 95,
        column: 5,
      },
    ],
  },
  {
    name: 'node: Promise.all index frame',
    engine: 'v8',
    raw: `Error: x
    at load (/srv/app/a.js:1:1)
    at async Promise.all (index 0)`,
    type: 'Error',
    message: 'x',
    frames: [
      { function: 'load', file: '/srv/app/a.js', line: 1, column: 1 },
      { function: 'async Promise.all' },
    ],
  },
  {
    name: 'node: native and anonymous locations',
    engine: 'v8',
    raw: `Error: x
    at Array.map (native)
    at fn (<anonymous>)`,
    type: 'Error',
    message: 'x',
    frames: [{ function: 'Array.map' }, { function: 'fn' }],
  },
  {
    name: 'node: windows path',
    engine: 'v8',
    raw: `Error: x
    at run (C:\\Users\\dev\\app\\src\\run.js:12:4)
    at C:\\Users\\dev\\app\\index.js:2:1`,
    type: 'Error',
    message: 'x',
    frames: [
      { function: 'run', file: 'C:\\Users\\dev\\app\\src\\run.js', line: 12, column: 4 },
      { file: 'C:\\Users\\dev\\app\\index.js', line: 2, column: 1 },
    ],
  },
  {
    name: 'node: file URL (ESM)',
    engine: 'v8',
    raw: `Error: x
    at main (file:///srv/app/src/main.mjs:8:9)`,
    type: 'Error',
    message: 'x',
    frames: [{ function: 'main', file: 'file:///srv/app/src/main.mjs', line: 8, column: 9 }],
  },
  {
    name: 'v8: eval frame uses the eval site',
    engine: 'v8',
    raw: `Error: x
    at eval (eval at compile (/srv/app/tpl.js:30:12), <anonymous>:1:7)
    at render (/srv/app/tpl.js:40:3)`,
    type: 'Error',
    message: 'x',
    frames: [
      { function: 'eval', file: '/srv/app/tpl.js', line: 30, column: 12 },
      { function: 'render', file: '/srv/app/tpl.js', line: 40, column: 3 },
    ],
  },
  {
    name: 'v8: nested eval uses the innermost real location',
    engine: 'v8',
    raw: `Error: x
    at eval (eval at a (eval at b (/srv/app/x.js:1:2)), <anonymous>:1:1)`,
    type: 'Error',
    message: 'x',
    frames: [{ function: 'eval', file: '/srv/app/x.js', line: 1, column: 2 }],
  },
  {
    name: 'chrome: minified bundle with https URL',
    engine: 'v8',
    raw: `TypeError: e is not a function
    at t.onClick (https://shop.example/assets/app.3f9a1c.js:1:52310)
    at HTMLButtonElement.<anonymous> (https://shop.example/assets/vendor-ABCD1234.js:2:1044)`,
    type: 'TypeError',
    message: 'e is not a function',
    frames: [
      {
        function: 't.onClick',
        file: 'https://shop.example/assets/app.3f9a1c.js',
        line: 1,
        column: 52310,
      },
      {
        function: 'HTMLButtonElement.<anonymous>',
        file: 'https://shop.example/assets/vendor-ABCD1234.js',
        line: 2,
        column: 1044,
      },
    ],
  },
  {
    name: 'chrome: webpack URL',
    engine: 'v8',
    raw: `Error: x
    at Cart.render (webpack:///./src/Cart.tsx?:12:9)`,
    type: 'Error',
    message: 'x',
    frames: [{ function: 'Cart.render', file: 'webpack:///./src/Cart.tsx?', line: 12, column: 9 }],
  },
  {
    name: 'v8: multi-line message',
    engine: 'v8',
    raw: `Error: first line
second line
    at f (/srv/a.js:1:1)`,
    type: 'Error',
    message: 'first line\nsecond line',
    frames: [{ function: 'f', file: '/srv/a.js', line: 1, column: 1 }],
  },
  {
    name: 'v8: custom error class name',
    engine: 'v8',
    raw: `ValidationFailedError: email is required
    at validate (/srv/app/v.js:3:9)`,
    type: 'ValidationFailedError',
    message: 'email is required',
    frames: [{ function: 'validate', file: '/srv/app/v.js', line: 3, column: 9 }],
  },
  {
    name: 'v8: header without type',
    engine: 'v8',
    raw: `something bad happened
    at f (/srv/a.js:1:1)`,
    message: 'something bad happened',
    frames: [{ function: 'f', file: '/srv/a.js', line: 1, column: 1 }],
  },
  {
    name: 'firefox: named and anonymous functions',
    engine: 'gecko',
    raw: `onClick@https://shop.example/assets/app.js:10:15
@https://shop.example/assets/app.js:20:1`,
    frames: [
      { function: 'onClick', file: 'https://shop.example/assets/app.js', line: 10, column: 15 },
      { file: 'https://shop.example/assets/app.js', line: 20, column: 1 },
    ],
  },
  {
    name: 'firefox: nested anonymous marker',
    engine: 'gecko',
    raw: `load/<@https://shop.example/app.js:5:7
load@https://shop.example/app.js:4:3`,
    frames: [
      { function: 'load/<', file: 'https://shop.example/app.js', line: 5, column: 7 },
      { function: 'load', file: 'https://shop.example/app.js', line: 4, column: 3 },
    ],
  },
  {
    name: 'firefox: eval frame',
    engine: 'gecko',
    raw: `evil@https://shop.example/app.js line 42 > eval:1:5
run@https://shop.example/app.js:42:3`,
    frames: [
      { function: 'evil', file: 'https://shop.example/app.js', line: 42 },
      { function: 'run', file: 'https://shop.example/app.js', line: 42, column: 3 },
    ],
  },
  {
    name: 'firefox: Function constructor frame',
    engine: 'gecko',
    raw: `anonymous@https://shop.example/app.js line 7 > Function:1:1`,
    frames: [{ function: 'anonymous', file: 'https://shop.example/app.js', line: 7 }],
  },
  {
    name: 'firefox: async marker',
    engine: 'gecko',
    raw: `fetchUser@https://shop.example/app.js:3:9
async*init@https://shop.example/app.js:9:3`,
    frames: [
      { function: 'fetchUser', file: 'https://shop.example/app.js', line: 3, column: 9 },
      { function: 'async*init', file: 'https://shop.example/app.js', line: 9, column: 3 },
    ],
  },
  {
    name: 'safari: global code and native frames',
    engine: 'jsc',
    raw: `handle@https://shop.example/app.js:12:22
forEach@[native code]
global code@https://shop.example/app.js:30:8`,
    frames: [
      { function: 'handle', file: 'https://shop.example/app.js', line: 12, column: 22 },
      { function: 'forEach' },
      { function: 'global code', file: 'https://shop.example/app.js', line: 30, column: 8 },
    ],
  },
  {
    name: 'safari: module code without column',
    engine: 'jsc',
    raw: `module code@https://shop.example/app.mjs:4`,
    frames: [{ function: 'module code', file: 'https://shop.example/app.mjs', line: 4 }],
  },
  {
    name: 'safari: port in URL',
    engine: 'jsc',
    raw: `start@http://localhost:5173/src/main.ts:8:3`,
    frames: [{ function: 'start', file: 'http://localhost:5173/src/main.ts', line: 8, column: 3 }],
  },
  {
    name: 'empty stack',
    engine: 'v8',
    raw: '',
    frames: [],
  },
  {
    name: 'header only',
    engine: 'v8',
    raw: 'Error: no frames',
    type: 'Error',
    message: 'no frames',
    frames: [],
  },
];
