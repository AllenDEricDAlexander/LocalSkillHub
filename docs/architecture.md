# LocalSkillHub 架构

## 资源归属

每台设备持有一个仓库克隆。Skill 本体和 Subagent TOML 都归仓库管理。工具目录只放指向当前克隆的符号链接。导入外部文件是一次明确的入库操作，之后分发、更新和撤销都围绕链接进行。

```mermaid
flowchart TB
    subgraph repo["GitHub"]
        main["main · 代码、资源、分配清单"] -->|Actions| snapshot["catalog · catalog.sqlite"]
    end
    subgraph device["每台设备"]
        ui["React SPA · 5187"] -->|同源代理| api["FastAPI · 8731"]
        api --> app["资源管理与链接计划"]
        cli["Python CLI"] --> app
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
| 浏览器 | `frontend/src/` | 资源卡片和列表、批量分配、项目绑定、计划确认、同步、历史和本机设置 |
| 应用服务 | `backend/hub/api.py`、`core.py` | 验证请求、串行处理本机变更、组合文件和数据库状态 |
| 资源库 | `catalog.py` | 解析 YAML 和 TOML、导入完整资源、编辑、移到回收目录、输出 SQLite 快照 |
| 上游更新 | `source_routes.py`、`upstream.py`、`upstream_fetch.py` | 来源关联、远端版本查询、归档校验、分组预览、批量写入与备份 |
| 配置 | `config.py` | 校验项目 ID、工具清单、本机绝对路径和保留文件名 |
| 链接 | `links.py` | 生成计划、版本校验、创建或移除链接、接管、失败恢复、回滚 |
| 同步 | `git_sync.py` | 本地状态、手动 fetch、快进拉取、限定资源范围的 Git 发布 |

前后端分别运行，只监听 `127.0.0.1`。Vite 将 `/api` 转发到 FastAPI 并保留请求主机名。后端限制 Host，拒绝不同来源的浏览器请求。前端从 `GET /api/session` 取得当前进程的会话令牌，对写请求发送 `X-Hub-Token`。该服务面向单用户本机环境，不应对外暴露。

## 数据布局

```text
library/
  github/<owner>/<repo>/<channel>/<原始相对目录>/SKILL.md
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
  backups/
  upstream-preview/
  upstream-backups/
  trash/
```

资源 ID 由类型与库内标识组成，例如 `skill/ui-review`。安装名取自资源原文的 `name`，允许独立项目用不同 ID 保存同名变体。一个资源可以分给多个项目。分类、标签只用于检索和批量选择，分配清单记录具体资源 ID。

```toml
# library/skill/ui-review/meta.toml
category = "前端"
tags = ["界面", "审查"]
summary = "检查界面的布局、交互与可访问性"
```

资源 ID 与磁盘位置分开。已关联的资源在 `library/skill/<slug>/` 下仅保留元数据，正文保存在原仓库对应的相对路径下。上游根目录本身就是 Skill 时，`path` 为空。SkillHub 的命名空间作为包名的一部分保留，例如 `library/skillhub/@namespace/slug/default/`。本地资源沿用原布局。

```toml
# library/skill/remotion-render/meta.toml
category = "视频"
tags = ["Remotion", "渲染", "导出"]
summary = "渲染并导出 Remotion 视频"
origin = "Codex 全局"
origin_tags = ["全局", ".agents/skills"]

[upstream]
provider = "github"
repo = "remotion-dev/skills"
channel = "default"
path = "skills/remotion-render"
ref = ""          # 跟踪默认分支
revision = ""     # 未知的原始提交留空
modified = false
digest = ""       # 由程序记录文件清单和内容指纹，缺失时保护本地差异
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
```

```toml
# .local/device.toml
[projects]
portal = "/home/example/portal"

