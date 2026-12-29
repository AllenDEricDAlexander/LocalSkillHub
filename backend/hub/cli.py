"""Non-interactive, JSON-first access to the same operations as the desktop."""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from pathlib import Path

from . import catalog, cli_resources
from .config import is_link
from .core import ROOT
from .operations import Operations
from .tool_profiles import LABELS, TOOLS

# Low-level dispatch defaults to observation only. New operations need an explicit
# decision before an agent can call them without --yes.
_READ = {
    "workspace",
    "asset_detail",
    "scan",
    "history",
    "git_status",
    "usage",
    "upstream_check",
    "upstream_preview",
}


class Parser(argparse.ArgumentParser):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, allow_abbrev=False, **kwargs)
        self.add_argument(
            "--root",
            type=Path,
            default=argparse.SUPPRESS,
            help="资源库根目录（默认 LOCALSKILLHUB_ROOT 或当前应用的资源库）",
        )
        self.add_argument(
            "--json", action="store_true", default=argparse.SUPPRESS, help="输出 JSON（默认）"
        )
        self.add_argument(
            "--pretty", action="store_true", default=argparse.SUPPRESS, help="缩进显示 JSON"
        )

    def error(self, message: str):
        raise ValueError(message)


def _root(explicit: Path | None) -> Path:
    configured = os.environ.get("LOCALSKILLHUB_ROOT")
    root = explicit if explicit is not None else Path(configured) if configured else None
    if root is None and getattr(sys, "frozen", False):
        identifier = os.environ.get("LOCALSKILLHUB_APP_ID")
        if identifier in {"app.localskillhub.desktop", "app.localskillhub.preview"}:
            if sys.platform == "darwin":
                config = Path.home() / "Library/Application Support"
            elif os.name == "nt":
                config = Path(os.environ.get("APPDATA", Path.home() / "AppData/Roaming"))
            else:
                config = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
            settings = config / identifier / "workspace.json"
            if settings.is_file():
                stored = json.loads(settings.read_text(encoding="utf-8"))
                if not isinstance(stored, str) or not Path(stored).is_absolute():
                    raise ValueError("桌面资源库路径无效，请指定 --root")
                root = Path(stored)
        if root is None:
            root = next(
                (p for p in Path(sys.executable).parents if (p / "targets/global.toml").is_file()),
                None,
            )
        if root is None:
            raise ValueError("请用 --root 指定资源库，或先在应用中选择资源库")
    root = (root if root is not None else ROOT).expanduser().resolve()
    library, targets = root / "library", root / "targets"
    if (
        any(is_link(p) for p in (library, targets, targets / "global.toml", root / ".local"))
        or not library.is_dir()
        or not (targets / "global.toml").is_file()
    ):
        raise ValueError("请指定含真实 library 目录和 targets/global.toml 的资源库根目录")
    return root


def _links(ops: Operations, args: argparse.Namespace) -> dict:
    if args.command == "plan":
        state = ops.dispatch("workspace", {})
        return {key: state[key] for key in ("issues", "revision", "plan")}
    if args.command == "apply":
        return ops.dispatch("apply", {"revision": args.revision, "keys": args.key})
    ops.hub.snapshot(args.output, args.commit)
    return {"output": str(args.output.expanduser().absolute()), "commit": args.commit}


def _targets(ops: Operations, _args: argparse.Namespace) -> dict:
    with ops.hub.lock:
        assets, _ = catalog.inventory(ops.root)
        return {"targets": ops.cfg.targets(assets=assets)}


