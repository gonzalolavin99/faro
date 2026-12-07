// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { describeElement, parseUserAgent } from '@faro/sdk-browser';

describe('parseUserAgent', () => {
  it.each([
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      { browser: { name: 'Chrome', version: '131' }, os: { name: 'Windows' } },
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      { browser: { name: 'Edge', version: '131' }, os: { name: 'Windows' } },
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:133.0) Gecko/20100101 Firefox/133.0',
      { browser: { name: 'Firefox', version: '133' }, os: { name: 'macOS' } },
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      { browser: { name: 'Safari', version: '18' }, os: { name: 'iOS' } },
    ],
    [
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      { browser: { name: 'Chrome', version: '131' }, os: { name: 'Android' } },
    ],
  ])('%s', (ua, expected) => {
    expect(parseUserAgent(ua)).toEqual(expected);
  });

  it('returns nothing for unknown agents', () => {
    expect(parseUserAgent('curl/8.0')).toEqual({});
  });
});

describe('describeElement', () => {
  it('describes tag, id, classes and one identifying attribute, never text', () => {
    document.body.innerHTML =
      '<form id="checkout" class="card"><div class="row big extra more"><button type="submit" class="btn primary">Pay 4111 1111 1111 1111</button></div></form>';
    const button = document.querySelector('button');
    const d = describeElement(button);
    expect(d).toBe('form#checkout.card > div.row.big.extra > button.btn.primary[type="submit"]');
    expect(d).not.toContain('4111');
  });
});
