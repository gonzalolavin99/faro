import { describe, expect, it } from 'vitest';
import { parseDsn } from '@faro/sdk-core';

describe('parseDsn', () => {
  it('parses key, host and project id', () => {
    expect(parseDsn('https://fpk_abc@faro.example.com/42')).toEqual({
      endpoint: 'https://faro.example.com/api/42/events',
      publicKey: 'fpk_abc',
      projectId: '42',
    });
  });
  it('keeps ports and path prefixes', () => {
    expect(parseDsn('http://k@localhost:3000/faro/7').endpoint).toBe(
      'http://localhost:3000/faro/api/7/events',
    );
  });
  it.each([
    ['not a url'],
    ['ftp://k@host/1'],
    ['https://host/1'],
    ['https://k@host/'],
    ['https://k@host/abc'],
  ])('rejects %s', (dsn) => {
    expect(() => parseDsn(dsn)).toThrow(/faro:/);
  });
});
