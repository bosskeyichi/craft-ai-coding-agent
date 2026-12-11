import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * 开发期把 /api 代理到本机后端（默认 8787），前端只发同源请求：
 * - 浏览器里没有跨域配置，也不需要 CORS 头；
 * - 构建产物是纯静态文件，可由任意静态服务器托管。
 */
export default defineConfig({
  plugins: [react()],
  /* base:'./'：构建产物 index.html 引用 ./assets/*（相对路径）。桌面壳回退 loadFile 时
     file:// 协议下绝对路径 /assets/* 会解析到盘符根导致 404 黑屏；相对路径让
     loadFile 与后端 http 托管两种模式都能正确加载。 */
  base: './',
  // shadcn 组件按 @/components/... 引入，别名与 tsconfig 的 paths 保持一致。
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', changeOrigin: false },
    },
  },
  // preview 服务同样把 /api 代理到后端，便于用构建产物做真实冒烟。
  preview: {
    port: 4173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    /* 分包：首屏之外的重组件已由 App 用 React.lazy 拆成独立 chunk，
       这里再把第三方依赖按「体积来源」切成稳定的 vendor 块，
       避免首屏主 chunk 把 React、编辑器内核、Radix 原语与图标全背在身上。
       只影响打包产物划分，不改任何运行时代码。 */
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          // 编辑器内核：CodeMirror 运行时与高亮基础设施（首屏不需要，随 workspace 视图加载）。
          if (
            id.includes('@codemirror/state') ||
            id.includes('@codemirror/view') ||
            id.includes('@codemirror/commands') ||
            id.includes('@codemirror/language') ||
            id.includes('@codemirror/search') ||
            id.includes('@lezer/highlight') ||
            id.includes('@lezer/common') ||
            id.includes('style-mod') ||
            id.includes('w3c-keyname') ||
            id.includes('crelt')
          ) {
            return 'codemirror-core';
          }
          // 语言解析器：按后缀切换的六套语法，体量大且只在打开文件时才会用到。
          if (id.includes('@codemirror/lang-') || id.includes('@lezer/')) {
            return 'codemirror-lang';
          }
          if (id.includes('/node_modules/react/') || id.includes('/node_modules/react-dom/') || id.includes('/node_modules/scheduler/')) {
            return 'react-vendor';
          }
          if (id.includes('@radix-ui')) return 'radix';
          if (id.includes('lucide-react')) return 'icons';
          // 其余第三方依赖不单独成块：并入引用它的入口/懒加载块，
          // 否则会出现 vendor ↔ codemirror 这类互相引用的循环 chunk。
          return undefined;
        },
      },
    },
  },
});
