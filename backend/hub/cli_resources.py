"""Resource commands shared by the source CLI and the bundled engine."""

from __future__ import annotations

import argparse
import json
import os
import sys
import unicodedata
from pathlib import Path

from . import catalog
from .operations import Operations

KIND_OPTIONS = ("skill", "agent", "subagent")
PROVIDER_LABELS = {"github": "GitHub", "skillhub": "SkillHub"}


def _kind(value: str) -> str:
    return catalog._kind("subagent" if value == "agent" else value)


def normalize_asset_id(value: str) -> str:
    if value.startswith("agent/"):
        value = "subagent/" + value.removeprefix("agent/")
    kind, slug = catalog._asset_key(value)
    return f"{kind}/{slug}"


def _group_identity(asset: dict) -> tuple[str, str, str, bool]:
    # Keep group keys compatible with the desktop catalog.
    upstream = asset.get("upstream")
    if upstream:
        provider, repo = upstream["provider"], upstream["repo"]
        return f"{provider}:{repo.lower()}", repo, PROVIDER_LABELS[provider], False
    custom = asset.get("group", "").strip()
    if custom:
        return f"local-group:{custom}", custom, "本地", True
    category = asset.get("category") or "未分类"
    return f"local:{category}", category, "本地", False


def _groups(assets: list[dict]) -> list[dict]:
    groups = {}
    for asset in assets:
        key, title, source, custom = _group_identity(asset)
        if key not in groups:
            groups[key] = {
                "key": key,
                "title": title,
                "source": source,
                "custom": custom,
                "ids": [],
            }
        groups[key]["ids"].append(asset["id"])
    order = (*PROVIDER_LABELS.values(), "本地")
    results = sorted(
        groups.values(),
        key=lambda group: (order.index(group["source"]), group["title"].lower(), group["key"]),
    )
    for group in results:
        group["ids"].sort()
        group["count"] = len(group["ids"])
    return results


def group_members(assets: list[dict], selector: str) -> list[dict]:
    """Resolve an exact group key, or a unique display title in the full inventory."""
    groups = _groups(assets)
    matches = [group for group in groups if group["key"] == selector]
    if not matches:
        matches = [group for group in groups if group["title"] == selector]
    if not matches:
        raise ValueError(f"找不到资源分组：{selector}")
    if len(matches) != 1:
        keys = "、".join(group["key"] for group in matches)
        raise ValueError(f"分组名称有歧义，请指定完整分组 key：{keys}")
    ids = set(matches[0]["ids"])
    return [asset for asset in assets if asset["id"] in ids]


def _inventory(ops: Operations) -> tuple[list[dict], list[str]]:
    with ops.hub.lock:
        return catalog.inventory(ops.root)


def _normalize(text: str) -> str:
    return unicodedata.normalize("NFKC", text).lower()


def _matches(asset: dict, query: str) -> bool:
    _, title, source, _ = _group_identity(asset)
    upstream = asset.get("upstream") or {}
    fields = [
        asset["id"],
        asset["name"],
        asset.get("summary", ""),
        asset.get("description", ""),
        asset.get("category", ""),
        title,
        source,
        upstream.get("path", ""),
        *asset.get("tags", []),
    ]
    text = _normalize(" ".join(fields))
    return all(token in text for token in _normalize(query).split())


def _list(ops: Operations, args: argparse.Namespace) -> dict:
    assets, issues = _inventory(ops)
    # Resolve aliases before any filters, so narrowing the results cannot turn
    # an ambiguous display title into an unintended group selection.
    if args.group is not None:
        assets = group_members(assets, args.group)
    kind = _kind(args.kind) if args.kind else None
    rows = []
    for asset in assets:
        if kind and asset["kind"] != kind:
            continue
        if args.local and asset.get("upstream"):
            continue
        if args.query and not _matches(asset, args.query):
            continue
        group_key, title, source, _ = _group_identity(asset)
        fields = (
            "id",
            "name",
            "kind",
            "category",
            "tags",
            "summary",
            "description",
            "source",
            "updated_at",
            "upstream",
        )
        rows.append(
            {
                **{field: asset[field] for field in fields},
                "group": title,
                "group_key": group_key,
                "origin": source,
            }
        )
    rows.sort(key=lambda row: (row["kind"], row["name"].lower(), row["id"]))
    if args.ids_only:
        return {"ids": [row["id"] for row in rows], "count": len(rows), "issues": issues}
    return {"assets": rows, "count": len(rows), "issues": issues}


def _list_groups(ops: Operations, _args: argparse.Namespace) -> dict:
    assets, issues = _inventory(ops)
    return {"groups": _groups(assets), "issues": issues}


def _show(ops: Operations, args: argparse.Namespace) -> dict:
    return ops.dispatch("asset_detail", {"asset_id": normalize_asset_id(args.asset_id)})


def _absolute(value: str) -> Path:
    return catalog._absolute_path(Path(os.path.abspath(Path(value).expanduser())))


def _read(value: str) -> str:
    if value == "-":
        return sys.stdin.read()
    path = catalog._external_path(_absolute(value))
    catalog._require_file(path)
    return path.read_bytes().decode("utf-8")


def _metadata(args: argparse.Namespace) -> dict:
    return {"category": args.category, "tags": args.tag, "summary": args.summary, "group": args.group}


def _create(ops: Operations, args: argparse.Namespace) -> dict:
    return ops.dispatch(
        "asset_save",
        {"kind": _kind(args.kind), "slug": args.slug, "content": _read(args.file), **_metadata(args)},
    )