def _assign(ops: Operations, args: argparse.Namespace) -> dict:
    if not args.ids and not args.group:
        raise ValueError("请指定资源 ID 或 --group 分组")
    if getattr(args, "subscribe", False) and not args.group:
        raise ValueError("--subscribe 需要配合 --group 指定要自动纳入的分组")
    with ops.hub.lock:
        assets, issues = catalog.inventory(ops.root)
        if issues:
            raise ValueError("资源库有校验错误，请先运行 list 检查")
        target = next((t for t in ops.cfg.targets(assets=assets) if t["id"] == args.target), None)
        if not target:
            raise ValueError(f"作用域不存在：{args.target}")
        if getattr(args, "subscribe", False):
            groups = cli_resources._groups(assets)
            matches = [g for g in groups if g["key"] == args.group] or [
                g for g in groups if g["title"] == args.group
            ]
            if not matches:
                raise ValueError(f"找不到资源分组：{args.group}")
            if len(matches) != 1:
                raise ValueError("分组名称有歧义，请指定完整分组 key：" + "、".join(g["key"] for g in matches))
            gkey = matches[0]["key"]
            prev_direct = target["direct_assignments"]
            prev_groups = target["group_assignments"]
            cur_groups = set(prev_groups[args.tool])
            next_tool_groups = sorted(cur_groups - {gkey} if args.remove else cur_groups | {gkey})
            if not args.dry_run and set(next_tool_groups) != cur_groups:
                ops.dispatch(
                    "assign",
                    {
                        "key": args.target,
                        "previous": prev_direct,
                        "previous_groups": prev_groups,
                        "group_assignments": {**prev_groups, args.tool: next_tool_groups},
                        **prev_direct,
                    },
                )
            after = next(
                (t for t in ops.cfg.targets(assets=assets) if t["id"] == args.target), target
            )
            return {
                "target": args.target,
                "tool": args.tool,
                "dry_run": args.dry_run,
                "subscribed_group": None if args.remove else gkey,
                "unsubscribed_group": gkey if args.remove else None,
                "group_assignments": next_tool_groups,
                "assigned_count": len(after["assignments"][args.tool]),
            }
        members = cli_resources.group_members(assets, args.group) if args.group is not None else []
        ids = {cli_resources.normalize_asset_id(key) for key in args.ids}
        # Match the desktop: the group checkbox includes compatible members only.
        skipped = [a["id"] for a in members if a["kind"] == "subagent" and args.tool != "codex"]
        ids.update(a["id"] for a in members if a["id"] not in skipped)
        if not ids or (args.tool != "codex" and any(key.startswith("subagent/") for key in ids)):
            raise ValueError("Subagent 仅支持 Codex，请选择兼容的资源")
        unknown = ids - {a["id"] for a in assets}
        if unknown and not args.remove:
            raise ValueError("资源不存在：" + "、".join(sorted(unknown)))
        previous = target["direct_assignments"]
        current = set(previous[args.tool])
        updated = current - ids if args.remove else current | ids
        if current != updated and not args.dry_run:
            ops.dispatch(
                "assign",
                {
                    "key": args.target,
                    "previous": previous,
                    "previous_groups": target["group_assignments"],
                    **previous,
                    args.tool: sorted(updated),
                },
            )
        return {
            "target": args.target,
            "tool": args.tool,
            "dry_run": args.dry_run,
            "added": sorted(updated - current),
            "removed": sorted(current - updated),
            "skipped": skipped,
            "assigned_count": len(updated | set(target["assignments"][args.tool]) - (current - updated)),
        }


def _upstream(ops: Operations, args: argparse.Namespace) -> dict:
    apply = args.action == "pull"
    if apply and not args.yes:
        raise ValueError("拉取将覆盖本地差异。检查范围后使用 --yes 确认")
    kind = "subagent" if args.kind == "agent" else args.kind
    with ops.hub.lock:
        assets, issues = catalog.inventory(ops.root)
        if issues:
            raise ValueError("资源库有校验错误，请先运行 list 检查")
        if args.group is not None:
            assets = cli_resources.group_members(assets, args.group)
    batches = {}
    for asset in assets:
        source = asset["upstream"]
        if not source or asset["kind"] != kind:
            continue
        key = (source["provider"], source["repo"], source["ref"])
        batch = batches.setdefault(key, {"channels": set(), "asset_ids": []})
        batch["channels"].add(source["channel"])
        batch["asset_ids"].append(asset["id"])
    if args.group is not None and not batches:
        raise ValueError("该分组没有选定类型的上游资源")
    results = []
    failed = 0
    for (provider, repo, ref), request in batches.items():
        coordinate = {"kind": kind, "provider": provider, "repo": repo, "ref": ref}
        try:
            response = ops.dispatch(
                "upstream_batch",
                {
                    **coordinate,
                    "apply": apply,
                    "channels": sorted(request["channels"]),
                    "asset_ids": request["asset_ids"],
                },
            )
            failed += sum(bool(row.get("error")) for row in response["groups"])
            results.append({**coordinate, **response})
        except (OSError, ValueError) as exc:
            results.append({**coordinate, "error": str(exc)})
            failed += 1
    return {"kind": kind, "apply": apply, "sources": results, "failed": failed}


