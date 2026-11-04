import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Resolve workspace packages to their TypeScript sources (see the "source"
    // export condition in each package.json), so tests never need a build first.
    conditions: ['source'],
  },
  // Tests run in Vite's SSR (node) environment, which resolves with its own conditions.
  ssr: {
    resolve: {
      conditions: ['source'],
      externalConditions: ['source'],
    },
  },
  test: {
    include: [
      'packages/*/{src,test}/**/*.test.ts',
      'apps/*/{src,test}/**/*.test.{ts,tsx}',
      'scripts/**/*.test.ts',
    ],
    environment: 'node',
    passWithNoTests: false,
    // The idempotency matrix and fixture ingests are CPU-bound; leave headroom when the machine
    // is busy (parallel files, other work) so a slow run is not a failure.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
