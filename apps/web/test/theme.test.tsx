// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { THEME_KEY } from '../src/theme';
import { fakeApi, ME, renderApp } from './helpers';

// jsdom's URL is not Node's: build file paths from strings.
const here = dirname(fileURLToPath(import.meta.url));

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('theme switch', () => {
  it('applies and remembers light/dark, and "system" removes the override', async () => {
    fakeApi({
      'GET /auth/me': () => ({ body: { ...ME, projects: [] } }),
    });
    renderApp(<App />, '/');
    const select = await screen.findByLabelText<HTMLSelectElement>('Theme');
    expect(select.value).toBe('system');
    fireEvent.change(select, { target: { value: 'dark' } });
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(localStorage.getItem(THEME_KEY)).toBe('dark');
    fireEvent.change(select, { target: { value: 'system' } });
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(localStorage.getItem(THEME_KEY)).toBeNull();
  });

  it('starts from the saved choice', async () => {
    localStorage.setItem(THEME_KEY, 'light');
    fakeApi({ 'GET /auth/me': () => ({ body: { ...ME, projects: [] } }) });
    renderApp(<App />, '/');
    expect((await screen.findByLabelText<HTMLSelectElement>('Theme')).value).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('the pre-paint script reads the same storage key', () => {
    const script = readFileSync(join(here, '../public/theme-init.js'), 'utf8');
    expect(script).toContain(`'${THEME_KEY}'`);
  });
});

// ---- WCAG 2.2 AA contrast of the theme tokens ----

const css = readFileSync(join(here, '../src/styles.css'), 'utf8');

function tokens(block: string): Record<string, string> {
  return Object.fromEntries(
    [...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1]!, m[2]!]),
  );
}

function blockAfter(selector: string): string {
  const start = css.indexOf(selector);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf('}', start));
}

const light = tokens(blockAfter(':root {'));
const darkSystem = tokens(blockAfter(":root:not([data-theme='light']) {"));
const darkChosen = tokens(blockAfter(":root[data-theme='dark'] {"));

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Text/background pairs used in styles.css. */
const TEXT_PAIRS: [string, string][] = [
  ['fg', 'bg'],
  ['fg', 'surface'],
  ['muted', 'bg'],
  ['muted', 'surface'],
  ['accent', 'bg'],
  ['accent', 'surface'],
  ['accent-fg', 'accent'],
  ['badge-fg', 'badge-bg'],
  ['warn-fg', 'warn-bg'],
  ['error-fg', 'error-bg'],
  ...(['fatal', 'error', 'warning', 'info'] as const).map((l): [string, string] => [
    `level-${l}-fg`,
    `level-${l}-bg`,
  ]),
];

describe('theme contrast (WCAG 2.2 AA)', () => {
  it('both dark blocks define the same tokens', () => {
    expect(darkChosen).toEqual(darkSystem);
    expect(Object.keys(darkSystem).sort()).toEqual(Object.keys(light).sort());
  });

  it('checks the formula on known values', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
  });

  for (const [name, t] of [
    ['light', light],
    ['dark', darkSystem],
  ] as const) {
    it.each(TEXT_PAIRS)(`${name}: --%s on --%s is at least 4.5:1`, (fg, bg) => {
      expect(t[fg], fg).toBeDefined();
      expect(t[bg], bg).toBeDefined();
      expect(contrast(t[fg]!, t[bg]!)).toBeGreaterThanOrEqual(4.5);
    });

    it(`${name}: focus ring and sparkline bars are at least 3:1 (non-text, WCAG 1.4.11)`, () => {
      for (const k of ['focus', 'spark']) {
        expect(contrast(t[k]!, t.bg!), k).toBeGreaterThanOrEqual(3);
        expect(contrast(t[k]!, t.surface!), k).toBeGreaterThanOrEqual(3);
      }
    });
  }
});
