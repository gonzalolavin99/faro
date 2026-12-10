import { defaultClientConditions, defaultServerConditions } from 'vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Resolve workspace packages to their TypeScript sources (see the "source" export condition),
  // so tests never depend on a previous build.
  ssr: { resolve: { conditions: ['source', ...defaultServerConditions] } },
  // Tests in a browser-like environment (jsdom) resolve through the client environment.
  environments: { client: { resolve: { conditions: ['source', ...defaultClientConditions] } } },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**', 'apps/*/src/**'],
      reporter: ['text-summary', 'lcov'],
    },
  },
});
