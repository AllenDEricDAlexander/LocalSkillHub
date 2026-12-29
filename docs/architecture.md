# LocalSkillHub 架构

## 资源归属

每台设备持有一个仓库克隆。Skill 本体和 Subagent TOML 都归仓库管理。工具目录只放指向当前克隆的符号链接。导入外部文件是一次明确的入库操作，之后分发、更新和撤销都围绕链接进行。

```mermaid
flowchart TB
    subgraph repo["GitHub"]
        main["main · 代码、资源、分配清单"] -->|Actions| snapshot["catalog · catalog.sqlite"]
    end
    subgraph device["每台设备"]
        ui["React · 系统 WebView"] -->|invoke| desktop["Tauri 2 · Rust"]
        desktop -->|原生窗口| picker["选择目录与文件 · 复制与定位"]
        desktop <-->|标准输入输出 · JSON Lines| api["随应用打包的 Python 引擎"]
        api --> app["资源管理与链接计划"]
        cli["源码与桌面 CLI"] --> api
        api --> git["Git 同步"]
        api --> sources["上游检查与差异预览"]
        sources -->|查询和下载| upstream["公开 GitHub 仓库 / SkillHub 包"]
        sources -->|确认后写入| files
        git <-->|检查、快进拉取、发布| main
        git <--> files["本机克隆 · library / targets"]
        app <--> files
        app <--> local[".local · device.toml / state.sqlite"]
        app -->|按计划维护| globalLink["全局符号链接"]
        app -->|按计划维护| projectLink["项目符号链接"]
        globalLink -->|指向| files
        projectLink -->|指向| files
    end
```

| 边界 | 实现 | 职责 |
| --- | --- | --- |
| 桌面界面 | `frontend/src/` | 资源卡片和列表、批量分配、项目绑定、计划确认、同步、历史和本机设置 |
| 桌面宿主 | `frontend/src-tauri/src/` | 原生窗口、单实例、工作区位置、进程生命周期和命令转发 |
| 本地引擎 | `backend/hub/worker.py`、`operations.py`、`core.py` | 验证请求、串行处理本机变更、组合文件和数据库状态 |
| 命令行 | `localskillhub`、`cli.py`、`cli_resources.py` | 从文件或标准输入接收命令，输出 JSON，复用桌面操作 |
| 资源库 | `catalog.py`、`local_batch.py` | 解析 YAML 和 TOML、导入完整资源、编辑、移到回收目录、输出 SQLite 快照 |
| 上游更新 | `source_binding.py`、`upstream.py`、`upstream_fetch.py`、`upstream_batch.py` | 来源关联、归档校验、内容比对、分组预览、批量拉取与备份 |
| 维护分组 | `resource_groups.py` | 本地自定义分组、切换 GitHub fork、原地保留资源路径和链接 |
| 调用统计 | `usage_events.py`、`usage.py` | 提取结构化事件、匹配库内资源、增量索引、近期明细与按日汇总 |
| 配置 | `tool_profiles.py`、`config.py` | 校验项目 ID、工具清单、本机绝对路径和保留文件名 |
| 链接 | `links.py` | 生成计划、版本校验、创建或移除链接、接管、失败恢复、回滚 |
| 同步 | `git_sync.py` | 本地状态、手动 fetch、快进拉取、限定资源范围的 Git 发布 |

## 桌面运行方式

React 和本地字体由 Vite 构建成静态文件并嵌入 Tauri 桌面包。系统 WebView 通过 `invoke` 调用 Rust 命令，运行时不启动 HTTP 服务。宿主提供目录与 TOML 选择、打开库内目录、写入剪贴板和打开受限来源地址。前端没有通用命令执行接口。GitHub 和 SkillHub 上游链接在系统浏览器中打开。

