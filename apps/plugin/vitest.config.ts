import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: { siyuan: '\0siyuan-test-host' } },
  plugins: [{
    enforce: 'pre',
    name: 'siyuan-test-host',
    // SDK 只有类型声明，运行时由思源注入；提供虚拟入口让测试自行 mock 宿主。
    resolveId(id) { if (id === '\0siyuan-test-host') return id; },
    load(id) { if (id === '\0siyuan-test-host') return 'export {}'; },
  }],
});
