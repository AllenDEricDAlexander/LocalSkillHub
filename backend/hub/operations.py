"""Validated local operations shared by the desktop worker and integration tests."""

from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from . import (
    catalog,
    git_sync,
    links,
    local_batch,
    resource_groups,
    upstream,
    upstream_batch,
    upstream_fetch,
)
from .config import assignment_data, group_assignment_data
from .core import Hub
from .source_binding import Bind, Coordinate, Preview, Update, attach
from .tool_profiles import TOOLS
from .usage import UsageIndex

Kind = Literal["skill", "subagent"]
Slug = Annotated[str, Field(min_length=1, max_length=64)]
Text = Annotated[str, Field(min_length=1, max_length=128)]


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class Source(Body):
    path: str
    kind: Kind


class ImportAsset(Source):
    slug: Slug
    category: Text = "未分类"
    tags: list[Text] = Field(default_factory=list)
    summary: str | None = None
    group: str = Field(default="", max_length=64)


class NewAsset(Body):
    kind: Kind
    slug: Slug
    category: Text = "未分类"
    tags: list[Text] = Field(default_factory=list)
    summary: str | None = None
    content: Annotated[str, Field(min_length=1, max_length=5_000_000)]


class Asset(NewAsset):
    updated_at: str | None = None
    group: str = Field(default="", max_length=64)


class AssetCreateBatch(Body):
    group: str = Field(default="", max_length=64)
    items: list[NewAsset] = Field(min_length=1)


class AssetRef(Body):
    asset_id: str


class TagCreate(Body):
    name: str
    asset_ids: list[str] = Field(default_factory=list)


class TagRename(Body):
    old_name: str
    new_name: str


class TagDelete(Body):
    name: str


class TagSetAssets(Body):
    name: str
    asset_ids: list[str]


class Metadata(AssetRef):
    category: Text
    tags: list[Text]
    summary: str
    updated_at: Annotated[str, Field(min_length=1)]


class ResourceVersion(Body):
    id: str
    updated_at: Annotated[str, Field(min_length=1)]


class ResourceGroup(Body):
    assets: list[ResourceVersion] = Field(min_length=1)
    action: Literal["local", "fork"]
    group: str = Field(max_length=64)
    repo: str | None = Field(default=None, max_length=258)
    ref: str | None = Field(default=None, max_length=256)


class Project(Body):
    id: Slug
    name: Text
    path: str | None = None


class TargetRef(Body):
    key: Slug


class Assignments(TargetRef):
    model_config = ConfigDict(extra="allow", hide_input_in_errors=True)
    __pydantic_extra__: dict[str, list[str]] = Field(init=False)
    codex: list[str]
    claude: list[str]
    previous: dict[str, list[str]]
    group_assignments: dict[str, list[str]] | None = None
    previous_groups: dict[str, list[str]] | None = None


class Homes(Body):
    model_config = ConfigDict(extra="allow", hide_input_in_errors=True)
    __pydantic_extra__: dict[str, str] = Field(init=False)
    codex: str
    claude: str
    project_dirs: dict[str, str] | None = None


class Apply(Body):
    revision: str
    keys: list[str] = Field(min_length=1)


class Rollback(Body):
    event_id: Annotated[int, Field(strict=True, gt=0)]


class Publish(Body):
    message: Annotated[str, Field(min_length=1, max_length=300)]


class TokenRef(Body):
    token: str


class BatchUpstream(Body):
    provider: Literal["github", "skillhub"]
    repo: str = Field(min_length=1, max_length=258)
    ref: str = Field(default="", max_length=256)
    channels: list[Slug] = Field(min_length=1)
    asset_ids: list[str] | None = Field(default=None, min_length=1)
    apply: bool = Field(strict=True)
    kind: Kind = "skill"


class Usage(Body):
    refresh: bool = Field(default=False, strict=True)


class HistoryQuery(Body):
    page: Annotated[int, Field(strict=True, ge=1)] | None = None
    page_size: Annotated[int, Field(strict=True, ge=1, le=200)] = 20
    target_id: str = Field(default="", max_length=64)
    tool: str = Field(default="", max_length=32)
    action: str = Field(default="", max_length=32)
    status: Literal["", "success", "error", "rollbackable"] = ""
    query: str = Field(default="", max_length=200)


