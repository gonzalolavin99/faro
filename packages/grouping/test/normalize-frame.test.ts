import { describe, expect, it } from 'vitest';
import { isInApp, normalizeFile, normalizeFrame, normalizeFunction } from '@faro/grouping';

describe('normalizeFile', () => {
  it.each([
    [
      'strips cache-busting hash (dot)',
      'https://shop.example/assets/app.3f9a1c.js',
      'assets/app.js',
    ],
    ['strips cache-busting hash (dash, upper)', '/assets/chunk-ABCD1234.js', 'assets/chunk.js'],
    [
      'strips long content hash',
      '/static/js/main.a1b2c3d4e5f6.chunk.js',
      'static/js/main.chunk.js',
    ],
    ['keeps .min', '/vendor/lib.min.js', 'vendor/lib.min.js'],
    ['keeps version numbers', '/vendor/jquery-3.7.1.js', 'vendor/jquery-3.7.1.js'],
    ['keeps words without digits', '/a/react-dom.development.js', 'a/react-dom.development.js'],
    ['strips query and hash', '/assets/app.js?v=12#x', 'assets/app.js'],
    ['strips origin with port', 'http://localhost:5173/src/main.ts', 'src/main.ts'],
    ['webpack:/// prefix', 'webpack:///./src/Cart.tsx', 'src/Cart.tsx'],
    ['webpack://name/ prefix', 'webpack://my-app/./src/Cart.tsx?abcd', 'src/Cart.tsx'],
    ['file:// URL', 'file:///srv/app/src/main.mjs', 'srv/app/src/main.mjs'],
    ['windows separators', 'C:\\app\\src\\run.js', 'C:/app/src/run.js'],
    [
      'keeps node: internals',
      'node:internal/process/task_queues',
      'node:internal/process/task_queues',
    ],
    [
      'drops install location before node_modules',
      '/home/ci/work/app/node_modules/express/lib/router.js',
      'node_modules/express/lib/router.js',
    ],
  ])('%s', (_name, input, expected) => {
    expect(normalizeFile(input)).toBe(expected);
  });

  it('strips project roots (posix and windows)', () => {
    expect(normalizeFile('/srv/app/src/a.ts', { roots: ['/srv/app'] })).toBe('src/a.ts');
    expect(normalizeFile('/srv/app/src/a.ts', { roots: ['/srv/app/'] })).toBe('src/a.ts');
    expect(normalizeFile('C:\\app\\src\\a.ts', { roots: ['C:\\app'] })).toBe('src/a.ts');
    expect(normalizeFile('file:///C:/app/src/a.ts', { roots: ['C:/app'] })).toBe('src/a.ts');
    expect(normalizeFile('/srv/application/a.ts', { roots: ['/srv/app'] })).toBe(
      'srv/application/a.ts',
    );
  });

  it('gives the same result for the same file across deploy paths', () => {
    const a = normalizeFile('/home/x/app/src/a.ts', { roots: ['/home/x/app'] });
    const b = normalizeFile('/srv/release-42/src/a.ts', { roots: ['/srv/release-42'] });
    expect(a).toBe(b);
  });
});

describe('normalizeFunction', () => {
  it.each([
    ['async handler', 'handler'],
    ['async*init', 'init'],
    ['new Matrix', 'Matrix'],
    ['Router.handle [as handle_request]', 'Router.handle'],
    ['load/<', 'load'],
    ['load/</<', 'load'],
    ['Object.<anonymous>', undefined],
    ['Object.getUser', 'getUser'],
    ['Module._compile', '_compile'],
    ['exports.handler', 'handler'],
    ['HTMLButtonElement.<anonymous>', 'HTMLButtonElement'],
    ['<anonymous>', undefined],
    ['global code', undefined],
    ['eval', undefined],
    ['', undefined],
    ['t.onClick', 't.onClick'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeFunction(input)).toBe(expected);
  });

  it('passes undefined through', () => {
    expect(normalizeFunction(undefined)).toBeUndefined();
  });
});

describe('isInApp', () => {
  it.each([
    ['src/a.ts', true],
    ['assets/app.js', true],
    ['node_modules/express/lib/router.js', false],
    ['node:internal/modules/cjs/loader', false],
    ['internal/process/task_queues', false],
    ['[native code]', false],
    ['chrome-extension://abc/content.js', false],
    [undefined, false],
  ])('%s → %s', (file, expected) => {
    expect(isInApp(file)).toBe(expected);
  });
});

describe('normalizeFrame', () => {
  it('drops line and column', () => {
    const f = normalizeFrame(
      { file: '/srv/app/src/a.ts', function: 'f', line: 1, column: 2 },
      {
        roots: ['/srv/app'],
      },
    );
    expect(f).toEqual({ file: 'src/a.ts', function: 'f', inApp: true });
  });

  it('respects an SDK-provided inApp flag', () => {
    expect(normalizeFrame({ file: 'src/a.ts', inApp: false }).inApp).toBe(false);
    expect(normalizeFrame({ file: 'node_modules/x/y.js', inApp: true }).inApp).toBe(true);
  });

  it('infers inApp when missing', () => {
    expect(normalizeFrame({ file: '/x/node_modules/y/z.js' }).inApp).toBe(false);
    expect(normalizeFrame({ function: 'f' }).inApp).toBe(false);
  });
});