本地引擎由 PyInstaller 为目标平台和架构打包。macOS 将引擎和依赖放在已签名应用的 `Contents/Resources/engine/` 中，避免每次启动重复解压。Windows 和 Linux 以 [Tauri 外部二进制](https://v2.tauri.app/develop/sidecar/) 的形式安装在主程序旁边。宿主只从固定的应用路径启动引擎。每个资源库会话有一个持久引擎。双方通过独立的标准输入、输出管道传输换行分隔的 UTF-8 JSON，按请求 ID 关联并发结果。例如读取目录使用 `{"id":1,"operation":"workspace","data":{}}`。操作名和字段由 `Operations` 显式限定。下载阶段允许并发，修改资源和分配清单时通过同一把锁串行处理。异常中断时释放等待中的请求，下一次刷新重新启动引擎，不自动重复写入。

应用通过系统配置目录下的 `app.localskillhub.desktop/workspace.json` 记录上次选择的本机仓库。命令行可用 `--workspace` 显式指定绝对路径。没有记录时会检查应用本身所在的父目录是否是资源库，无法定位则提示用户选择。存在未完成的请求时会暂缓切换。切换成功后关闭旧引擎并重新加载界面。退出时关闭标准输入，让引擎完成已经接收的操作并退出。

## 命令行与桌面并发

[命令行](cli.md)和桌面使用同一套资源布局和操作校验。桌面可执行文件在进入单实例逻辑之前识别 `cli`，从应用的固定路径启动内置引擎并保留调用方工作目录、标准流和退出码。命令行指定的资源库仅对本次命令生效。桌面端回到资源库窗口时会在没有弹窗和上游任务的情况下刷新。

`WorkspaceLock` 同时使用进程内的可重入锁和每个工作区的 `.local/workspace.lock` 文件锁。下载阶段释放工作区锁，写回前重新检查分组和资源版本。批量新建会先检查全组 ID、安装名及正文，再在同一文件系统暂存、逐个发布。可捕获的失败会撤回本批次已发布的成员。文件锁由进程退出释放，跨多个文件的发布不提供断电恢复保证。

## 数据布局

```text
library/
  github/<owner>/<repo>/<channel>/<原始相对目录>/SKILL.md
  github/<owner>/<repo>/<channel>/<原始相对路径>.toml
  skillhub/<包名>/<channel>/<原始相对目录>/SKILL.md
  skill/
    remotion-render/
      meta.toml               # 已关联的 Skill，文件保存在上游分组下
    ui-review/
      meta.toml
      ui-review/
        SKILL.md
        scripts/
        references/
  subagent/
    reviewer/
      meta.toml
      reviewer.toml
targets/
  global.toml
  projects/
    portal.toml
.local/                       # Git 忽略
  device.toml
  state.sqlite
  usage.sqlite
  backups/
  upstream-preview/
  upstream-backups/
  resource-group-backups/
  trash/
```

资源 ID 由类型与库内标识组成，例如 `skill/ui-review`。同类型的安装名（默认使用资源原文的 `name`，忽略大小写）唯一，新建、导入和关联会校验同名冲突。历史导入曾改写正文的 `name` 加上安装前缀。对已确认的历史别名，`meta.toml` 顶层的 `install_name` 保留原安装名，`payload_name` 在读取时反映上游正文声明的名称。比对使用原始文件，下载后不改写正文。一个资源可以分给多个项目。分类、标签和本地自定义 `group` 用于整理和批量选择，分配清单记录具体资源 ID。

```toml
# library/skill/ui-review/meta.toml
category = "前端"
tags = ["UI/UX"]
summary = "检查界面的布局、交互与可访问性"
group = "我的工具"             # 本地自定义分组，可省略
```

来源由 `upstream.provider` 推导。已关联的资源显示 GitHub 或 SkillHub，未关联的显示本地。历史收集位置记录在 `imported_scope`，只在没有当前分配时补充展示。作用域按 `targets` 中各工具的分配关系计算，一个资源可以同时属于多个项目。读取旧版 `origin` 字段时会区分平台、仓库名和历史作用域。

资源 ID、上游跟踪坐标和磁盘位置分别管理。已关联资源在 `library/<kind>/<slug>/` 下保留元数据，正文保存在来源对应的相对路径下。上游根目录本身就是 Skill 时，`path` 为空。GitHub Subagent 记录单个 TOML 的相对文件路径。SkillHub 的命名空间作为包名的一部分保留，如 `library/skillhub/@namespace/slug/default/`。本地资源可沿用原布局。从已关联资源切换到本地维护或自有 fork 时，`managed_source` 保存原物理坐标，`upstream` 表示当前跟踪来源。这样更新来源不会改变已经安装的软链接。

```toml
# library/skill/remotion-render/meta.toml
category = "视频"
tags = ["Remotion"]
summary = "渲染并导出 Remotion 视频"
imported_scope = "Codex 全局"

[upstream]
provider = "github"
repo = "remotion-dev/skills"
channel = "default"
path = "skills/remotion-render"
ref = ""          # 跟踪默认分支
revision = ""     # 未知的原始提交留空
modified = false  # 拉取后清除历史差异标记
digest = ""       # 实际上游文件清单和内容的指纹，首次比对前可为空
```

```toml
# targets/global.toml
[assignments]
codex = ["subagent/reviewer"]
claude = []
```

```toml
# targets/projects/portal.toml
name = "门户"
[assignments]
codex = ["skill/ui-review"]
claude = ["skill/ui-review"]
gemini = ["skill/ui-review"]
```

```toml
# .local/device.toml
[projects]
portal = "/home/example/portal"

[tools]
codex = "/home/example/.codex"
claude = "/home/example/.claude"

[project_dirs]
gemini = ".gemini/skills"
```

[工具注册表](../backend/hub/tool_profiles.py)定义 15 个工具的名称、项目目录与全局目录。工具分配在 IPC 中按工具 ID 展开。旧清单仍可直接读取，保存时省略未使用的新增工具。旧版请求只更新提交的工具，不覆盖其他分配。项目目录覆盖项相对于项目根目录，包含最后一级 Skill 目录。全局目录追加 `skills/`，仅 Codex 子代理追加 `agents/`。链接计划和操作记录的工具筛选列出 15 个工具，包括各项数量为零时。

同一项目可在另一台设备绑定到不同路径。Windows 也可在 TOML 内用单引号书写含反斜线的路径。通过界面配置时由本地引擎负责转义。

## 上游来源和更新

按资源类型、平台、仓库或包、组别识别更新组。同组使用相同的跟踪分支或版本，具体提交号或发布版本按资源记录。Skill 支持 GitHub 和 SkillHub，Subagent 使用 GitHub TOML。注册路径须兼容跨平台的文件名和大小写限制。

- `upstream_bind` 关联尚未登记的本地资源，校验目标路径、跟踪坐标和资源版本。首次关联需要移动正文时，已建立的受管链接需先解除。已有 `managed_source` 的资源原地重新关联。
- `upstream_preview` 将指定版本下载到 `.local/upstream-preview/<token>/`，比较实际文件内容和版本记录。设置 `registered_only` 仅比对本组已登记的路径，常规探索还可发现新增资源。关闭弹窗时调用 `upstream_discard` 清理预览。
- `upstream_apply` 校验一小时内的预览、勾选项、元数据和两侧文件指纹。所选资源的正文以上游为准，本地差异无需单独确认。内容相同且版本记录过期的资源仅更新元数据。冲突和上游缺失的资源无法应用。
- `upstream_batch` 按同一资源类型、平台、仓库和跟踪版本下载一次登记路径的合集。检查只进行内容比对，经用户确认拉取后，自动应用各组中的可更新项和可校正版本记录。已删除、冲突、未登记的资源均不会写入。应用失败按分组回滚，其他分组仍可继续。界面在刷新资源库后同步显示结果。
- 更新前准备候选内容，旧文件和元数据备份在 `.local/upstream-backups/<token>/<slug>/`。任一项失败时按逆序恢复该组已操作的内容，回退失败则保留备份和暂存目录供手工检查。更新不改变安装目录、分配或链接记录。
- `resource_group` 批量切换本地维护方式或已有 GitHub fork，校验所选资源的 `updated_at`、目标仓库和分组冲突。保留原物理路径，本地维护移除当前 `upstream` 并可设自定义 `group`，切换 fork 则保留上游相对路径并清空待比对的版本基线。元数据备份在 `.local/resource-group-backups/`，失败后恢复已写入项。
- `asset_labels` 只更新用途、标签和摘要，要求携带上次读取的 `updated_at`。GitHub 来源的正文通过上游 PR 维护。程序拒绝直接修改已关联资源的正文，转为本地维护后允许编辑。

## 按来源与上游选择资源

资源库、全局分配、项目分配与链接计划共用 `groupResources` 的分组规则。上游资源按平台和完整仓库名归组。本地资源使用自定义分组，未指定分组时按用途分类展示。分配页在工具兼容性和筛选条件生效后计算每组成员，整组选取和取消仅修改这些 ID。保存的清单不会自动纳入后来新增的组成员。资源库勾选状态只保存在当前窗口，切换筛选或页面时保留，移除资源或完成分配后清除对应 ID。上游检查与拉取直接位于资源库。前端把已选或筛选后的资源 ID 传给 `upstream_batch` 的 `asset_ids`，后端比对完整来源组，仅将范围内允许写入的项目加入写入清单。

## 本机调用统计

`usage` 操作只接受布尔字段 `refresh`。默认读取缓存，指定 `true` 时索引当前设备的 Codex 会话、归档会话和 Claude Code 项目日志。桌面打开统计页、手动刷新或 CLI 调用时触发。读取资源与分配关系后释放工作区锁，扫描用独立锁串行执行。只读取配置目录下的 JSONL，跳过链接，限制单行大小，既不执行记录中的命令，也不访问其中引用的路径。

按资源库路径、分发路径和导入时的作用域识别资源。仅有名字时优先匹配工作目录所在的最深层项目，再按全局配置及唯一名称匹配。多义或库外事件计入未匹配数。项目路径与资源库都无法匹配的会话归入全局。明确调用与推断读取分列，按工具、会话、轮次、资源 ID 去重，同轮优先保留明确调用。时间按 UTC 保存，按设备本地日期汇总。

`.local/usage.sqlite` 保存文件标识散列、变更标记、去重键散列、时间、资源和项目 ID、工具及证据类型。增量刷新按文件替换记录并删除已移除日志的索引。资源识别规则、分配或本机路径变化时重建。统计不进入 Git 发布或共享 SQLite 快照。

接口返回扫描状态、按本地日历日汇总的 `daily`，以及本地今天和近 24 小时两个范围内去重后的 `recent` 明细。明细使用与日汇总相同的字段，每条的调用与读取之和为 1，保留 UTC 时间戳，不含会话标识、命令或正文。前端按时间戳截取所选范围，再按实际经过的小时汇总。页面停留期间每分钟移动时间范围，不重新扫描日志。

## 分发与撤销

程序读取本机的实际目录和 `state.sqlite` 中的安装记录，按工具、作用域、资源 ID 和目标路径比较。路径解析规则见 [开发工具路径表](tool-paths.md)。

链接计划按物理路径合并。多个工具使用同一目标和同一个资源 ID 时只生成一个可执行项，`tools` 列出共享工具。保留既有安装记录及回滚历史，最后一份分配解除时才计划删除。不同资源占用同一目标、大小写路径冲突或他人占用继续标记冲突。分配清单表达期望状态，实际可见范围由客户端扫描路径决定。

| 计划 | 触发条件和动作 |
| --- | --- |
| 创建链接 | 目标不存在。Skill 链接到整个目录，Subagent 链接到 TOML |
| 已链接 | 目标仍是受管链接且指向当前源，不重复写入 |
| 重建链接 | 受管链接仍指向旧源，仓库位置或源位置发生变化 |
| 接管原件 | 真实文件和目录内容、执行位一致时整件备份，再建立直连。项目 Skill 允许下述缓存或旧链接的情况 |
| 移除链接 | 已取消分配、更换路径或改由全局提供。只移除仍与记录相符的受管链接，目标已不存在时清理记录 |
| 冲突 | 同名资源冲突、外部链接、内容差异、资源无效或路径不安全。保留原状 |
| 待绑定 | 本机没有项目路径，保留共享清单 |
| 继承全局 | 相同工具已全局分配同一 ID，项目不再重复创建 |

项目原件与库内 Skill 的唯一差异若是 `__pycache__` 中有对应源码的 `.pyc`，比对时可跳过这些字节码。完整备份仍参与指纹校验，执行前再次校验，备份被改动后禁止回滚。若目标已是另一项目受管 Skill 的别名，需满足两边工具、资源 ID 和库内源路径都相同，并确认对方仍在分配清单中。接管时保留旧链接本身，回滚时核对其原始链接文本并移回，保留相对路径含义。

只有用户明确选中的可执行项进入 `apply`。本地引擎使用 SQLite 写事务串行校验，重新计算计划与 `revision`，拒绝过期计划。单项失败时尝试补偿该项，保留已成功的独立操作。操作日志记录实际结果。批量应用可能部分成功，请检查失败提示并重新生成计划。

本机数据库的 `links` 表保存当前受管关系，`events` 保存操作前后状态和备份引用。回滚前会核对最新操作、链接和原件备份。若数据库丢失，现有链接会被视作未受管，不能自动覆盖或删除。不要在仍需要回滚时清空 `.local/`。

## 多端同步

日常读取以库内真实文件和 TOML 为准，绝对项目路径、链接记录和备份只留在本机。Git 默认不合并二进制数据库内部记录，因此只让 GitHub Actions 写入共享 SQLite 快照。[Git 二进制合并行为](https://git-scm.com/docs/gitattributes#_performing_a_three_way_merge)

`.gitattributes` 对 `library/**` 禁用文本换行转换，保留原始文件字节。这样即使两台设备的 Git 换行设置不同，内容指纹仍然一致，预览时不会把换行差异误判为内容更新。

共享快照由 `.github/workflows/catalog.yml` 生成。格式版本 4 支持全部 15 个工具，记录来源提交、资源、用途摘要、分类、标签、来源平台、历史收集范围、上游坐标、项目和分配关系，使用相对资源路径，不包含本机安装记录。生成后关闭文件，以只读方式检查完整性和来源提交，再将只含该文件的 Git tree 快进发布至 `catalog`。本机分发无需下载快照或等待 CI。

`.github/workflows/check.yml` 在 Ubuntu、macOS 和 Windows 上分别运行 Python 和 Rust 测试、内置引擎自检及桌面应用打包。操作系统校验关注跨平台命名、中文和空格路径、符号链接权限、目录与文件链接、接管和恢复。工具是否实际加载资源仍取决于客户端版本和项目设置。

## 使用边界

- Codex 的项目 Skill 使用 `.agents/skills`。用户要求的全局 Codex 路径默认为 `~/.codex/skills`，可在本机设置中调整配置根目录。[Codex Skill 文档](https://learn.chatgpt.com/docs/build-skills)
- Codex Subagent 的 TOML 必须包含 `name`、`description`、`developer_instructions`。Claude Code 的 Agent 以 Markdown 定义，当前不做有损转换。[Codex Subagent](https://learn.chatgpt.com/docs/agent-configuration/subagents) [Claude Code Subagent](https://code.claude.com/docs/en/sub-agents)
- 启动时只读取已选资源库及已配置的目标。手动导入扫描指定目录，分配后仅检查已配置的目标及本机受管记录。程序不自动扫描其他项目，不执行导入的脚本。
- Git 同步使用本机已有凭证。程序只提交 `library/` 和 `targets/`，待推送历史包含其他路径时会阻止发布。拉取会更新整个当前分支，程序代码变更后请重新构建或安装新版应用。