[tools]
codex = "/home/example/.codex"
claude = "/home/example/.claude"
```

同一项目可在另一台设备绑定到不同路径。Windows 也可在 TOML 内用单引号书写含反斜线的路径。通过界面配置时由服务端负责转义。

## 上游来源和更新

按平台、仓库或包、组别识别一个更新组。组内使用相同的跟踪分支或版本，具体提交号或发布版本按 Skill 记录，允许只更新组内一部分。同一仓库的默认版和项目定制版可以独立更新。注册目录不允许重叠，且需要兼容 Windows 的文件名和大小写限制。

- `POST /api/upstreams/bind` 关联尚未登记的本地 Skill。校验目标路径和资源版本，已建立受管链接的资源不能直接移动。
- `POST /api/upstreams/check` 查询 GitHub 提交或 SkillHub 版本。`POST /api/upstreams/preview` 将指定版本下载到 `.local/upstream-preview/<token>/`，比对相对路径和文件内容。设置 `registered_only` 仅比对本组已登记的位置。未设置时还会发现新增 Skill。关闭弹窗时调用 `DELETE /api/upstreams/preview/{token}` 清理预览。
- `POST /api/upstreams/apply` 校验一小时内的预览、勾选项、元数据和两侧文件指纹。新建或替换都使用已预览的文件。批处理前准备全部候选内容，原文件和元数据移至 `.local/upstream-backups/<token>/<slug>/`，任一项失败时按逆序恢复本批已操作的内容。回退失败则保留备份和暂存目录供手工检查。此流程不修改分配、安装目录或链接记录。
- `PATCH /api/assets/{kind}/{slug}` 只更新用途、标签和摘要，要求携带上次读取的 `updated_at`。直接编辑 Skill 正文会标记本地定制，预览也会通过内容指纹识别外部修改。

## 分发与撤销

程序读取本机的实际目录和 `state.sqlite` 中的安装记录，按工具、作用域、资源 ID 和目标路径比较。路径解析规则见 [链接位置](../README.md#链接位置)。

| 计划 | 触发条件和动作 |
| --- | --- |
| 创建链接 | 目标不存在。Skill 链接到整个目录，Subagent 链接到 TOML |
| 已链接 | 目标仍是受管链接且指向当前源，不重复写入 |
| 重建链接 | 受管链接仍指向旧源，仓库位置或源位置发生变化 |
| 接管原件 | 目标为与源内容完全相同的真实文件或目录，先同盘备份再建立链接 |
| 移除链接 | 已取消分配、更换路径或改由全局提供。只移除仍与记录相符的受管链接，目标已不存在时清理记录 |
| 冲突 | 同名资源冲突、外部链接、内容差异、资源无效或路径不安全。保留原状 |
| 待绑定 | 本机没有项目路径，保留共享清单 |
| 继承全局 | 相同工具已全局分配同一 ID，项目不再重复创建 |

只有用户明确选中的可执行项进入 `POST /api/apply`。后端使用 SQLite 写事务串行校验，重新计算计划与 `revision`，拒绝过期计划。单项失败时尝试补偿该项，保留已成功的独立操作。操作日志记录实际结果。批量应用可能部分成功，请检查失败提示并重新生成计划。

本机数据库的 `links` 表保存当前受管关系，`events` 保存操作前后状态和备份引用。回滚前会核对最新操作、链接和原件备份。若数据库丢失，现有链接会被视作未受管，不能自动覆盖或删除。不要在仍需要回滚时清空 `.local/`。

## 多端同步

日常读取以库内真实文件和 TOML 为准，绝对项目路径、链接记录和备份只留在本机。Git 默认不合并二进制数据库内部记录，因此只让 GitHub Actions 写入共享 SQLite 快照。[Git 二进制合并行为](https://git-scm.com/docs/gitattributes#_performing_a_three_way_merge)

`.gitattributes` 对 `library/**` 禁用文本换行转换，保留原始文件字节。这样即使两台设备的 Git 换行设置不同，内容指纹仍然一致，预览时不会把换行差异误判为本地定制。

共享快照由 `.github/workflows/catalog.yml` 生成。格式版本 2 记录来源提交、资源、用途摘要、分类、标签、导入来源、上游坐标、项目和分配关系，使用相对资源路径，不包含本机安装记录。生成后关闭文件，以只读方式检查完整性和来源提交，再将只含该文件的 Git tree 快进发布至 `catalog`。本机分发无需下载快照或等待 CI。

`.github/workflows/check.yml` 在 Ubuntu、macOS 和 Windows 上分别运行后端测试及前端构建。操作系统校验关注跨平台命名、中文和空格路径、符号链接权限、目录与文件链接、接管和恢复。工具是否实际加载资源仍取决于客户端版本和项目设置。

## 使用边界

- Codex 的项目 Skill 使用 `.agents/skills`。用户要求的全局 Codex 路径默认为 `~/.codex/skills`，可在本机设置中调整配置根目录。[Codex Skill 文档](https://learn.chatgpt.com/docs/build-skills)
- Codex Subagent 的 TOML 必须包含 `name`、`description`、`developer_instructions`。Claude Code 的 Agent 以 Markdown 定义，当前不做有损转换。[Codex Subagent](https://learn.chatgpt.com/docs/agent-configuration/subagents) [Claude Code Subagent](https://code.claude.com/docs/en/sub-agents)
- 首次运行只读取本仓库。手动导入扫描指定目录，分配后仅检查已配置的目标及本机受管记录。程序不自动扫描其他项目，不执行导入的脚本。
- Git 同步使用本机已有凭证。程序只提交 `library/` 和 `targets/`，待推送历史包含其他路径时会阻止发布。拉取会更新整个当前分支，程序代码变更后请重启。