class DeviceSave(Body):
    device_id: str | None = Field(default=None, max_length=128)
    name: str | None = Field(default=None, max_length=128)
    projects: dict[str, str] | None = None


class DeviceRemove(Body):
    device_id: Annotated[str, Field(min_length=1, max_length=128)]


class DeviceScanProjects(Body):
    parent_dir: str


def source_path(path: str) -> Path:
    source = Path(path.strip()).expanduser()
    if not source.is_absolute() or ".." in source.parts or source == Path(source.anchor):
        raise ValueError("请指定完整的资源路径")
    return source


def validation_message(error: ValidationError) -> str:
    # Report field names and validation errors without including resource contents.
    messages = [
        ".".join(map(str, item["loc"])) + ": " + item["msg"]
        for item in error.errors(include_url=False, include_input=False)
    ]
    return "请求参数无效：" + "；".join(messages)


class Operations:
    def __init__(self, root: Path, home: Path | None = None):
        self.hub = Hub(root, home)
        self.root = self.hub.root
        self.cfg = self.hub.config
        self.usage = UsageIndex(self.hub)
        # Dispatch through an explicit list. No paths, Python functions or shell
        # commands supplied by the WebView can become operation names.
        self.handlers = {
            "workspace": (Body, self.workspace),
            "usage": (Usage, lambda item: self.usage.report(item.refresh)),
            "scan": (Source, self.scan),
            "import_asset": (ImportAsset, self.import_asset),
            "asset_detail": (AssetRef, self.asset_detail),
            "asset_save": (Asset, self.asset_save),
            "asset_create_batch": (AssetCreateBatch, self.asset_create_batch),
            "asset_labels": (Metadata, self.asset_labels),
            "asset_remove": (AssetRef, self.asset_remove),
            "tag_create": (TagCreate, self.tag_create),
            "tag_rename": (TagRename, self.tag_rename),
            "tag_delete": (TagDelete, self.tag_delete),
            "tag_set_assets": (TagSetAssets, self.tag_set_assets),
            "resource_group": (ResourceGroup, self.resource_group),
            "project_create": (Project, self.project_create),
            "project_edit": (Project, self.project_edit),
            "project_remove": (TargetRef, self.project_remove),
            "device_save": (DeviceSave, self.device_save),
            "device_remove": (DeviceRemove, self.device_remove),
            "device_scan_projects": (DeviceScanProjects, self.device_scan_projects),
            "assign": (Assignments, self.assign),
            "settings": (Homes, self.settings),
            "apply": (Apply, self.apply),
            "history": (HistoryQuery, self.history),
            "rollback": (Rollback, self.rollback),
            "git_status": (Body, self.git_status),
            "git_fetch": (Body, self.git_fetch),
            "git_pull": (Body, self.git_pull),
            "git_publish": (Publish, self.git_publish),
            "upstream_check": (Coordinate, self.upstream_check),
            "upstream_batch": (BatchUpstream, self.upstream_batch),
            "upstream_preview": (Preview, self.upstream_preview),
            "upstream_apply": (Update, self.upstream_apply),
            "upstream_bind": (Bind, self.upstream_bind),
            "upstream_discard": (TokenRef, self.upstream_discard),
        }

    def dispatch(self, operation: str, data: dict):
        if not isinstance(operation, str) or operation not in self.handlers:
            raise ValueError("未知的本地操作")
        if not isinstance(data, dict):
            raise ValueError("请求参数必须为对象")  # noqa: TRY004 - invalid request
        model, handler = self.handlers[operation]
        try:
            item = model.model_validate(data)
        except ValidationError as exc:
            raise ValueError(validation_message(exc)) from None
        return handler(item)

    def workspace(self, item: Body):
        with self.hub.lock:
            return self.hub.workspace()

    def scan(self, item: Source):
        return catalog.scan(source_path(item.path), item.kind)

    def import_asset(self, item: ImportAsset):
        with self.hub.lock:
            return catalog.import_asset(
                self.root,
                source_path(item.path),
                item.kind,
                item.slug,
                item.category,
                item.tags,
                summary=item.summary,
                group=item.group,
            )

    def asset_detail(self, item: AssetRef):
        with self.hub.lock:
            return catalog.detail(self.root, item.asset_id)

    def asset_save(self, item: Asset):
        with self.hub.lock:
            if item.updated_at is not None:
                old = catalog.detail(self.root, f"{item.kind}/{item.slug}")
                if item.updated_at != old["updated_at"]:
                    raise ValueError("资源已变更，请重新打开后编辑")
            return catalog.save(
                self.root,
                item.kind,
                item.slug,
                item.content,
                item.category,
                item.tags,
                item.updated_at is None,
                summary=item.summary,
                group=item.group,
            )

    def asset_labels(self, item: Metadata):
        with self.hub.lock:
            return catalog.update_metadata(
                self.root, item.asset_id, item.category, item.tags, item.summary, item.updated_at
            )

    def tag_create(self, item: TagCreate):
        with self.hub.lock:
            return catalog.tag_create(self.root, item.name, item.asset_ids)

    def tag_rename(self, item: TagRename):
        with self.hub.lock:
            return catalog.tag_rename(self.root, item.old_name, item.new_name)

    def tag_delete(self, item: TagDelete):
        with self.hub.lock:
            return catalog.tag_delete(self.root, item.name)

    def tag_set_assets(self, item: TagSetAssets):
        with self.hub.lock:
            return catalog.tag_set_assets(self.root, item.name, item.asset_ids)

    def asset_create_batch(self, item: AssetCreateBatch):
        with self.hub.lock:
            return local_batch.create(self.root, **item.model_dump())

    def resource_group(self, item: ResourceGroup):
        with self.hub.lock:
            return resource_groups.change(self.root, **item.model_dump())

    def asset_remove(self, item: AssetRef):
        key = item.asset_id
        with self.hub.lock, self.hub.database() as db:
            if any(key in ids for t in self.cfg.targets() for ids in t["assignments"].values()):
                raise ValueError("资源仍被分配，请先取消分配并移除链接")
            if links.is_linked(db, key):
                raise ValueError("请先在全局分配或项目管理中同步移除受管链接")
            catalog.remove(self.root, key)
            return {"removed": key}

    def _auto_apply_safe(self) -> dict:
        with self.hub.lock:
            ws = self.hub.workspace()
            safe_keys = [
                row["key"]
                for row in ws["plan"]
                if row["action"] in ("create", "relink", "remove")
            ]
            if not safe_keys:
                return {"applied": 0, "failed": 0, "errors": []}
            res = self.hub.apply(ws["revision"], safe_keys)
            return {"applied": res["applied"], "failed": res["failed"], "errors": res["errors"]}

    def project_create(self, item: Project):
        with self.hub.lock:
            self.cfg.set_project(item.id, item.name, item.path, True)
            sync = self._auto_apply_safe() if item.path else {"applied": 0}
            return {"id": item.id, "applied": sync["applied"]}

    def project_edit(self, item: Project):
        with self.hub.lock:
            self.cfg.set_project(item.id, item.name, item.path, False)
            sync = self._auto_apply_safe() if item.path else {"applied": 0}
            return {"id": item.id, "applied": sync["applied"]}

    def device_save(self, item: DeviceSave):
        with self.hub.lock:
            updated, is_current = self.cfg.save_device(item.device_id, item.name, item.projects)
            sync = self._auto_apply_safe() if is_current else {"applied": 0}
            return {"device": updated, "applied": sync["applied"]}

    def device_remove(self, item: DeviceRemove):
        with self.hub.lock:
            removed = self.cfg.remove_device(item.device_id)
            return {"removed": removed}

    def device_scan_projects(self, item: DeviceScanProjects):
        with self.hub.lock:
            matched = self.cfg.scan_device_projects(item.parent_dir)
            sync = self._auto_apply_safe()
            return {"matched": matched, "applied": sync["applied"]}

    def project_remove(self, item: TargetRef):
        with self.hub.lock, self.hub.database() as db:
            assets = catalog.inventory(self.root)[0]
            rows = links.plan(
                db,
                self.root,
                self.cfg.targets(assets=assets),
                assets,
                self.cfg.homes(),
                self.cfg.project_dirs(),
            )
            if links.target_linked(db, item.key, rows):
                raise ValueError("请先在项目管理中同步移除项目链接")
            self.cfg.delete_project(item.key)
            return {"removed": item.key}

    def assign(self, item: Assignments):
        with self.hub.lock:
            values = {"codex": item.codex, "claude": item.claude, **(item.model_extra or {})}
            if not set(values).issubset(TOOLS) or not set(item.previous).issubset(TOOLS):
                raise ValueError("请求参数无效：未知工具")
            if item.group_assignments is not None and not set(item.group_assignments).issubset(TOOLS):
                raise ValueError("请求参数无效：未知工具")
            if item.previous_groups is not None and not set(item.previous_groups).issubset(TOOLS):
                raise ValueError("请求参数无效：未知工具")
            assets = catalog.inventory(self.root)[0]
            previous = assignment_data(item.previous)
            current = next((t for t in self.cfg.targets(assets=assets) if t["id"] == item.key), None)
            if not current or not set(values).issubset(item.previous):
                raise ValueError("分配清单已变更，请重新加载")
            if item.previous_groups is not None:
                prev_groups = group_assignment_data(item.previous_groups)
                if any(
                    current["direct_assignments"][tool] != previous[tool] for tool in item.previous
                ) or any(
                    current["group_assignments"][tool] != prev_groups[tool]
                    for tool in item.previous_groups
                ):
                    raise ValueError("分配清单已变更，请重新加载")
            else:
                if any(
                    current["assignments"][tool] != previous[tool]
                    and current["direct_assignments"][tool] != previous[tool]
                    for tool in item.previous
                ):
                    raise ValueError("分配清单已变更，请重新加载")
            self.cfg.assign(item.key, values, assets, item.group_assignments)
            return {"id": item.key}

    def settings(self, item: Homes):
        with self.hub.lock:
            values = {"codex": item.codex, "claude": item.claude, **(item.model_extra or {})}
            self.cfg.set_homes(values, item.project_dirs)
            return {"ok": True}

    def apply(self, item: Apply):
        with self.hub.lock:
            return self.hub.apply(item.revision, item.keys)

    def history(self, item: HistoryQuery | None = None):
        with self.hub.lock, self.hub.database() as db:
            if item is None or item.page is None:
                return links.history(db)
            return links.history_page(
                db,
                page=item.page,
                page_size=item.page_size,
                target_id=item.target_id,
                tool=item.tool,
                action=item.action,
                status=item.status,
                query=item.query,
            )

    def rollback(self, item: Rollback):
        with self.hub.lock, self.hub.database() as db:
            assets = catalog.inventory(self.root)[0]
            return links.rollback(
                db,
                self.root,
                self.cfg.targets(assets=assets),
                assets,
                self.cfg.homes(),
                item.event_id,
            )

    def git_status(self, item: Body):
        with self.hub.lock:
            return git_sync.status(self.root)

    def git_fetch(self, item: Body):
        with self.hub.lock:
            return git_sync.fetch(self.root)

    def git_pull(self, item: Body):
        with self.hub.lock:
            status = git_sync.pull(self.root)
            sync = self._auto_apply_safe()
            return {**status, "auto_synced": sync["applied"]}

    def git_publish(self, item: Publish):
        with self.hub.lock:
            assets, issues = catalog.inventory(self.root)
            try:
                catalog.list_tags(self.root, assets)
            except ValueError as exc:
                issues.append(f"tags.toml: {exc}")
            known = {a["id"] for a in assets}
            missing = {
                key for t in self.cfg.targets() for ids in t["assignments"].values() for key in ids
            } - known
            if issues or missing:
                raise ValueError("请先修复无效资源和分配清单：" + "、".join(issues + sorted(missing)))
            return git_sync.publish(self.root, item.message)

    def upstream_check(self, item: Coordinate):
        upstream._group_info(self.root, item.provider, item.repo, item.channel, item.ref, kind=item.kind)
        return {"revision": upstream_fetch.latest(item.provider, item.repo, item.ref)}

    def upstream_batch(self, item: BatchUpstream):
        return upstream_batch.run(self.root, workspace_lock=self.hub.lock, **item.model_dump())

    def upstream_preview(self, item: Preview):
        return upstream.preview(self.root, workspace_lock=self.hub.lock, **item.model_dump())

    def upstream_apply(self, item: Update):
        with self.hub.lock:
            return upstream.apply(self.root, **item.model_dump())

    def upstream_bind(self, item: Bind):
        with self.hub.lock:
            return attach(self.hub, item)

    def upstream_discard(self, item: TokenRef):
        with self.hub.lock:
            return upstream.discard(self.root, item.token)
