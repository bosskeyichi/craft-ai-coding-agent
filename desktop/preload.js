/**
 * 最小 preload：只读版本与运行模式，不含任何文件系统或进程能力。
 * contextIsolation 开启后，这里通过 contextBridge 暴露的对象才是页面唯一的外部通道。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('codingAgentDesktop', {
  /**
   * 选择工作区文件夹（系统原生对话框）。
   * 只暴露「弹窗并返回路径」这一件事，不给页面任意文件系统能力：
   * 真正读写仍由后端按所选目录的边界处理，避免把 Electron 的文件权限交给页面。
   * 返回 null 表示用户取消。
   */
  chooseWorkspace: () => ipcRenderer.invoke('workspace:choose'),
  /** 切换工作区：主进程会重启后端并让窗口重新加载，成功后返回新的绝对路径。 */
  switchWorkspace: (dir) => ipcRenderer.invoke('workspace:switch', dir),
  /** 桌面壳标识：前端可据此决定是否显示「桌面端」相关提示。 */
  isDesktop: true,
  /** Electron / Chrome / Node 版本，仅用于问题反馈，不含机器信息。 */
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
});
