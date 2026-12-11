# 更新日志

本项目版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.1.0] - 2026-12-11

首个公开版本。

### 新增

- 五阶段七工具 Agent 内核：`list_dir` / `glob` / `grep` / `read` / `write` / `edit` / `bash`
- 三种接入方式：进程内宿主 API、HTTP + SSE、TypeScript SDK
- CLI 与 Web 界面，支持一次性任务、交互式会话与 Web 实时对话
- 可插拔 Provider：离线演示、脚本化、OpenAI 兼容网关（含本地 Ollama）
- 文件快照回滚、append-only 事件日志、会话恢复与分叉
- 桌面端：Electron 打包的免安装程序

### 设计要点

- 工具集刻意收敛为 7 个，不提供 rename / move / delete 等文件动词，统一走 bash
- 任务完成只由模型声明，内核负责止损（步数上限、无进展检测、格式熔断）
- 结果核验基于磁盘真实状态与命令退出码，不采信模型自称完成
