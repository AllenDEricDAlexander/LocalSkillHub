"""Preview and apply upstream skill imports against a local repository."""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import time
import tomllib
import unicodedata
import uuid
from contextlib import AbstractContextManager, nullcontext
from dataclasses import dataclass, field
from pathlib import Path

import tomli_w
import yaml

from . import catalog, upstream_fetch

# A preview is a bounded lease on downloaded bytes and the local state that
# the caller inspected. Applying never fetches a moving branch a second time.
PREVIEW_TTL = 60 * 60
PREVIEWS = "upstream-preview"
BACKUPS = "upstream-backups"
WRITABLE = frozenset({"new", "update"})


def _normalized(value: str) -> str:
    return unicodedata.normalize("NFC", value).casefold()


def _file_hash(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _file_map(path: Path) -> dict[str, str]:
    catalog._assert_real_path(path)
    if path.is_file():
        catalog._require_file(path)
        # A single-file payload has no internal relative path, including when
        # its staged filename differs from the installed TOML filename.
        return {"": _file_hash(path)}
    files, _ = catalog._walk_payload(path)
    return {
        unicodedata.normalize("NFC", file.relative_to(path).as_posix()): _file_hash(file)
        for file in files
    }


def _digest(files: dict[str, str]) -> str:
    return hashlib.sha256(
        json.dumps(files, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


@catalog._user_errors
def digest(path: Path) -> str:
    """Fingerprint relative file paths and bytes independently of platform timestamps."""
    return _digest(_file_map(catalog._absolute_path(path)))


def _group(source: dict) -> tuple[str, str, str]:
    return source["provider"], _normalized(source["repo"]), _normalized(source["channel"])


def _group_info(
    root: Path, provider: str, repo: str, channel: str, ref: str, kind: str = "skill"
) -> dict:
    kind = catalog._kind(kind)
    if kind == "subagent" and provider != "github":
        raise ValueError("Subagent 上游仅支持 GitHub")
    source = {
        "provider": provider,
        "repo": repo,
        "channel": channel,
        "path": "",
        "ref": ref,
        "kind": kind,
    }
    # Validate the tracking coordinate independently of a resource's physical
    # location. New imports validate the destination when evaluating entries.
    catalog._upstream_parts(source)
    return source


def _inventory(root: Path) -> list[dict]:
    assets, issues = catalog.inventory(root)
    if issues:
        raise ValueError("有资源无法验证，请先处理资源库校验错误：" + "；".join(issues[:3]))
    return assets


def _matching(assets: list[dict], group: dict) -> list[dict]:
    return [
        a
        for a in assets
        if a["kind"] == group.get("kind", "skill")
        and a.get("upstream")
        and _group(a["upstream"]) == _group(group)
    ]


def _meta_path(root: Path, asset_id: str) -> Path:
    kind, slug = catalog._asset_key(asset_id)
    return catalog._repo_path(root, "library", kind, slug, "meta.toml")


def _path_key(path: Path) -> tuple[str, ...]:
    return tuple(_normalized(part) for part in path.parts)


def _overlap(left: Path, right: Path) -> bool:
    a, b = _path_key(left), _path_key(right)
    return a[: len(b)] == b or b[: len(a)] == a


def _remote_skills(download: Path) -> list[tuple[str, Path]]:
    """Select outer skill directories, retaining their upstream relative paths."""
    catalog._assert_real_path(download)
    found = []
    todo = [download]
    while todo:
        directory = todo.pop()
        catalog._require_directory(directory)
        entry = directory / "SKILL.md"
        if entry.exists() or entry.is_symlink():
            relative = directory.relative_to(download).as_posix()
            found.append(("" if relative == "." else relative, directory))
            try:
                catalog._require_file(entry)
                catalog._parse_content("skill", entry.read_bytes().decode("utf-8"))
                catalog._walk_payload(directory)
            except (OSError, UnicodeError, ValueError, yaml.YAMLError):
                # Report an invalid outer candidate, but still discover valid children.
                pass
            else:
                continue
        children = [
            child
            for child in directory.iterdir()
            if not catalog._ignored(child) and not catalog._blocked(child)
        ]
        for child in sorted(children, reverse=True):
            catalog._check_stat(child)
            if child.is_dir():
                # _check_stat rejects links and special files before recursion.
                todo.append(child)
    return sorted(found)


def _remote_subagents(download: Path) -> list[tuple[str, Path]]:
    """Discover portable Codex agent definitions, ignoring other TOML files."""
    catalog._assert_real_path(download)
    found = []
    todo = [download]
    while todo:
        directory = todo.pop()
        catalog._require_directory(directory)
        for child in sorted(directory.iterdir(), reverse=True):
            if catalog._ignored(child) or catalog._blocked(child):
                continue
            catalog._check_stat(child)
            if child.is_dir():
                todo.append(child)
            elif child.suffix.lower() == ".toml":
                try:
                    catalog._parse_content("subagent", child.read_bytes().decode("utf-8"))
                except (OSError, UnicodeError, ValueError):
                    continue
                found.append((child.relative_to(download).as_posix(), child))
    return sorted(found)


def _payload_exists(path: Path, kind: str) -> bool:
    entry = path / "SKILL.md" if kind == "skill" else path
    return entry.exists() or entry.is_symlink()


def _unique_id(name: str, path: str, group: dict, reserved: set[str], kind: str) -> str:
    name = catalog._portable_name(name)
    candidate = name[:64].rstrip(".")
    if _normalized(candidate) in reserved:
        suffix = hashlib.sha256(
            json.dumps([group["provider"], group["repo"], group["channel"], path]).encode()
        ).hexdigest()[:10]
        base = f"{candidate[:53].rstrip('.')}-{suffix}"
        candidate = base
        attempt = 1
        while _normalized(candidate) in reserved:
            candidate = f"{base[:59]}-{attempt}"
            attempt += 1
    catalog._slug(candidate)
    reserved.add(_normalized(candidate))
    return f"{kind}/{candidate}"


def _item(
    path: str,
    name: str,
    asset_id: str,
    status: str,
    reason: str,
    local: dict[str, str] | None = None,
    remote: dict[str, str] | None = None,
    *,
    sync_metadata: bool = False,
) -> dict:
    before, after = local or {}, remote or {}
    added = len(after.keys() - before.keys())
    removed = len(before.keys() - after.keys())
    changed = sum(before[key] != after[key] for key in before.keys() & after.keys())
    key = hashlib.sha256(json.dumps([path, asset_id], ensure_ascii=False).encode()).hexdigest()[:24]
    return {
        "key": key,
        "name": name,
        "path": path,
        "asset_id": asset_id,
        "status": status,
        "sync_metadata": sync_metadata,
        "reason": reason,
        "added": added,
        "removed": removed,
        "changed": changed,
    }


def is_writable(row: dict) -> bool:
    """Whether a freshly evaluated row can be selected for application."""
    return row["status"] in WRITABLE or row["sync_metadata"]


def _evaluate(
    root: Path,
    download: Path,
    group: dict,
    revision: str,
    paths: list[str] | None = None,
    *,
    assets: list[dict] | None = None,
) -> list[dict]:
    """Compute visible records and validation fingerprints from the current tree."""
    if assets is None:
        assets = _inventory(root)
    kind = group.get("kind", "skill")
    matching = _matching(assets, group)
    existing = {_normalized(a["upstream"]["path"]): a for a in matching}
    if len(existing) != len(matching):
        raise ValueError("来源组内存在重复的上游路径，请先统一来源记录")
    reserved = {_normalized(a["slug"]) for a in assets if a["kind"] == kind}
    reserved_names = {_normalized(a["name"]): a["id"] for a in assets if a["kind"] == kind}
    tracked_paths = {
        (
            a["upstream"]["provider"],
            _normalized(a["upstream"]["repo"]),
            _normalized(a["upstream"]["path"]),
        ): a["id"]
        for a in assets
        if a["kind"] == kind and a.get("upstream")
    }
    registered = [root / a["source"] for a in assets]
    visited: set[str] = set()
    results = []
    planned: list[Path] = []

    # For an already imported group, keep the directory spelling used on disk.
    if matching:
        first = matching[0]["upstream"]
        if any(a["upstream"]["ref"] != group["ref"] for a in matching):
            raise ValueError("来源组的跟踪分支或版本已变更，请重新预览")
        group = {**group, "repo": first["repo"], "channel": first["channel"]}
        if any(
            (a["upstream"]["repo"], a["upstream"]["channel"]) != (group["repo"], group["channel"])
            for a in matching
        ):
            raise ValueError("同组来源目录大小写不一致，请先统一来源记录")

    if paths is not None:
        if not isinstance(paths, list) or not all(isinstance(path, str) for path in paths):
            raise ValueError("预览路径列表无效")
        if set(paths) != {a["upstream"]["path"] for a in matching}:
            raise ValueError("来源组已登记的路径发生变化，请重新检查上游")
        for path in paths:
            # Tracking coordinates may differ from the existing payload path,
            # for example when a resource follows a fork.
            coordinate = {**group, "path": path}
            catalog._upstream_parts(coordinate)
            catalog._check_upstream_kind(kind, coordinate)
    candidates = (
        (_remote_skills(download) if kind == "skill" else _remote_subagents(download))
        if paths is None
        else [(path, download / path) for path in paths if _payload_exists(download / path, kind)]
    )
    if kind == "subagent" and paths is None:
        # Report invalid registered agent definitions as conflicts rather than
        # silently dropping them when discovering new, valid TOML files.
        discovered = {_normalized(path) for path, _ in candidates}
        candidates.extend(
            (a["upstream"]["path"], download / a["upstream"]["path"])
            for entry, a in existing.items()
            if entry not in discovered and _payload_exists(download / a["upstream"]["path"], kind)
        )
        candidates.sort()
    for path, remote_dir in candidates:
        entry = _normalized(path)
        prior = existing.get(entry)
        if entry in visited:
            raise ValueError("上游含有大小写重复的资源路径")
        visited.add(entry)
        asset_id = prior["id"] if prior else ""
        name = prior["name"] if prior else (remote_dir.name if path else group["repo"].split("/")[-1])
        source = {
            **{key: value for key, value in group.items() if key != "kind"},
            "path": prior["upstream"]["path"] if prior else path,
            "revision": revision,
            "digest": "",
            "modified": False,
        }
        before = {}
        after = {}
        metadata_hash = ""
        sync_metadata = False
        restore_alias = False
        destination = None
        try:
            catalog._assert_real_path(remote_dir)
            remote_entry = remote_dir / "SKILL.md" if kind == "skill" else remote_dir
            catalog._require_file(remote_entry)
            name, _ = catalog._parse_content(kind, remote_entry.read_bytes().decode("utf-8"))
            after = _file_map(remote_dir)
            source["digest"] = _digest(after)
            if not prior:
                owner = reserved_names.get(_normalized(name))
                if owner:
                    raise ValueError(f"已存在同名资源 {owner}，请使用已登记的资源")
                owner = tracked_paths.get(
                    (group["provider"], _normalized(group["repo"]), _normalized(path))
                )
                if owner:
                    raise ValueError(f"上游路径已由 {owner} 跟踪，请使用已登记的资源")
                asset_id = _unique_id(name, path, group, reserved, kind)
            if prior:
                metadata_hash = _file_hash(_meta_path(root, prior["id"]))
                destination = root / prior["source"]
                before = _file_map(destination)
                payload_name = prior.get("payload_name", prior["name"])
                # Earlier imports prefixed the name inside SKILL.md to keep
                # installations distinct. Restore upstream bytes, keeping that
                # local installation name in metadata instead. An unrelated
                # rename or a second upstream rename still needs review.
                restore_alias = (
                    kind == "skill"
                    and prior["upstream"]["modified"]
                    and "payload_name" not in prior
                    and name == Path(path).name
                    and payload_name.endswith("-" + name)
                )
                if name != payload_name and not restore_alias:
                    raise ValueError(
                        f"上游资源名称由 {payload_name} 变为 {name}，更新可能破坏原有分发配置"
                    )
                name = prior["name"]
            else:
                destination = catalog.upstream_path(root, source, kind)
                if destination.exists():
                    raise ValueError("目标目录已有未注册内容，请先检查对应文件")
                if any(_overlap(destination, target) for target in registered):
                    raise ValueError("目标目录与已注册资源重叠")
            if any(_overlap(destination, target) for target in planned):
                raise ValueError("目标目录与其他候选资源重叠")
            planned.append(destination)
            if prior is None:
                status, reason = "new", "可导入此资源"
                reserved_names[_normalized(name)] = asset_id
            elif before == after:
                sync_metadata = any(
                    prior["upstream"][key] != source[key] for key in ("revision", "digest", "modified")
                )
                status = "same"
                reason = "文件内容一致，可同步上游版本记录" if sync_metadata else "文件内容与上游一致"
            else:
                status = "update"
                reason = (
                    f"恢复上游原文，保留安装名 {name}"
                    if restore_alias
                    else "文件内容不同，可拉取上游版本覆盖"
                )
        except (OSError, UnicodeError, ValueError, yaml.YAMLError) as exc:
            status, reason = "conflict", str(exc)
        row = _item(path, name, asset_id, status, reason, before, after, sync_metadata=sync_metadata)
        results.append(
            {
                "row": row,
                "source": source,
                "local_digest": _digest(before) if prior and before else "",
                "remote_digest": _digest(after) if after else "",
                "meta_digest": metadata_hash,
                **({"restore_alias": True} if restore_alias else {}),
                "updated_at": prior["updated_at"] if prior else "",
            }
        )

    for entry, prior in existing.items():
        if entry in visited:
            continue
        source = prior["upstream"]
        before = _file_map(root / prior["source"])
        row = _item(
            source["path"],
            prior["name"],
            prior["id"],
            "missing",
            "上游已找不到对应目录，保留本地资源",
            before,
        )
        results.append(
            {
                "row": row,
                "source": source,
                "local_digest": _digest(before),
                "remote_digest": "",
                "meta_digest": _file_hash(_meta_path(root, prior["id"])),
                "updated_at": prior["updated_at"],
            }
        )
    return sorted(results, key=lambda item: (item["row"]["path"], item["row"]["asset_id"]))


def _cache_dir(root: Path, token: str) -> Path:
    if not isinstance(token, str) or re.fullmatch(r"[a-f0-9]{32}", token) is None:
        raise ValueError("无效的上游预览标识")
    return catalog._repo_path(root, ".local", PREVIEWS, token)


def _record_preview(
    root: Path,
    cache: Path,
    group: dict,
    revision: str,
    paths: list[str] | None,
    *,
    assets: list[dict] | None = None,
    download: Path | None = None,
) -> dict:
    """Record an inspected snapshot. The caller holds the workspace lock."""
    if not isinstance(revision, str) or not revision.strip():
        raise ValueError("上游未返回有效版本")
    state = _evaluate(
        root,
        download if download is not None else cache / "download",
        group,
        revision,
        paths,
        assets=assets,
    )
    token = cache.name
    record = {
        "version": 1,
        "token": token,
        "created": time.time(),
        "group": group,
        "revision": revision,
        "paths": paths,
        "state": state,
    }
    (cache / "preview.json").write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    return {
        "token": token,
        "provider": group["provider"],
        "repo": group["repo"],
        "channel": group["channel"],
        "ref": group["ref"],
        "revision": revision,
        "kind": group.get("kind", "skill"),
        "items": [entry["row"] for entry in state],
    }


@catalog._user_errors
def preview(
    root: Path,
    provider: str,
    repo: str,
    channel: str = "default",
    ref: str = "",
    *,
    kind: str = "skill",
    registered_only: bool = False,
    workspace_lock: AbstractContextManager | None = None,
) -> dict:
    root = catalog._root(root)
    token = uuid.uuid4().hex
    # Serialize reads of the managed library, but allow the rest of the UI
    # to use the workspace while fetching into this preview's private cache.
    lock = workspace_lock if workspace_lock is not None else nullcontext()
    with lock:
        group = _group_info(root, provider, repo, channel, ref, kind)
        matching = _matching(_inventory(root), group)
    if matching:
        tracked = matching[0]["upstream"]
        group["repo"], group["channel"] = tracked["repo"], tracked["channel"]
        if any(a["upstream"]["ref"] != tracked["ref"] for a in matching):
            raise ValueError("同组资源记录了多个跟踪分支，请先统一来源记录")
        if ref and ref != tracked["ref"]:
            raise ValueError("该组已有跟踪分支或版本，请使用其他组别跟踪不同版本")
        group["ref"] = tracked["ref"]
    if registered_only and not matching:
        raise ValueError("该来源组尚未登记资源，请先探索上游资源")
    paths = sorted({a["upstream"]["path"] for a in matching}) if registered_only else None
    cache = _cache_dir(root, token)
    download = cache / "download"
    download.mkdir(parents=True, exist_ok=False)
    try:
        revision = upstream_fetch.fetch(provider, group["repo"], group["ref"], download, paths=paths)
        with lock:
            return _record_preview(root, cache, group, revision, paths)
    except BaseException:
        shutil.rmtree(cache)
        raise


def _copy_payload(source: Path, destination: Path) -> None:
    catalog._assert_real_path(source)
    if source.is_file():
        catalog._require_file(source)
        shutil.copy2(source, destination, follow_symlinks=False)
        return
    files, directories = catalog._walk_payload(source)
    destination.mkdir()
    for directory in directories:
        (destination / directory.relative_to(source)).mkdir(parents=True, exist_ok=True)
    for file in files:
        catalog._assert_real_path(file)
        target = destination / file.relative_to(source)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(file, target, follow_symlinks=False)


@dataclass
class _Transfer:
    destination: Path
    meta: Path
    stage: Path
    backup: Path
    existing: bool
    local_digest: str
    meta_digest: str
    metadata_only: bool
    created: list[Path] = field(default_factory=list)
    moved_payload: bool = False
    moved_meta: bool = False
    installed_payload: bool = False
    installed_meta: bool = False

    def _mkdirs(self, path: Path) -> None:
        catalog._assert_real_path(path, missing_ok=True)
        missing = []
        parent = path
        while not parent.exists():
            missing.append(parent)
            parent = parent.parent
        for directory in reversed(missing):
            directory.mkdir()
            self.created.append(directory)

    def validate_local(self) -> None:
        catalog._assert_real_path(self.destination, missing_ok=True)
        catalog._assert_real_path(self.meta, missing_ok=True)
        if self.existing:
            if (
                digest(self.destination) != self.local_digest
                or _file_hash(self.meta) != self.meta_digest
            ):
                raise ValueError("本地文件或元数据已变更，请重新检查上游")
        elif self.destination.exists() or self.meta.parent.exists():
            raise ValueError("预览后又创建了同名资源或来源目录，请重新检查上游")

    def install(self) -> None:
        self.validate_local()
        if not self.metadata_only:
            self._mkdirs(self.destination.parent)
        self._mkdirs(self.meta.parent)
        self.backup.mkdir(parents=True)
        if self.existing:
            if not self.metadata_only:
                self.destination.rename(self.backup / "payload")
                self.moved_payload = True
            self.meta.rename(self.backup / "meta.toml")
            self.moved_meta = True
        if not self.metadata_only:
            (self.stage / "payload").rename(self.destination)
            self.installed_payload = True
        (self.stage / "meta.toml").rename(self.meta)
        self.installed_meta = True

    def rollback(self) -> None:
        if self.installed_meta:
            self.meta.rename(self.stage / "meta.toml")
        if self.installed_payload:
            self.destination.rename(self.stage / "payload")
        if self.moved_meta:
            (self.backup / "meta.toml").rename(self.meta)
        if self.moved_payload:
            (self.backup / "payload").rename(self.destination)
        for directory in reversed(self.created):
            try:
                directory.rmdir()
            except OSError:
                pass


def _prepare(
    root: Path, cache: Path, backup: Path, download: Path, entries: list[dict]
) -> list[_Transfer]:
    transfers = []
    stage_root = cache / "stage"
    for entry in entries:
        row, source = entry["row"], entry["source"]
        kind, slug = catalog._asset_key(row["asset_id"])
        meta = _meta_path(root, row["asset_id"])
        existing = row["status"] != "new"
        metadata_only = row["sync_metadata"]
        if existing:
            catalog._require_file(meta)
            raw = tomllib.loads(meta.read_text(encoding="utf-8"))
            physical = catalog.stored_source(raw)
            if physical is None:
                raise ValueError("本地资源位置已变化，请重新检查上游")
            destination = catalog.upstream_path(root, physical, kind)
            metadata = catalog._canonical_metadata(raw, kind)
        else:
            destination = catalog.upstream_path(root, source, kind)
            metadata = {"category": "未分类", "tags": [], "imported_scope": ""}
        if entry.get("restore_alias"):
            metadata["install_name"] = row["name"]
        metadata["upstream"] = {**metadata.get("upstream", {}), **source}
        staged = stage_root / slug
        staged.mkdir()
        remote = download / row["path"]
        fingerprint_dir = remote
        if not metadata_only:
            _copy_payload(remote, staged / "payload")
            fingerprint_dir = staged / "payload"
        if digest(fingerprint_dir) != entry["remote_digest"]:
            raise ValueError("预览文件内容已变化，请重新检查上游")
        catalog._atomic_write(
            staged / "meta.toml",
            tomli_w.dumps(metadata).encode("utf-8"),
            newer_than=entry["updated_at"] or None,
        )
        transfer = _Transfer(
            destination,
            meta,
            staged,
            backup / slug,
            existing,
            entry["local_digest"],
            entry["meta_digest"],
            metadata_only,
        )
        transfer.validate_local()
        transfers.append(transfer)
    return transfers


@catalog._user_errors
def _read_preview(cache: Path) -> dict:
    manifest = cache / "preview.json"
    if not manifest.is_file():
        raise ValueError("上游预览已失效，请重新检查上游")
    catalog._require_file(manifest)
    try:
        record = json.loads(manifest.read_text(encoding="utf-8"))
        if (
            record["version"] != 1
            or record["token"] != cache.name
            or not isinstance(record["created"], (int, float))
            or not isinstance(record["state"], list)
            or not isinstance(record["group"], dict)
            or not all(
                isinstance(record["group"].get(key), str)
                for key in ("provider", "repo", "channel", "ref")
            )
            or record["group"].get("kind", "skill") not in ("skill", "subagent")
            or not isinstance(record["revision"], str)
            or (record["paths"] is not None and not isinstance(record["paths"], list))
        ):
            raise ValueError("上游预览记录已失效，请重新检查上游")
    except (TypeError, KeyError, json.JSONDecodeError) as exc:
        raise ValueError("无法读取上游预览记录，请重新检查上游") from exc
    return record


@catalog._user_errors
def discard(root: Path, token: str) -> dict:
    root = catalog._root(root)
    cache = _cache_dir(root, token)
    if not cache.exists():
        return {"discarded": False}
    _read_preview(cache)
    # A failed rollback retains a stage that may still contain recovery data.
    if (cache / "stage").exists():
        raise ValueError("该预览含有未完成的应用记录，请先检查本地备份")
    shutil.rmtree(cache)
    return {"discarded": True}


@catalog._user_errors
def apply(
    root: Path,
    token: str,
    keys: list[str],
    allow_modified: bool = False,
    *,
    download: Path | None = None,
) -> dict:
    """Apply explicitly selected content updates and version-record corrections."""
    root = catalog._root(root)
    cache = _cache_dir(root, token)
    record = _read_preview(cache)
    if time.time() - record["created"] > PREVIEW_TTL:
        raise ValueError("上游预览已过期，请重新检查上游")
    group = record["group"]
    _group_info(
        root,
        group["provider"],
        group["repo"],
        group["channel"],
        group["ref"],
        group.get("kind", "skill"),
    )
    if not isinstance(keys, list) or not keys or not all(isinstance(key, str) for key in keys):
        raise ValueError("请先选择需要导入或更新的资源")
    if not isinstance(allow_modified, bool):
        raise ValueError("allow_modified 必须为布尔值")  # noqa: TRY004 - legacy client parameter
    # allow_modified is retained for compatibility. Selection authorizes replacement
    # with the downloaded upstream snapshot, regardless of local customization.
    if len(set(keys)) != len(keys):
        raise ValueError("所选资源重复，请重新选择")
    download = download if download is not None else cache / "download"
    state = _evaluate(root, download, group, record["revision"], record["paths"])
    if state != record["state"]:
        raise ValueError("本地资源或预览文件已发生变化，请重新检查上游")
    by_key = {entry["row"]["key"]: entry for entry in state}
    if any(key not in by_key or not is_writable(by_key[key]["row"]) for key in keys):
        raise ValueError("所选资源存在不可应用的操作，请重新选择")
    selected = [by_key[key] for key in keys]

    backup = catalog._repo_path(root, ".local", BACKUPS, token)
    if backup.exists() or (cache / "stage").exists():
        raise ValueError("该预览已使用，请重新检查上游")
    # Exclusive staging-directory creation protects cleanup from another apply.
    stage = cache / "stage"
    try:
        stage.mkdir()
    except FileExistsError as exc:
        raise ValueError("该预览已在应用中，请重新检查上游") from exc
    started = []
    backup_created = False
    try:
        transfers = _prepare(root, cache, backup, download, selected)
        backup.mkdir(parents=True, exist_ok=False)
        backup_created = True
        backup_record = {**record, "applied_keys": keys}
        (backup / "preview.json").write_text(
            json.dumps(backup_record, ensure_ascii=False), encoding="utf-8"
        )
        for transfer in transfers:
            started.append(transfer)
            transfer.install()
        _, issues = catalog.inventory(root)
        if issues:
            raise ValueError("更新后资源库校验失败：" + "；".join(issues[:3]))
    except BaseException as exc:
        failures = []
        for transfer in reversed(started):
            try:
                transfer.rollback()
            except OSError as rollback_error:
                failures.append(str(rollback_error))
        if failures:
            raise ValueError(
                f"恢复资源时发生错误，保留备份 {backup.relative_to(root)}：{'；'.join(failures)}"
            ) from exc
        shutil.rmtree(stage)
        if backup_created:
            shutil.rmtree(backup)
        raise
    # A committed backup prevents replay even if cache cleanup fails.
    shutil.rmtree(cache, ignore_errors=True)
    synced = sum(transfer.metadata_only for transfer in transfers)
    return {
        "applied": len(transfers) - synced,
        "synced": synced,
        "backup": backup.relative_to(root).as_posix(),
    }
