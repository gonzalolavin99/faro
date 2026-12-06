import { describe, expect, it } from 'vitest';
import { safePreview, toException } from '@faro/sdk-core';

const allInApp = () => true;

describe('toException', () => {
  it('keeps type, message, parsed frames and the raw stack', () => {
    function inner(): never {
      throw new TypeError('bad thing');
    }
    let err: unknown;
    try {
      inner();
    } catch (e) {
      err = e;
    }
    const ex = toException(err, allInApp);
    expect(ex.type).toBe('TypeError');
    expect(ex.message).toBe('bad thing');
    expect(ex.stack[0]).toMatchObject({ function: 'inner', inApp: true });
    expect(ex.rawStack).toContain('bad thing');
  });

  it('uses custom error class names', () => {
    class PaymentDeclinedError extends Error {
      override name = 'PaymentDeclinedError';
    }
    expect(toException(new PaymentDeclinedError('no'), allInApp).type).toBe('PaymentDeclinedError');
  });

  it('follows Error.cause with a depth limit and survives cycles', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    (a as { cause?: unknown }).cause = b; // cycle
    const ex = toException(new Error('top', { cause: b }), allInApp);
    let depth = 0;
    for (let c = ex.cause; c; c = c.cause) depth++;
    expect(depth).toBe(5);
    expect(ex.cause?.message).toBe('b');
  });

  it('turns non-errors into NonError with a safe preview', () => {
    expect(toException('boom', allInApp)).toEqual({ type: 'NonError', message: 'boom', stack: [] });
    expect(toException({ code: 7 }, allInApp).message).toBe('{"code":7}');
    expect(toException(null, allInApp).message).toBe('null');
    expect(toException(undefined, allInApp).message).toBe('undefined');
  });

  it('handles hostile objects', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('trap');
        },
      },
    );
    expect(() => toException(hostile, allInApp)).not.toThrow();
    const getter = Object.defineProperty(new Error('x'), 'stack', {
      get() {
        throw new Error('no stack for you');
      },
    });
    expect(toException(getter, allInApp).message).toBe('x');
  });
});

describe('safePreview', () => {
  it('bounds and survives anything', () => {
    const circ: Record<string, unknown> = {};
    circ.self = circ;
    expect(safePreview(circ)).toBe('{"self":"[Circular]"}');
    expect(safePreview(10n)).toBe('10');
    expect(safePreview(Symbol('s'))).toBe('Symbol(s)');
    expect(safePreview('x'.repeat(10_000))).toHaveLength(500);
  });
});
