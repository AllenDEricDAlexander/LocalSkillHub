"""Register an existing local resource with its upstream source."""

import tomllib
from pathlib import Path
from typing import Literal

import tomli_w
from pydantic import BaseModel, ConfigDict, Field

from . import catalog, links
from .core import Hub


class Coordinate(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    provider: Literal["github", "skillhub"]
    kind: Literal["skill", "subagent"] = "skill"
    repo: str = Field(min_length=1, max_length=258)
    ref: str = Field(default="", max_length=256)
    channel: str = Field(default="default", max_length=64)


class Preview(Coordinate):
    registered_only: bool = False


class Update(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    token: str
    keys: list[str] = Field(min_length=1)
    allow_modified: bool = False


class Bind(Coordinate):
    asset_id: str
    path: str = Field(max_length=1024)
    updated_at: str


def attach(hub: Hub, item: Bind) -> dict:
    """Register a local resource without downloading or replacing its contents."""
    root = hub.root
    asset = catalog.detail(root, item.asset_id)
    kind = asset["kind"]
    if item.kind != kind or asset["upstream"] or asset["updated_at"] != item.updated_at:
        raise ValueError("只能关联类型一致、尚未记录上游且未发生变更的本地资源")
    if kind == "subagent" and item.provider != "github":
        raise ValueError("Subagent 上游仅支持 GitHub")
    src = root / asset["source"]
    meta = root / "library" / asset["id"] / "meta.toml"
    original = meta.read_bytes()
    raw = tomllib.loads(original.decode())
    already_managed = catalog.stored_source(raw) is not None
    if not already_managed:
        with hub.database() as db:
            if links.is_linked(db, asset["id"]):
                raise ValueError("请先移除这项资源的受管链接，避免移动源文件导致断链")
    coord = item.model_dump(exclude={"asset_id", "updated_at", "kind"})
    # Binding records a source coordinate. Revision and digest become verified
    # only after comparing with an upstream snapshot.
    coord.update(revision="", modified=False, digest="")
    catalog._upstream_parts(coord)
    catalog._check_upstream_kind(kind, coord)
    dest = src if already_managed else catalog.upstream_path(root, coord, kind)
    assets, issues = catalog.inventory(root)
    if issues:
        raise ValueError("请先处理资源清单中的错误")
    for other in assets:
        if other["id"] == asset["id"]:
            continue
        if other["kind"] == kind and other["name"].casefold() == asset["name"].casefold():
            raise ValueError(f"已存在同名资源 {other['id']}，请使用已登记的资源")
        if not already_managed:
            other_dir = root / other["source"]
            a = catalog._path_identity(dest)
            b = catalog._path_identity(other_dir)
            if a[: len(b)] == b or b[: len(a)] == a:
                raise ValueError("该上游路径与已登记的资源重叠，请使用其他组别")
        other_coord = other.get("upstream")
        if other_coord and other["kind"] == kind:
            if _group_key(other_coord) == _group_key(coord) and (
                other_coord["ref"] != coord["ref"]
                or other_coord["repo"] != coord["repo"]
                or other_coord["channel"] != coord["channel"]
            ):
                raise ValueError("同一组别的来源名称、大小写与跟踪分支必须一致")
            if (
                other_coord["provider"] == coord["provider"]
                and other_coord["repo"].casefold() == coord["repo"].casefold()
                and catalog._path_identity(Path(other_coord["path"]))
                == catalog._path_identity(Path(coord["path"]))
            ):
                raise ValueError("该上游路径已经登记，请使用已有资源")
    data = catalog._canonical_metadata(raw, kind)
    data.pop("group", None)
    data["upstream"] = coord
    if not already_managed:
        if dest.exists():
            raise ValueError("该位置已有文件，无法关联")
        dest.parent.mkdir(parents=True, exist_ok=True)
        catalog.upstream_path(root, coord, kind)
        src.rename(dest)
    try:
        catalog._atomic_write(meta, tomli_w.dumps(data).encode(), newer_than=asset["updated_at"])
        return catalog.detail(root, asset["id"])
    except Exception:
        if not already_managed:
            dest.rename(src)
        catalog._atomic_write(meta, original)
        raise


def _group_key(source: dict):
    return source["provider"], source["repo"].casefold(), source["channel"].casefold()