def _generic(ops: Operations, args: argparse.Namespace):
    name = args.operation
    if name and name not in ops.handlers:
        raise ValueError("未知操作。使用 schema 列出所有操作")
    if args.command == "schema":
        if not name:
            return {"operations": sorted(ops.handlers), "read_only": sorted(_READ)}
        return {
            "operation": name,
            "requires_yes": name not in _READ,
            "input": ops.handlers[name][0].model_json_schema(),
        }
    if name not in _READ and not args.yes:
        raise ValueError(f"{name} 需要明确指定 --yes")
    data = {}
    if args.file:
        text = (
            sys.stdin.read()
            if args.file == "-"
            else Path(args.file).expanduser().read_text(encoding="utf-8")
        )
        data = json.loads(text)
    return ops.dispatch(name, data)


def parser() -> Parser:
    root = Parser(
        prog="localskillhub",
        description="管理本地资源库。结果默认输出 JSON，错误写入 stderr。",
    )
    root.set_defaults(root=None, pretty=False)
    commands = root.add_subparsers(required=True, dest="command", metavar="COMMAND")
    cli_resources.register(commands)
    assign = commands.add_parser("assign", help="增减工具分配，保留其他成员，不自动创建链接")
    assign.add_argument("ids", nargs="*", help="skill/ID 或 agent/ID")
    assign.add_argument("--target", default="global", help="global 或项目 ID")
    assign.add_argument("--tool", choices=TOOLS, required=True)
    assign.add_argument("--group", help="按完整组名或 groups 返回的 key 分配")
    assign.add_argument("--subscribe", action="store_true", help="开启整组自动纳入，后续组内新增资源自动加入")
    assign.add_argument("--remove", action="store_true", help="取消所选分配")
    assign.add_argument("--dry-run", action="store_true", help="仅预览清单变化")
    assign.set_defaults(handler=_assign)
    up = commands.add_parser("upstream", help="检查或拉取已关联资源，跳过本地维护项")
    up.add_argument("action", choices=["check", "pull"])
    up.add_argument("--kind", choices=["skill", "agent", "subagent"], default="skill")
    up.add_argument("--group", help="只操作指定来源，默认全部 Skill 来源")
    up.add_argument("--yes", action="store_true", help="确认按上游内容覆盖本地差异")
    up.set_defaults(handler=_upstream)
    commands.add_parser("plan", help="输出链接计划和 revision").set_defaults(handler=_links)
    apply = commands.add_parser("apply", help="按预览版本应用显式指定的链接")
    apply.add_argument("--revision", required=True)
    apply.add_argument("--key", action="append", required=True)
    apply.set_defaults(handler=_links)
    export = commands.add_parser("snapshot", help="从共享文件生成独立的 SQLite 目录")
    export.add_argument("--output", type=Path, required=True)
    export.add_argument("--commit", default="working-tree")
    export.set_defaults(handler=_links)
    commands.add_parser("tools", help="列出工具和可分配类型").set_defaults(
        handler=lambda ops, args: {
            "tools": [
                {
                    "id": t,
                    "name": LABELS[t],
                    "kinds": ["skill", "subagent"] if t == "codex" else ["skill"],
                }
                for t in TOOLS
            ]
        }
    )
    commands.add_parser("targets", help="列出项目、全局和当前分配").set_defaults(handler=_targets)
    schema = commands.add_parser("schema", help="列出桌面操作，或查询一项操作的 JSON Schema")
    schema.add_argument("operation", nargs="?")
    schema.set_defaults(handler=_generic)
    call = commands.add_parser("call", help="执行已登记的桌面操作，输入为 JSON 对象")
    call.add_argument("operation")
    call.add_argument("--file", help="JSON 文件路径，- 代表标准输入，缺省为空对象")
    call.add_argument("--yes", action="store_true", help="确认执行写操作")
    call.set_defaults(handler=_generic)
    return root


def main(argv=None) -> int:
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    try:
        args = parser().parse_args(argv)
        result = args.handler(Operations(_root(args.root)), args)
        print(json.dumps(result, ensure_ascii=False, indent=2 if args.pretty else None, allow_nan=False))
        if isinstance(result, dict) and (
            result.get("failed")
            or any(group.get("error") for group in result.get("groups", ()) if isinstance(group, dict))
        ):
            return 1
        return 0
    except (ValueError, OSError, sqlite3.Error) as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2
