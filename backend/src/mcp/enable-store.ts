import { mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

/**
 * 本地设置文件：与 MCP 服务配置（.craft/mcp.json）放在同一目录，
 * 但职责不同 —— mcp.json 描述「有哪些服务」，这里记录「要不要启用 MCP」。
 *
 * 为什么不塞进 mcp.json：那是用户手写的服务清单，
 * 混进开关状态会让用户以为要手改 JSON 才能开关，而界面已经提供了开关。
 */
export const CRAFT_SETTINGS_RELATIVE = path.join('.craft', 'settings.json');

export interface CraftSettings {
  /** MCP 外部工具是否启用。缺省视为 false（第三方代码默认不信任）。 */
  mcpEnabled?: boolean;
}

function settingsPath(root: string): string {
  return path.join(root, CRAFT_SETTINGS_RELATIVE);
}

/**
 * 读设置。文件不存在 / 损坏一律当作默认值（不启用），
 * 不让一个坏 JSON 把整个功能挡死。
 */
export async function readCraftSettings(root: string): Promise<CraftSettings> {
  try {
    const raw = await readFile(settingsPath(root), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const mcpEnabled = (parsed as CraftSettings).mcpEnabled;
    return typeof mcpEnabled === 'boolean' ? { mcpEnabled } : {};
  } catch {
    return {};
  }
}

/** 读「MCP 是否启用」，缺省 false。 */
export async function readMcpEnabled(root: string): Promise<boolean> {
  return (await readCraftSettings(root)).mcpEnabled === true;
}

/**
 * 写「MCP 是否启用」。保留文件里其它字段，只改这一项。
 * 目录不存在时自动创建（.craft 可能还不存在）。
 */
export async function writeMcpEnabled(root: string, enabled: boolean): Promise<void> {
  const file = settingsPath(root);
  const current = await readCraftSettings(root);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ ...current, mcpEnabled: enabled }, null, 2) + '\n', 'utf8');
}
