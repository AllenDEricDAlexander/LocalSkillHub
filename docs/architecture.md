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

## 领域分包目录布局

### 前端 `src/`

| 包路径 | 职责 |
| --- | --- |
| `src/main.tsx`、`src/app/` | 应用启动入口、路由壳层 `App.tsx`、全局工作区上下文 `state.ts` 与基础主题样式 |
| `src/platform/` | Tauri 原生 IPC 桥接 `api.ts`、核心领域类型与 15 工具跨平台路径计算 `toolPaths.ts` |
| `src/components/` | 通用 UI 原语 `ui.tsx`、分层矢量徽标 `LayerMark.tsx`、工具与项目共享目录选择器 `ToolSelect.tsx` |
| `src/library/` | 资源检索与多维分组模型 `catalog.ts`、网格/列表视图 `CatalogView.tsx`、本地新建/批量编辑器 `LocalEditorModal.tsx`、扫描导入弹窗 `LocalImportModal.tsx`、详情抽屉 `ResourceSheet.tsx`、维护方式切换 `ResourceGroupDialog.tsx` 与标签管理 `TagManagerModal.tsx` |
| `src/sources/` | 上游坐标与差异比对模型 `upstream.ts`、并发检查 Hook `useUpstream.ts`、上游导入与拉取弹窗 `Sources.tsx` 及仓库筛选器 `UpstreamFilter.tsx` |
| `src/assignments/` | 动态分组订阅状态机 `assignmentModel.ts`、15 工具与通用目录分配工作台 `AssignmentsWorkbench.tsx`、项目管理 `ProjectsPage.tsx`、快速分配弹窗 `AssignPicker.tsx`、多设备 MAC 路径绑定与智能扫描 `DeviceBindingsModal.tsx` 及链接同步弹窗 `LinkSyncModal.tsx` |
| `src/management/` | 操作审计与一键回滚 `HistoryPage.tsx`、Git 同步工作台 `GitPage.tsx`、本机工具路径设置 `SettingsPage.tsx` |
| `src/usage/` | 小时/日/月统计聚合与多维资源分布模型 `usageStats.ts`、统计分析看板 `UsagePage.tsx` |
| `src/hooks/` | 15 工具调用监控 Hook 自动绑定与解绑管理 `HooksPage.tsx` |
| `src/ecosystem/` | 15 工具独立默认提示词工作台 `PromptsPage.tsx`、集中式 MCP 服务与密钥隔离增量同步工作台 `McpPage.tsx`、Plugin / Extension 软链管理工作台 `PluginsPage.tsx` |

### 后端 `src-tauri/src/`

| 包路径 | 职责 |
| --- | --- |
| `src-tauri/src/main.rs`、`lib.rs` | 5 行精简二进制入口、无窗口 `cli` 预分流、单实例与应用插件装配 |
| `src-tauri/src/commands.rs`、`workspace.rs` | Tauri IPC 命令处理器、工作区校验、`workspace.json` 记忆与阻塞任务并发计数保护 |
| `src-tauri/src/ops/` | 核心 `Hub` 与 35 项强类型操作分发器 `mod.rs`、进程内可重入锁 + `.local/workspace.lock` 跨进程文件锁 `lock.rs` 及集成测试 `tests.rs` |
| `src-tauri/src/cli/` | 原生命令行参数解析与执行器（与 `./localskillhub` 共享同一二进制） |
| `src-tauri/src/catalog/` | 资源解析与原子批量 CRUD `mod.rs`、全局标签管理 `tags.rs`、SQLite 快照 v4 导出 `snapshot.rs` |
| `src-tauri/src/upstream/` | HTTPS 安全重定向与兼容 SHA-1（40 位）/ SHA-256（64 位）Git 引用解析 `fetch.rs`、分组差异预览、拉取备份及本地/Fork 维护切换 `mod.rs` |
| `src-tauri/src/config/` | 15 工具默认配置 `tool_profiles.rs`、硬件 MAC 识别 `device_id.rs`、`targets/` 按需落盘、多设备项目路径记忆与智能扫描、整组动态订阅 `mod.rs` |
| `src-tauri/src/distribution/` | 物理路径合并计划、版本校验、SQLite `IMMEDIATE` + `SAVEPOINT` 事务建链、原件接管备份与精确回滚 |
| `src-tauri/src/usage/` | 增量扫描 Codex 与 Claude Code 本机 JSONL 会话日志，写入 `.local/usage.sqlite` |
| `src-tauri/src/sync/` | 凭证脱敏与私钥拦截、限定 `library/` 与 `targets/` 范围的发布、支持 `devices.toml` 自动合并的快进拉取 |
| `src-tauri/src/prompts/` | 15 工具全局与项目级默认提示词（`CLAUDE.md` / `AGENTS.md` / `GEMINI.md` / `copilot-instructions.md` 等）独立托管与备份同步 |
| `src-tauri/src/mcp/` | MCP 服务定义托管、本机 `.local/mcp-secrets.toml` 密钥隔离及 JSON / TOML / YAML 多格式无损增量合并引擎 |
| `src-tauri/src/plugins/` | 多生态 Plugin / Extension 清单识别、入库与跨工具目录软链分发引擎 |
| `src-tauri/src/bundle/` | 无 Git 纯本地资源库初始化、单文件 `.zip` 离线迁移包导出（默认脱敏 / 可选带密钥）、冲突预览与合并/覆盖恢复 |

