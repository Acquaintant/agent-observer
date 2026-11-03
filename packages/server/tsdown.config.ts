import { defineConfig } from 'tsdown';

export default defineConfig({
  // The worker entry is loaded with `new Worker(new URL('./ingest-worker.mjs', import.meta.url))`.
  entry: { index: 'src/index.ts', 'ingest-worker': 'src/ingest-worker.ts' },
  format: 'esm',
  platform: 'node',
  dts: true,
  sourcemap: true,
  clean: true,
});
