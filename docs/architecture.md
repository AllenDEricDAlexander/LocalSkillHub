# LocalSkillHub 架构

## 资源归属

每台设备持有一个独立的资源仓库克隆（例如个人的 `MyHub`）。Skill 本体和 Subagent TOML 都归资源仓库管理，各 AI 工具目录只放指向当前资源库克隆的符号链接。导入外部文件是一次明确的入库操作，之后分发、更新和撤销都围绕链接进行。

```mermaid
flowchart TB
    subgraph repo["GitHub 资源仓库 (如 MyHub)"]
        main["main · 资源、分配与设备清单"] -->|Actions| snapshot["catalog · catalog.sqlite"]
    end
    subgraph device["每台设备 · 纯原生 Tauri 2 单二进制"]
        ui["React · src/"] -->|Tauri IPC invoke| rust["Rust 宿主与原生引擎 · src-tauri/src/"]
        cli["内置无窗口 CLI · localskillhub cli"] --> rust
        rust -->|原生窗口| picker["目录/文件选择 · 剪贴板 · 资源定位"]
        rust --> git["Git 同步"]
        rust --> sources["上游检查与差异预览 (SHA-1 / SHA-256)"]
        sources -->|HTTPS 下载| upstream["公开 GitHub 仓库 / SkillHub 包"]
        sources -->|确认后写入| files["资源仓库克隆 · library / targets"]
        git <-->|检查、快进拉取、发布| main
        git <--> files
        rust <--> files
        rust <--> local[".local · workspace.lock / state.sqlite / usage.sqlite"]
        rust -->|按计划维护| globalLink["全局符号链接"]
        rust -->|按计划维护| projectLink["项目符号链接"]
        globalLink -->|指向| files
        projectLink -->|指向| files
    end
```

## 标准 Tauri 2 目录布局

| 边界 | 实现位置 | 职责 |
| --- | --- | --- |
| 桌面界面 | `src/`、`index.html`、`vite.config.ts` | 资源卡片和嵌套集合、批量分配、分组订阅、项目与多设备绑定、同步、统计、历史和本机设置 |
| Tauri 宿主入口 | `src-tauri/src/main.rs`、`workspace.rs` | 原生窗口、单实例、工作区偏好 `workspace.json`、无窗口 `cli` 分流与阻塞任务调度 |
| 核心引擎与分发调度 | `src-tauri/src/hub/mod.rs`、`workspace_lock.rs` | 35 项强类型操作分发、进程内可重入锁与跨进程 `.local/workspace.lock` 文件锁 |
| 命令行入口 | `src-tauri/src/hub/cli.rs`、`./localskillhub` | 解析命令参数，从文件或标准输入接收数据，输出 UTF-8 JSON，与桌面端共享同一套 Rust 操作 |
| 资源库与标签 | `src-tauri/src/hub/catalog.rs` | 解析 YAML 与 TOML、单条与原子批量创建、扫描导入、标签 CRUD、移入回收站、导出 SQLite 快照 v4 |
| 上游发现与分组 | `src-tauri/src/hub/upstream_fetch.rs`、`upstream.rs` | HTTPS 安全重定向、兼容 SHA-1（40 位）与 SHA-256（64 位）Git 引用解析、分组预览、拉取备份、切换本地维护或 GitHub Fork |
| 配置与多设备路径 | `src-tauri/src/hub/tool_profiles.rs`、`device_id.rs`、`config.rs` | 15 工具默认路径、MAC 硬件地址识别、`targets/devices.toml` 多设备项目路径记忆与智能扫描、整组动态订阅 |
| 软链接与回滚 | `src-tauri/src/hub/links.rs` | 物理路径合并计划、版本校验、SQLite `IMMEDIATE` + `SAVEPOINT` 事务建链、原件接管备份与精确回滚 |
| 调用统计 | `src-tauri/src/hub/usage.rs` | 增量扫描 Codex 与 Claude Code 本机 JSONL 会话日志，写入 `.local/usage.sqlite` |
| Git 同步 | `src-tauri/src/hub/git_sync.rs` | 凭证脱敏与私钥拦截、限定 `library/` 与 `targets/` 范围的发布、支持 `devices.toml` 自动合并的快进拉取 |

## 单二进制桌面与 CLI 并发

React 静态资源由 Vite 构建并直接嵌入 Tauri Rust 二进制，无需任何 Python 运行时、PyInstaller 侧车或本地 HTTP 服务。

- **桌面调用**：前端通过 `invoke("hub", { operation, data })` 直接调用同进程 Rust 引擎（在 `tokio::task::spawn_blocking` 线程池中执行，绝不阻塞 UI 渲染）。
- **无窗口 CLI**：可执行文件在初始化单实例插件和窗口前识别 `cli` 参数，直接在同一二进制内运行 `hub::cli::run_from_env` 并以标准退出码退出，即使桌面窗口正在运行也不会抢夺焦点。
- **跨进程互斥**：`WorkspaceLock` 同时结合进程内可重入锁与每个资源库的 `.local/workspace.lock` 操作系统文件锁；上游下载阶段先释放工作区锁，落盘前重新校验版本与文件指纹。

## 数据布局

```text
library/
  tags.toml                   # 可选全局标签表
  github/<owner>/<repo>/<channel>/<原始相对目录>/SKILL.md
  github/<owner>/<repo>/<channel>/<原始相对路径>.toml
  skillhub/<包名>/<channel>/<原始相对目录>/SKILL.md
  skill/<slug>/
    meta.toml                 # 已关联上游时仅存 meta.toml；本地资源同级存放 <name>/SKILL.md
  subagent/<slug>/
    meta.toml
    <name>.toml
targets/
  global.toml                 # 全局直接分配 (assignments) 与分组动态订阅 (group_assignments)
  devices.toml                # 基于 MAC 地址的多设备项目路径与工具目录映射
  projects/<id>.toml          # 项目级分配清单
.local/                       # Git 忽略的本机状态
  workspace.lock
  device.toml
  state.sqlite                # 本机受管软链接与可回滚事件历史
  usage.sqlite                # 本机调用统计索引
  backups/
  upstream-preview/
  upstream-backups/
  resource-group-backups/
  trash/
```
