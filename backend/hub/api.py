"""Loopback HTTP API. Vite proxies /api without exposing the filesystem."""

import os
import secrets
import sqlite3
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import catalog, git_sync, links
from .core import ROOT, Hub
from .source_routes import router as upstream_router

Kind = Literal["skill", "subagent"]
Slug = Annotated[str, Field(min_length=1, max_length=64)]
Text = Annotated[str, Field(min_length=1, max_length=128)]


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Source(Body):
    path: str
    kind: Kind


class ImportAsset(Source):
    slug: Slug
    category: Text = "未分类"
    tags: list[Text] = []
    summary: str | None = None


class Asset(Body):
    kind: Kind
    slug: Slug
    category: Text = "未分类"
    tags: list[Text] = []
    summary: str | None = None
    content: Annotated[str, Field(min_length=1, max_length=5_000_000)]
    updated_at: str | None = None


class Metadata(Body):
    category: Text
    tags: list[Text]
    summary: str
    updated_at: Annotated[str, Field(min_length=1)]


class Project(Body):
    id: Slug
    name: Text
    path: str | None = None


class Assignments(Body):
    codex: list[str]
    claude: list[str]
    previous: dict[str, list[str]]


class Homes(Body):
    codex: str
    claude: str


class Apply(Body):
    revision: str
    keys: list[str] = Field(min_length=1)


class Publish(Body):
    message: Annotated[str, Field(min_length=1, max_length=300)]


def source_path(path: str) -> Path:
    source = Path(path.strip()).expanduser()
    if not source.is_absolute() or ".." in source.parts or source == Path(source.anchor):
        raise ValueError("请指定完整的资源路径")
    return source


def create_app(root: Path = ROOT, home: Path | None = None):
    hub = Hub(root, home)
    root = hub.root
    cfg = hub.config
    app = FastAPI(title="LocalSkillHub", version="0.1.0")
    app.include_router(upstream_router(hub))
    token = secrets.token_urlsafe(32)

    @app.middleware("http")
    async def local_only(request: Request, call_next):
        origin = request.headers.get("origin")
        if origin and (
            urlsplit(origin).netloc != request.headers.get("host") or not origin.startswith("http://")
        ):
            return JSONResponse({"detail": "仅允许从本地管理页面访问"}, status_code=403)
        if request.method not in {"GET", "HEAD"} and not secrets.compare_digest(
            request.headers.get("x-hub-token", "").encode(), token.encode()
        ):
            return JSONResponse({"detail": "本地会话已过期，请刷新页面"}, status_code=403)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost", "[::1]"])

    @app.exception_handler(ValueError)
    @app.exception_handler(OSError)
    @app.exception_handler(sqlite3.Error)
    async def handle_error(request, exc):
        return JSONResponse(
            {"detail": str(exc)}, status_code=409 if isinstance(exc, ValueError) else 400
        )

    @app.get("/api/session")
    def session():
        return {"token": token}

    @app.get("/api/workspace")
    def workspace():
        with hub.lock:
            return hub.workspace()

    @app.post("/api/scan")
    def scan(item: Source):
        return catalog.scan(source_path(item.path), item.kind)

    @app.post("/api/import")
    def import_asset(item: ImportAsset):
        with hub.lock:
            return catalog.import_asset(
                root,
                source_path(item.path),
                item.kind,
                item.slug,
                item.category,
                item.tags,
                summary=item.summary,
            )

    @app.get("/api/assets/{kind}/{slug}")
    def detail(kind: Kind, slug: Slug):
        with hub.lock:
            return catalog.detail(root, f"{kind}/{slug}")

    @app.post("/api/assets")
    def save(data: Asset):
        with hub.lock:
            if data.updated_at is not None:
                old = catalog.detail(root, f"{data.kind}/{data.slug}")
                if data.updated_at != old["updated_at"]:
                    raise ValueError("资源已变更，请重新打开后编辑")
            return catalog.save(
                root,
                data.kind,
                data.slug,
                data.content,
                data.category,
                data.tags,
                data.updated_at is None,
                summary=data.summary,
            )

    @app.patch("/api/assets/{kind}/{slug}")
    def update_metadata(kind: Kind, slug: Slug, data: Metadata):
        with hub.lock:
            return catalog.update_metadata(
                root, f"{kind}/{slug}", data.category, data.tags, data.summary, data.updated_at
            )

    @app.delete("/api/assets/{kind}/{slug}")
    def delete(kind: Kind, slug: Slug):
        key = f"{kind}/{slug}"
        with hub.lock, hub.database() as db:
            if any(key in ids for t in cfg.targets() for ids in t["assignments"].values()):
                raise ValueError("资源仍被分配，请先取消分配并移除链接")
            if links.is_linked(db, key):
                raise ValueError("请先在链接计划中移除受管链接")
            catalog.remove(root, key)
            return {"removed": key}

    @app.post("/api/projects")
    def create_project(item: Project):
        with hub.lock:
            cfg.set_project(item.id, item.name, item.path, True)
            return {"id": item.id}

    @app.put("/api/projects")
    def edit_project(item: Project):
        with hub.lock:
            cfg.set_project(item.id, item.name, item.path, False)
            return {"id": item.id}

    @app.delete("/api/projects/{key}")
    def delete_project(key: str):
        with hub.lock, hub.database() as db:
            if links.target_linked(db, key):
                raise ValueError("请先在链接计划中移除项目链接")
            cfg.delete_project(key)
            return {"removed": key}

    @app.put("/api/targets/{key}")
    def assign(key: str, item: Assignments):
        with hub.lock:
            current = next((t for t in cfg.targets() if t["id"] == key), None)
            if not current or current["assignments"] != item.previous:
                raise ValueError("分配清单已变更，请重新加载")
            cfg.assign(key, {"codex": item.codex, "claude": item.claude}, catalog.inventory(root)[0])
            return {"id": key}

    @app.put("/api/settings")
    def settings(item: Homes):
        with hub.lock:
            cfg.set_homes(item.model_dump())
            return {"ok": True}

    @app.post("/api/apply")
    def apply(item: Apply):
        with hub.lock:
            return hub.apply(item.revision, item.keys)

    @app.get("/api/history")
    def history():
        with hub.lock, hub.database() as db:
            return links.history(db)

    @app.post("/api/rollback/{event_id}")
    def rollback(event_id: int):
        with hub.lock, hub.database() as db:
            return links.rollback(
                db, root, cfg.targets(), catalog.inventory(root)[0], cfg.homes(), event_id
            )

    @app.get("/api/git")
    def status():
        with hub.lock:
            return git_sync.status(root)

    @app.post("/api/git/fetch")
    def fetch():
        with hub.lock:
            return git_sync.fetch(root)

    @app.post("/api/git/pull")
    def pull():
        with hub.lock:
            return git_sync.pull(root)

    @app.post("/api/git/publish")
    def publish(item: Publish):
        with hub.lock:
            assets, issues = catalog.inventory(root)
            known = {a["id"] for a in assets}
            missing = {
                key for t in cfg.targets() for ids in t["assignments"].values() for key in ids
            } - known
            if issues or missing:
                raise HTTPException(
                    409, "请先修复无效资源和分配清单：" + "、".join(issues + sorted(missing))
                )
            return git_sync.publish(root, item.message)

    return app


app = create_app(Path(os.environ.get("LSH_ROOT", ROOT)))
