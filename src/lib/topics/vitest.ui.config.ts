/** 文件职责：在浏览器条件下独立运行主题备份组件测试，不侵入主编辑器集成测试配置。 */
import { defineConfig } from 'vitest/config';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  plugins: [svelte({ hot: false })],
  resolve: { conditions: ['browser'] },
  test: {
    include: ['src/lib/topics/*.spec.ts'],
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'http://localhost/', pretendToBeVisual: true } },
    testTimeout: 10000,
    hookTimeout: 10000,
  },
});