## 单二进制桌面与 CLI 并发

React 静态资源由 Vite 构建并直接嵌入 Tauri Rust 二进制，无需任何 Python 运行时、PyInstaller 侧车或本地 HTTP 服务。

- **桌面调用**：前端通过 `invoke("hub", { operation, data })` 直接调用同进程 Rust 引擎（在 `tokio::task::spawn_blocking` 线程池中执行，绝不阻塞 UI 渲染）。
- **无窗口 CLI**：可执行文件在初始化单实例插件和窗口前识别 `cli` 参数，直接在同一二进制内运行 `cli::run_from_env` 并以标准退出码退出，即使桌面窗口正在运行也不会抢夺焦点。
- **跨进程互斥**：`WorkspaceLock` 同时结合进程内可重入锁与每个资源库的 `.local/workspace.lock` 操作系统文件锁；上游下载阶段先释放工作区锁，落盘前重新校验版本与文件指纹。

## 数据布局

个人资源库仅需包含 `library/` 目录即可打开，`targets/` 目录与分配清单会在首次保存分配、项目或设备路径时自动按需生成（应用源码仓库自身不提交空的 `targets/`）：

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
  mcp/<slug>/
    mcp.toml                  # 跨工具 MCP 服务配置（私密值仅保留键名，真值存于 .local/mcp-secrets.toml）
  plugin/<slug>/
    meta.toml
    payload/<name>            # 插件目录包或单文件 JS/TS 扩展
  prompts/
    global/<tool>.md          # 各工具独立的全局默认提示词
    projects/<id>/<tool>.md   # 各工具独立的项目级默认提示词
targets/
  global.toml                 # 全局直接分配 (assignments) 与分组动态订阅 (group_assignments)
  mcp.toml                    # 全局与项目级 MCP 工具分配清单
  plugins.toml                # 全局与项目级 Plugin 工具分配清单
  order.toml                  # 全局生效的工具、Skill/Subagent、分组、MCP 与 Plugin 自定义排序清单
  devices.toml                # 基于 MAC 地址的多设备项目路径与工具目录映射
  projects/<id>.toml          # 项目级分配清单
.local/                       # Git 忽略的本机状态
  workspace.lock
  device.toml
  mcp-secrets.toml            # 本机私密 MCP 环境变量与请求头（0600 权限，不入 Git，可选打包进离线迁移 ZIP）
  mcp-state.json              # 本机已写入各工具的受管 MCP 服务名索引
  plugin-state.json           # 本机受管 Plugin 软链接索引
  state.sqlite                # 本机受管软链接与可回滚事件历史
  usage.sqlite                # 本机调用统计索引
  backups/
  upstream-preview/
  upstream-backups/
  resource-group-backups/
  trash/
```
