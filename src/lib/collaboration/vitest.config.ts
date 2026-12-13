import { defineConfig } from 'vitest/config';
import app from '../../../vitest.app.config';

export default defineConfig({
  ...app,
  test: { ...app.test, include: ['src/lib/collaboration/*.spec.ts'] },
});
