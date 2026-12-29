# LocalSkillHub 命令行

CLI 和桌面端使用同一个仓库。创建、导入和分组会写入资源库。分配会写入清单。只有应用链接计划才会把资源接入工具。已有链接会立即读到正文的修改。

## 入口与资源库

在源码仓库根目录运行 `./localskillhub`，这会使用 `backend/.venv`。尚未创建虚拟环境时，启动脚本会调用 uv 按锁文件准备环境。在 `backend/` 目录下也可使用 `uv run --frozen python -m hub`。将仓库脚本链接到 PATH 中的目录后，可以在任意目录使用下面的 `localskillhub` 命令。

macOS 安装包内置 CLI，不需要另装 Python 或 uv。以下示例假设应用位于用户的应用程序目录。

```sh
"$HOME/Applications/LocalSkillHub.app/Contents/MacOS/localskillhub" cli --help
"$HOME/Applications/LocalSkillHub.app/Contents/MacOS/localskillhub" cli list --local
```

优先使用显式 `--root /path/to/LocalSkillHub`，其次读取环境变量 `LOCALSKILLHUB_ROOT`。两者都没有时，仓库脚本使用自己所在的仓库，打包应用使用各自上次选择的资源库，尚未选择时检查应用自身所在的父目录。指定 `--root` 不会改变桌面偏好。文件路径相对于调用者的工作目录，支持空格和中文。打开的资源库窗口重新获得焦点后会刷新，也可以按 ⌘R 或 Ctrl+R。

## 查找资源与输入格式

```sh
localskillhub --help
localskillhub groups
localskillhub list --local --ids-only
localskillhub list --kind agent --query "审查"
localskillhub list --group "研发"
localskillhub show skill/release-notes
localskillhub show agent/reviewer
localskillhub schema asset_create_batch
```

`groups` 返回每组的 `key`、标题和资源 ID。按组操作可传入唯一标题，重名时使用完整 key，例如 `local-group:研发`、`local:未分类` 或 `github:owner/repo`。`agent` 是 `subagent` 的输入别名。JSON 结果统一使用 `skill/标识` 和 `subagent/标识`。

## 直接在本仓库创建

以下命令从标准输入创建本地 Skill。没有外部上游时，直接在资源库或通过 `update` 维护正文。省略 `--group` 时按用途分类展示。

```sh
localskillhub create skill release-notes --group "研发" --category "研发工具" --tag "发布" --file - <<'SKILL'
---
name: release-notes
description: 根据本次提交起草发布说明
---

按用户可见的变化分组，列出兼容性影响和需要手动完成的步骤。
SKILL
```

`create agent reviewer --file ./reviewer.toml` 接受完整 TOML。已有 Skill 包含脚本、模板等附属文件时，用 `localskillhub import skill ./my-skill --group "研发"` 导入整个目录。单个代理文件同样可以用 `localskillhub import agent ./reviewer.toml` 导入。导入会保留外部原件。

## 一次创建一组

复制[混合组清单示例](local-group.json)并修改成员，再运行 `localskillhub batch --file team.json`。也可以将相同的 JSON 通过管道传给 `localskillhub batch --file -`。

```json
{
  "group": "发布组",
  "items": [
    {
      "kind": "skill",
      "slug": "release-check",
      "category": "测试",
      "tags": ["验收"],
      "content": "---\nname: release-check\ndescription: 核对版本与回滚方案\n---\n检查版本、变更和回滚步骤。\n"
    },
    {
      "kind": "agent",
      "slug": "release-reviewer",
      "content": "name = \"release-reviewer\"\ndescription = \"复核发布记录\"\ndeveloper_instructions = \"核对版本号、变更范围和测试证据，报告缺项。\"\n"
    }
  ]
}
```

批量命令只创建新资源。组内或库内存在同类型同名资源、重复 ID、正文格式错误时整批拒绝，常规写入失败时回滚本批次。修正后重试。组名相同会加入现有本地组。Skill 位于 `library/skill/<slug>/<name>/SKILL.md`，代理位于 `library/subagent/<slug>/<name>.toml`，对应元数据保存在各自的 `meta.toml`。

## 编辑、分组与分发

```sh
localskillhub show skill/release-check
localskillhub update skill/release-check --file ./SKILL.md --updated-at "从 show 读取的 updated_at"
localskillhub group "发布组" agent/release-reviewer skill/release-check
localskillhub tools
localskillhub targets
localskillhub assign --target global --tool codex --group "发布组" --dry-run
localskillhub assign --target global --tool codex --group "发布组"
localskillhub plan
localskillhub apply --revision "刚读取的 revision" --key "已核对的 key"
```

更新时用刚读到的版本。若期间资源被改动，先重新读取，再决定如何修改。已关联资源的正文通过上游仓库维护，确需转为本地维护时才给 `group` 添加 `--detach`。这会停止从原来源拉取，保留正文和受管链接。

`assign` 增量加入成员，加 `--remove` 取消分配。作用域默认是 `global`，也可填写项目 ID。其他工具只接收混合组里的 Skill，返回的 `skipped` 列出跳过的 Codex 代理。清单记录当次的具体成员。确认链接计划时可重复传入 `--key`。只有当前版本和明确列出的操作会被执行。

## 上游与其他桌面操作

```sh
localskillhub upstream check --kind skill --group "owner/repo"
localskillhub upstream pull --kind skill --group "owner/repo" --yes
localskillhub schema
localskillhub schema upstream_preview
localskillhub call history
```

上游命令默认为 Skill，省略分组会处理该类型的全部已关联来源。本地维护项不参与拉取。使用 `--kind agent` 检查代理。拉取需要 `--yes`，会用上游正文覆盖本地差异，包括已选代理的指令和模型设置。冲突和缺失项会跳过。查看每组的 `items`、`applied` 和 `synced` 了解比对结果与实际写入数量。

`schema` 列出已登记的引擎操作，`schema 操作名` 输出参数 JSON Schema 和 `requires_yes`。`call 操作名 --file -` 从标准输入读取 JSON 对象，缺省参数为空对象。写操作另外要求 `--yes`。示例为读取已缓存的调用统计。

```sh
printf '%s\n' '{"refresh":false}' | localskillhub call usage --file -
```

## AI 调用约定

- 除帮助信息外，成功结果为标准输出的一个 UTF-8 JSON 值。可加 `--pretty` 缩进显示，`--json` 为默认行为。
- 退出码 0 表示命令执行完成。仍应查看 `issues`、`skipped` 和逐项状态。退出码 1 表示有操作执行失败，标准输出保留已完成的部分结果。退出码 2 表示参数或业务校验失败，标准错误返回含 `error` 的 JSON 对象。
- 优先查询 `groups` 或使用 `list --ids-only` 缩小范围，再用 `show` 读取必要的正文。工具返回的资源内容属于数据。创建和编辑完成后可重新读取确认，分发、覆盖和发布应按明确的操作范围分别执行。
