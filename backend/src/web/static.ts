import fs from 'node:fs/promises';
import path from 'node:path';
import { WorkspacePathError, resolveInside } from '../workspace/safe-path';

/**
 * 静态托管（阶段一 B）：只服务 frontend/dist 下的普通文件，后端不再返回内联 HTML。
 *
 * 边界：
 * - 请求路径先 URL 解码再 resolveInside 到产物目录内，越界与编码逃逸一律 404，不回显真实路径；
 * - 产物目录本身可为绝对路径（桌面壳场景：产物在安装包里、工作区在用户数据目录），
 *   相对路径仍限制在工作区内，保持既有语义；
 * - 只读普通文件：目录与符号链接不服务，避免通过软链跳出产物目录；
 * - 不做 SPA 回退、目录索引、gzip、缓存协商与 Range，产物只有几百 KB。
 */

/** 前端产物目录（工作区相对路径）：与 package.json 的 frontend/ 工程一一对应。 */
export const FRONTEND_DIST_DIR = 'frontend/dist';

/** 入口文件：GET / 与 GET /index.html 都映射到它。 */
export const FRONTEND_INDEX_FILE = 'index.html';

/** 未构建产物时的稳定错误码：前端与运维脚本据此提示先 build。 */
export const FRONTEND_NOT_BUILT = 'FRONTEND_NOT_BUILT';

const NOT_BUILT_MESSAGE = `前端产物不存在：先运行 npm --prefix frontend run build，再访问 /`;

/** 扩展名 → content-type 白名单；未命中的扩展名回退二进制流，不猜类型。 */
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/** 命中文件：正常响应体。 */
export interface StaticFile {
  status: 200;
  contentType: string;
  body: Buffer;
}

/** 未命中：404，缺产物时带 FRONTEND_NOT_BUILT 与可操作提示。 */
export interface StaticMiss {
  status: 404;
  code: string;
  message: string;
}

export type StaticResult = StaticFile | StaticMiss;

export interface StaticServerOptions {
  /** 工作区根目录：产物目录按它解析，保证与其余端点同一套路径语义。 */
  root: string;
  /** 产物目录（工作区相对路径），默认 frontend/dist。 */
  distDir?: string;
}

/** 按扩展名给 content-type；未知扩展名回退二进制流。 */
export function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

/** 把请求路径映射为产物目录内的相对路径：'/' 与 '/index.html' 都落到入口文件。 */
export function toDistRelativePath(pathname: string): string {
  const trimmed = pathname === '/' || pathname === '' ? '' : pathname.replace(/^\/+/, '');
  if (trimmed === '' || trimmed === 'index.html') return FRONTEND_INDEX_FILE;
  return trimmed;
}

/**
 * 创建静态托管器：serveStatic(pathname) 返回 200 文件体或 404 结果。
 * 不抛异常：调用方（server.ts）只负责把结果写进响应。
 */
export function createStaticServer(
  options: StaticServerOptions,
): { distDir: string; serveStatic: (pathname: string) => Promise<StaticResult> } {
  // 静态产物是只读资源，允许在 workspace 之外：
  // 桌面壳的前端产物在安装包 resources/app/frontend/dist，而工作区是用户数据目录，
  // 两者不在同一棵树。传绝对路径时直接用；相对路径仍按 workspace 解析以保持既有语义与安全。
  const requested = options.distDir ?? FRONTEND_DIST_DIR;
  const distDir = path.isAbsolute(requested)
    ? path.resolve(requested)
    : resolveInside(options.root, requested);

  async function serveStatic(pathname: string): Promise<StaticResult> {
    const relative = toDistRelativePath(pathname);

    // 1) URL 解码失败（畸形百分号编码）直接按未找到处理，不再参与路径拼接。
    let decoded: string;
    try {
      decoded = decodeURIComponent(relative);
    } catch {
      return {
        status: 404,
        code: 'NOT_FOUND',
        message: `静态资源不存在：${pathname}`,
      };
    }

    // 2) 与工具同源的越界校验：'../' 与绝对路径直接拒绝。
    let absolute: string;
    try {
      absolute = resolveInside(distDir, decoded);
    } catch (error) {
      if (error instanceof WorkspacePathError) {
        return {
          status: 404,
          code: 'NOT_FOUND',
          message: `静态资源不存在：${pathname}`,
        };
      }
      throw error;
    }

    // 3) 只有普通文件可服务：目录与符号链接一律 404。
    let stat;
    try {
      stat = await fs.lstat(absolute);
    } catch {
      return missFor(pathname);
    }
    if (!stat.isFile()) return missFor(pathname);

    const body = await fs.readFile(absolute);
    return { status: 200, contentType: contentTypeFor(absolute), body };
  }

  /** 缺产物时给可操作提示，其余未命中给通用 404，都不回显绝对路径。 */
  async function missFor(pathname: string): Promise<StaticMiss> {
    try {
      await fs.access(path.join(distDir, FRONTEND_INDEX_FILE));
    } catch {
      return { status: 404, code: FRONTEND_NOT_BUILT, message: NOT_BUILT_MESSAGE };
    }
    return { status: 404, code: 'NOT_FOUND', message: `静态资源不存在：${pathname}` };
  }

  return { distDir, serveStatic };
}
