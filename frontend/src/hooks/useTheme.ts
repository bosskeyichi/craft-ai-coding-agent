import { useEffect, useState } from 'react';

export type Theme = 'light' | 'dark';
const KEY = 'coding-agent-theme';

/** 首帧主题：已保存的偏好优先；没有保存时默认深色 IDE（Trae/VS Code 标志形态），跟随系统改为可选。 */
function readTheme(): Theme {
  try {
    const saved = window.localStorage.getItem(KEY);
    if (saved === 'dark' || saved === 'light') return saved;
    return 'dark';
  } catch {
    return 'dark';
  }
}

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    try {
      window.localStorage.setItem(KEY, theme);
    } catch {
      // 隐私模式下不持久化也不影响当前会话。
    }
  }, [theme]);
  const toggle = () => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  return { theme, setTheme, toggle };
}

/** 主题名给界面用：状态条与命令面板提示当前档位。 */
export function themeLabel(theme: Theme): string {
  return theme === 'dark' ? '深色' : '浅色';
}
