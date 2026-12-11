import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 打包配置守卫。
 *
 * 这条测试是为了一个问题记录而写的：给后端加 WebSocket 之后，`ws` 被 esbuild
 * 内联进 cli.mjs，而 ws 内部用 CommonJS 的 require('events')。esbuild 的 ESM 产物
 * 里那行变成 throw Error('Dynamic require of "events" is not supported')，
 * 后端一启动就崩 —— 桌面端表现为**整窗黑屏**（后端起不来，回退路径也没救回来）。
 *
 * 单元测试全绿也没发现，因为测试跑的是 TS 源码，从不经过 bundle。
 * 所以这里直接断言打包配置本身。
 */

const DESKTOP = path.join(__dirname, '..', 'desktop');
const read = (name: string): string => fs.readFileSync(path.join(DESKTOP, name), 'utf8');
const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
const builder = read('electron-builder.json');

describe('打包守卫 · 原生与 CJS 依赖必须 external', () => {
  it('bundle:backend 把 ws / node-pty / better-sqlite3 / web-tree-sitter 都设为 external', () => {
    const script = pkg.scripts['bundle:backend'];
    expect(script, '缺少 bundle:backend 脚本').toBeTruthy();
    /*
     * 这四个都不能内联：
     * - ws：内部 require('events')，ESM bundle 里会 throw
     * - node-pty / better-sqlite3：原生 .node，必须运行时按路径加载
     * - web-tree-sitter：wasm 相对路径加载
     */
    for (const dep of ['ws', 'node-pty', 'better-sqlite3', 'web-tree-sitter']) {
      expect(script, `${dep} 必须 --external，否则 ESM 产物会在运行期崩`).toContain(`--external:${dep}`);
    }
    // 产物必须是 ESM 且被 GUI 进程直接 import，格式别乱改。
    expect(script).toContain('--format=esm');
  });

  it('electron-builder 把 external 的依赖真的拷进 app/node_modules', () => {
    for (const dep of ['ws', 'node-pty', 'better-sqlite3', 'web-tree-sitter']) {
      expect(builder, `extraResources 必须带上 ${dep}`).toContain(`node_modules/${dep}`);
    }
    // native 模块的二进制目录不能漏，否则运行期 "Cannot find module ... .node"
    expect(builder).toContain('prebuilds/win32-x64');
  });

  it('portable 固定解压目录：避免多实例并发解压导致 DLL 缺失', () => {
    /*
     * 问题记录：实测「由于找不到 ffmpeg.dll，无法继续执行代码」。
     * 92MB 便携版解压要 6–9 秒，这段时间窗口不出来，用户会再双击一次；
     * 默认每次用随机临时目录，两个实例并发解压，先启动的实例可能加载到
     * 尚未写完的 DLL。固定 unpackDirName 让同版本复用同一份解压结果。
     */
    expect(builder, 'portable 必须指定 unpackDirName').toContain('"unpackDirName"');
    // 值不能是空串：空值等于没设，仍会退回随机临时目录。
    expect(builder).toMatch(/"unpackDirName":\s*"[^"]+"/);
  });

  it('ws 是零依赖包，拷 package.json + index.js + lib 就够', () => {
    const wsPkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'ws', 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    // 若哪天 ws 引入了传递依赖，上面的 filter 就会漏拷 —— 这条断言给出明确信号。
    expect(Object.keys(wsPkg.dependencies ?? {})).toHaveLength(0);
  });
});