def _batch(ops: Operations, args: argparse.Namespace) -> dict:
    try:
        payload = json.loads(_read(args.file))
    except json.JSONDecodeError as exc:
        raise ValueError(
            f"批量资源 JSON 无效（第 {exc.lineno} 行，第 {exc.colno} 列）：{exc.msg}"
        ) from None
    if not isinstance(payload, dict):
        raise ValueError("批量资源 JSON 必须为对象")  # noqa: TRY004 - invalid CLI input
    items = payload.get("items")
    if isinstance(items, list):
        for item in items:
            if isinstance(item, dict) and item.get("kind") == "agent":
                item["kind"] = "subagent"
    # The service validates the complete payload and commits the batch as one unit.
    return ops.dispatch("asset_create_batch", payload)


def _import_asset(ops: Operations, args: argparse.Namespace) -> dict:
    kind = _kind(args.kind)
    path = catalog._external_path(_absolute(args.path))
    # Import one resource, never silently choose a member of a parent folder.
    catalog._require_file(path / "SKILL.md" if kind == "skill" else path)
    slug = args.slug
    if slug is None:
        candidate = ops.dispatch("scan", {"path": str(path), "kind": kind})[0]
        if candidate["error"]:
            raise ValueError(candidate["error"])
        slug = candidate["name"]
    return ops.dispatch(
        "import_asset", {"path": str(path), "kind": kind, "slug": slug, **_metadata(args)}
    )


def _update(ops: Operations, args: argparse.Namespace) -> dict:
    kind, slug = catalog._asset_key(normalize_asset_id(args.asset_id))
    content = _read(args.file)
    with ops.hub.lock:
        asset = ops.dispatch("asset_detail", {"asset_id": f"{kind}/{slug}"})
        if asset["upstream"]:
            raise ValueError("已关联资源请向上游提交修改，再拉取更新")
        return ops.dispatch(
            "asset_save",
            {
                "kind": kind,
                "slug": slug,
                "content": content,
                "updated_at": args.updated_at,
                "category": asset["category"],
                "tags": asset["tags"],
                "group": asset.get("group", ""),
            },
        )


def _group(ops: Operations, args: argparse.Namespace) -> dict:
    identifiers = [normalize_asset_id(value) for value in args.asset_ids]
    with ops.hub.lock:
        assets = [ops.dispatch("asset_detail", {"asset_id": value}) for value in identifiers]
        if any(asset["upstream"] for asset in assets) and not args.detach:
            raise ValueError("所选资源包含上游关联，转为本地维护请明确指定 --detach")
        return ops.dispatch(
            "resource_group",
            {
                "assets": [{"id": asset["id"], "updated_at": asset["updated_at"]} for asset in assets],
                "action": "local",
                "group": args.name,
            },
        )


def _metadata_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--category", default="未分类", help="资源用途分类")
    parser.add_argument("--tag", action="append", default=[], help="标签，可重复指定")
    parser.add_argument("--summary", help="用途摘要")
    parser.add_argument("--group", default="", help="本地自定义分组")


def _file_option(parser: argparse.ArgumentParser, name: str) -> None:
    parser.add_argument(
        "--file", required=True, metavar="PATH|-", help=f"{name}文件路径，- 表示标准输入"
    )


def register(commands: argparse._SubParsersAction) -> None:
    command = commands.add_parser("list", help="列出资源库中的 Skill 和 Subagent")
    command.add_argument("--kind", choices=KIND_OPTIONS)
    command.add_argument("--group", metavar="NAME", help="分组 key 或唯一组名")
    command.add_argument("--local", action="store_true", help="仅显示本地维护的资源")
    command.add_argument("--ids-only", action="store_true", help="仅返回匹配的 ID、数量和校验问题")
    command.add_argument("--query", help="搜索名称、说明、分组和标签")
    command.set_defaults(handler=_list)

    command = commands.add_parser("groups", help="列出与资源库一致的分组和成员 ID")
    command.set_defaults(handler=_list_groups)

    command = commands.add_parser("show", help="查看资源正文、元数据和文件清单")
    command.add_argument("asset_id", metavar="ID")
    command.set_defaults(handler=_show)

    command = commands.add_parser("create", help="新建单个本地 Skill 或 Subagent")
    command.add_argument("kind", choices=KIND_OPTIONS)
    command.add_argument("slug", metavar="SLUG")
    _file_option(command, "资源正文")
    _metadata_options(command)
    command.set_defaults(handler=_create)

    command = commands.add_parser("batch", help="按 JSON 一次新建一组本地资源")
    _file_option(command, "批量资源 JSON")
    command.set_defaults(handler=_batch)

    command = commands.add_parser("import", help="导入一个 Skill 目录或 Subagent TOML 文件")
    command.add_argument("kind", choices=KIND_OPTIONS)
    command.add_argument("path", metavar="PATH")
    command.add_argument("--slug", help="资源 ID，默认使用正文的 name")
    _metadata_options(command)
    command.set_defaults(handler=_import_asset)

    command = commands.add_parser("update", help="按已读取的版本更新本地资源正文")
    command.add_argument("asset_id", metavar="ID")
    _file_option(command, "资源正文")
    command.add_argument("--updated-at", required=True, metavar="VERSION", help="show 返回的 updated_at")
    command.set_defaults(handler=_update)

    command = commands.add_parser("group", help="将一批资源设为本地自定义分组")
    command.add_argument("name", metavar="NAME", help="分组名，空字符串恢复按用途分组")
    command.add_argument("asset_ids", nargs="+", metavar="ID")
    command.add_argument("--detach", action="store_true", help="明确解除现有上游关联")
    command.set_defaults(handler=_group)
