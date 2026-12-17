import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { include: ['src/lib/editor/*.perf.ts'], environment: 'jsdom' } });
