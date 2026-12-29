"""HTTP interface for user-triggered upstream checks, staging and adoption."""

import tomllib
from typing import Literal

import tomli_w
from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, Field

from . import catalog, links, upstream, upstream_fetch
from .core import Hub


class Coordinate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider: Literal["github", "skillhub"]
    repo: str = Field(min_length=1, max_length=258)
    ref: str = Field(default="", max_length=256)
    channel: str = Field(default="default", max_length=64)


class Preview(Coordinate):
    registered_only: bool = False


class Update(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str
    keys: list[str] = Field(min_length=1)
    allow_modified: bool = False


class Bind(Coordinate):
    asset_id: str
    path: str = Field(max_length=1024)
    updated_at: str


def attach(hub: Hub, item: Bind) -> dict:
    """Register a local skill without downloading or replacing its contents."""
    root = hub.root
    asset = catalog.detail(root, item.asset_id)
    if asset["kind"] != "skill" or asset["upstream"] or asset["updated_at"] != item.updated_at:
        raise ValueError("只能关联尚未记录上游且未发生变更的本地 Skill")
    with hub.database() as db:
        if links.is_linked(db, asset["id"]):
            raise ValueError("请先移除这项资源的受管链接，避免移动源文件导致断链")
    src = root / asset["source"]
    coord = item.model_dump(exclude={"asset_id", "updated_at"})
    coord.update(revision="", modified=True, digest=upstream.digest(src))
    dest = catalog.upstream_path(root, coord)
    assets, issues = catalog.inventory(root)
    if issues:
        raise ValueError("请先处理资源清单中的错误")
    for other in assets:
        if not other.get("upstream"):
            continue
        other_dir = root / other["source"]
        a = catalog._path_identity(dest)
        b = catalog._path_identity(other_dir)
        if a[: len(b)] == b or b[: len(a)] == a:
            raise ValueError("该上游路径与已登记的资源重叠，请使用其他组别")
        other_coord = other["upstream"]
        if _group_key(other_coord) == _group_key(coord) and (
            other_coord["ref"] != coord["ref"]
            or other_coord["repo"] != coord["repo"]
            or other_coord["channel"] != coord["channel"]
        ):
            raise ValueError("同一组别的来源名称、大小写与跟踪分支必须一致")
    if dest.exists():
        raise ValueError("该位置已有文件，无法关联")
    meta = root / "library" / asset["id"] / "meta.toml"
    original = meta.read_bytes()
    data = tomllib.loads(original.decode())
    data["upstream"] = coord
    dest.parent.mkdir(parents=True, exist_ok=True)
    catalog.upstream_path(root, coord)
    src.rename(dest)
    try:
        catalog._atomic_write(meta, tomli_w.dumps(data).encode())
        return catalog.detail(root, asset["id"])
    except Exception:
        dest.rename(src)
        catalog._atomic_write(meta, original)
        raise


def _group_key(source: dict):
    return source["provider"], source["repo"].casefold(), source["channel"].casefold()


def router(hub: Hub) -> APIRouter:
    routes = APIRouter(prefix="/api/upstreams", tags=["上游来源"])

    @routes.post("/check")
    def check(item: Coordinate):
        catalog.upstream_path(hub.root, item.model_dump())
        return {"revision": upstream_fetch.latest(item.provider, item.repo, item.ref)}

    @routes.post("/preview")
    def preview(item: Preview):
        return upstream.preview(hub.root, workspace_lock=hub.lock, **item.model_dump())

    @routes.post("/apply")
    def apply(item: Update):
        with hub.lock:
            return upstream.apply(hub.root, **item.model_dump())

    @routes.delete("/preview/{token}")
    def discard(token: str):
        with hub.lock:
            return upstream.discard(hub.root, token)

    @routes.post("/bind")
    def bind(item: Bind):
        with hub.lock:
            return attach(hub, item)

    return routes
