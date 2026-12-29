"""Plan and apply explicitly selected, locally owned symbolic links."""

from __future__ import annotations

import errno
import hashlib
import importlib.util
import json
import os
import sqlite3
import stat
import sys
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

from .config import project_skill_dir
from .tool_profiles import LABELS, PROJECT_DIRS, TOOLS

ACTIONS = ("create", "remove", "relink", "adopt")
RECORD_FIELDS = (
    "key",
    "target_id",
    "target_name",
    "tool",
    "asset_id",
    "name",
    "source",
    "destination",
)


def _init(db: sqlite3.Connection) -> None:
    db.execute("""
        CREATE TABLE IF NOT EXISTS links (
            key TEXT PRIMARY KEY,
            target_id TEXT NOT NULL,
            target_name TEXT NOT NULL,
            tool TEXT NOT NULL,
            asset_id TEXT NOT NULL,
            name TEXT NOT NULL,
            source TEXT NOT NULL,
            destination TEXT NOT NULL UNIQUE
        )
    """)
    db.execute("""
        CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at TEXT NOT NULL,
            action TEXT NOT NULL,
            target_id TEXT NOT NULL,
            tool TEXT NOT NULL,
            asset_id TEXT NOT NULL,
            destination TEXT NOT NULL,
            status TEXT NOT NULL,
            message TEXT NOT NULL,
            before_record TEXT,
            after_record TEXT,
            before_state TEXT,
            after_state TEXT,
            backup_path TEXT,
            rollback_of INTEGER REFERENCES events(id)
        )
    """)


def _absolute(value: str | Path) -> Path:
    path = Path(value)
    if not path.is_absolute():
        raise ValueError(f"需要绝对路径：{value}")
    path = Path(os.path.abspath(path))
    if sys.platform == "darwin":
        # macOS exposes /tmp and /var as system aliases to /private.
        # Normalize only these verified aliases; user-defined symlinks remain
        # subject to the normal parent-path check.
        for alias in (Path("/tmp"), Path("/var")):
            real = Path("/private") / alias.name
            if path.is_relative_to(alias) and alias.is_symlink() and alias.resolve() == real:
                return real / path.relative_to(alias)
    return path


def _path_key(path: str | Path) -> str:
    value = os.path.normcase(os.path.abspath(path))
    if os.name == "nt":
        # Windows readlink can return the extended-length substitution path.
        if value.startswith("\\\\?\\unc\\"):
            value = "\\\\" + value[8:]
        elif value.startswith("\\\\?\\"):
            value = value[4:]
    # Use portable names on case-sensitive and case-insensitive filesystems.
    return value.casefold()


def _same_path(left: str | Path, right: str | Path) -> bool:
    # Filesystem ownership checks must compare actual paths. On POSIX, a
    # differently cased link might point to an entirely different asset.
    left_path = os.path.normcase(os.path.abspath(left))
    right_path = os.path.normcase(os.path.abspath(right))
    if os.name == "nt":
        return _path_key(left) == _path_key(right)
    return left_path == right_path


def _lstat(path: Path) -> os.stat_result | None:
    try:
        return path.lstat()
    except FileNotFoundError:
        return None


def _is_link(st: os.stat_result) -> bool:
    return stat.S_ISLNK(st.st_mode) or bool(
        getattr(st, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    )


def _validate_parents(path: Path) -> None:
    for parent in reversed(path.parents):
        st = _lstat(parent)
        if st is None:
            continue
        if _is_link(st):
            raise ValueError(f"拒绝通过父级软链接访问：{parent}")
        if not stat.S_ISDIR(st.st_mode):
            raise ValueError(f"父级路径不是目录：{parent}")


def _validate_name(name: str) -> None:
    invalid_chars = '<>:"/\\|?*'
    stem = name.partition(".")[0].rstrip(" ").upper()
    reserved = {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"}
    reserved.update(prefix + digit for prefix in ("COM", "LPT") for digit in "0123456789¹²³")
    if (
        not name
        or name in (".", "..")
        or name[-1] in (".", " ")
        or any(char in invalid_chars or ord(char) < 32 for char in name)
        or stem in reserved
    ):
        raise ValueError(f"无效安装名称：{name!r}")


def _inside(path: Path, directory: Path) -> bool:
    return path != directory and path.is_relative_to(directory)


def _source_path(root: Path, source: str) -> Path:
    relative = PurePosixPath(source)
    if (
        not source
        or relative.is_absolute()
        or "\\" in source
        or any(part in ("", ".", "..") for part in source.split("/"))
        or PureWindowsPath(source).drive
    ):
        raise ValueError(f"资源路径越界或无效：{source!r}")
    path = root.joinpath(*relative.parts)
    if not _inside(path, root):
        raise ValueError(f"资源路径越界：{source!r}")
    if path.is_relative_to(root / ".local") or path.is_relative_to(root / ".git"):
        raise ValueError(f"资源路径位于本地状态或 Git 目录：{source!r}")
    return path


def _asset_kind(asset_id: str) -> str:
    return asset_id.partition("/")[0]


def _validate_source(root: Path, source: Path, kind: str) -> None:
    if not _inside(source, root):
        raise ValueError(f"资源路径越界：{source}")
    if source.is_relative_to(root / ".local") or source.is_relative_to(root / ".git"):
        raise ValueError(f"资源路径不可分发：{source}")
    _validate_parents(source)
    st = _lstat(source)
    if st is None:
        raise ValueError(f"资源源文件已丢失：{source}")
    if _is_link(st):
        raise ValueError(f"资源源路径不能是软链接：{source}")
    if kind == "skill" and not stat.S_ISDIR(st.st_mode):
        raise ValueError(f"Skill 源路径不是目录：{source}")
    if kind == "subagent" and not stat.S_ISREG(st.st_mode):
        raise ValueError(f"Subagent 源路径不是普通文件：{source}")
    if kind not in ("skill", "subagent"):
        raise ValueError(f"未知资源类型：{kind}")


def _destination(
    target: dict, tool: str, asset: dict, homes: dict[str, Path], project_dirs: dict[str, str]
) -> Path:
    name = asset["name"]
    _validate_name(name)
    kind = asset["kind"]
    if kind == "subagent":
        if tool != "codex":
            raise ValueError(f"{LABELS[tool]} 不支持分发 Codex subagent TOML")
        name += ".toml"
        folder = "agents"
    elif kind == "skill":
        folder = "skills"
    else:
        raise ValueError(f"未知资源类型：{kind}")

    if target["id"] == "global":
        if tool not in homes:
            raise ValueError(f"未配置 {tool} 全局目录")
        home = _absolute(homes[tool])
        if home == Path(home.anchor):
            raise ValueError("不能将文件系统根目录作为工具配置目录")
        return home / folder / name

    project = _absolute(target["path"])
    _validate_parents(project)
    project_stat = _lstat(project)
    if project_stat is None or not stat.S_ISDIR(project_stat.st_mode) or _is_link(project_stat):
        raise ValueError(f"项目路径不存在、不是目录或是软链接：{project}")
    directory = ".codex/agents" if kind == "subagent" else project_skill_dir(project_dirs[tool])
    if not directory:
        raise ValueError(f"未配置 {LABELS[tool]} 项目 Skill 目录")
    return project / directory / name


def _inspect(path: Path) -> dict:
    _validate_parents(path)
    st = _lstat(path)
    if st is None:
        return {"kind": "missing"}
    if stat.S_ISLNK(st.st_mode):
        link = Path(os.readlink(path))
        if not link.is_absolute():
            link = path.parent / link
        return {"kind": "link", "source": str(_absolute(link))}
    if _is_link(st):
        return {"kind": "other"}
    if stat.S_ISDIR(st.st_mode):
        return {"kind": "directory"}
    if stat.S_ISREG(st.st_mode):
        return {"kind": "file"}
    return {"kind": "other"}


def _bytecode_cache(folder: Path) -> bool:
    """Only generated bytecode with corresponding Python sources may be omitted."""
    if folder.name != "__pycache__" or not folder.is_dir() or _is_link(folder.lstat()):
        return False
    for child in folder.iterdir():
        st = child.lstat()
        if _is_link(st) or not stat.S_ISREG(st.st_mode) or child.suffix != ".pyc":
            return False
        try:
            source = Path(importlib.util.source_from_cache(str(child)))
        except ValueError:
            return False
        if not source.is_file() or _is_link(source.lstat()):
            return False
    return True


def _digest(path: Path, *, skip_bytecode: bool = False) -> str:
    """Hash the entire real directory/file, without following any symlinks."""
    _validate_parents(path)
    hasher = hashlib.sha256()

    def visit(entry: Path, relative: str) -> None:
        st = _lstat(entry)
        if st is None or _is_link(st):
            raise ValueError(f"接管仅支持完整的真实目录和文件：{entry}")
        name = relative.encode("utf-8")
        if stat.S_ISDIR(st.st_mode):
            hasher.update(b"D" + len(name).to_bytes(8, "big") + name)
            for child in sorted(entry.iterdir(), key=lambda item: item.name):
                if skip_bytecode and _bytecode_cache(child):
                    continue
                visit(child, f"{relative}/{child.name}")
        elif stat.S_ISREG(st.st_mode):
            hasher.update(b"F" + len(name).to_bytes(8, "big") + name)
            hasher.update(bytes([bool(st.st_mode & 0o111)]))
            hasher.update(st.st_size.to_bytes(8, "big"))
            size = 0
            with entry.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    hasher.update(chunk)
                    size += len(chunk)
            after = _lstat(entry)
            if (
                after is None
                or size != st.st_size
                or after.st_mtime_ns != st.st_mtime_ns
                or after.st_ino != st.st_ino
                or _is_link(after)
            ):
                raise ValueError(f"文件在校验时发生修改：{entry}")
        else:
            raise ValueError(f"接管不支持此文件类型：{entry}")

    visit(path, "")
    return hasher.hexdigest()


def _state_matches(actual: dict, expected: dict, path: Path) -> bool:
    if expected["kind"] == "alias":
        # A previous relative link resolves differently inside the backup.
        # Check its literal text instead of following it.
        return actual["kind"] == "link" and os.readlink(path) == expected["target"]
    if expected["kind"] == "link":
        return actual["kind"] == "link" and _same_path(actual["source"], expected["source"])
    if expected["kind"] == "real":
        return actual["kind"] in ("file", "directory") and _digest(path) == expected["digest"]
    return actual["kind"] == expected["kind"]


def _record_key(target_id: str, tool: str, asset_id: str, destination: str) -> str:
    return _hash([target_id, tool, asset_id, destination])


def _hash(value: Any) -> str:
    serialized = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def revision(rows: list[dict]) -> str:
    """Hash the complete displayed plan, independent of row order."""
    return _hash(sorted(rows, key=lambda row: row["key"]))


def _row(record: dict, action: str, reason: str, *, digest: str = "") -> dict:
    return {
        "key": _hash([record["key"], action == "remove", digest]),
        **{field: record[field] for field in RECORD_FIELDS if field != "key"},
        "action": action,
        "reason": reason,
    }


def _record(target: dict, tool: str, asset: dict, source: str, destination: str) -> dict:
    return {
        "key": _record_key(target["id"], tool, asset["id"], destination),
        "target_id": target["id"],
        "target_name": target["name"],
        "tool": tool,
        "asset_id": asset["id"],
        "name": asset["name"],
        "source": source,
        "destination": destination,
    }


def _link_state(record: dict) -> dict:
    return {"kind": "link", "source": record["source"]}


def _get_record(db: sqlite3.Connection, key: str) -> dict | None:
    row = db.execute("SELECT * FROM links WHERE key = ?", (key,)).fetchone()
    return dict(row) if row is not None else None


def _records_at(db: sqlite3.Connection, destination: str) -> list[dict]:
    return [
        dict(row)
        for row in db.execute("SELECT * FROM links")
        if _path_key(row["destination"]) == _path_key(destination)
    ]


def is_linked(db: sqlite3.Connection, asset_id: str) -> bool:
    _init(db)
    return (
        db.execute("SELECT 1 FROM links WHERE asset_id = ? LIMIT 1", (asset_id,)).fetchone() is not None
    )


def target_linked(db: sqlite3.Connection, target_id: str, rows: list[dict] | None = None) -> bool:
    _init(db)
    if rows is None:
        return (
            db.execute("SELECT 1 FROM links WHERE target_id = ? LIMIT 1", (target_id,)).fetchone()
            is not None
        )
    # The original record remains stable for history and rollback as long as
    # another assignment uses its physical destination. Such a link does not
    # prevent the old, unassigned target from being removed.
    return any(
        row["target_id"] == target_id and row["destination"] and _records_at(db, row["destination"])
        for row in rows
    )


@dataclass
class _Operation:
    row: dict
    before: dict | None
    after: dict | None
    before_state: dict
    after_state: dict
    restore_from: Path | None = None
    rollback_of: int | None = None


@dataclass
class _Assignment:
    record: dict
    action: str | None = None
    reason: str = ""
    preserve: bool = False


def _assignments(
    root: Path,
    targets: list[dict],
    assets: list[dict],
    homes: dict[str, Path],
    project_dirs: dict[str, str],
) -> list[_Assignment]:
    asset_by_id = {asset["id"]: asset for asset in assets}
    if len(asset_by_id) != len(assets):
        raise ValueError("资源 ID 重复")
    target_by_id = {target["id"]: target for target in targets}
    if len(target_by_id) != len(targets):
        raise ValueError("目标 ID 重复")
    global_assignments = target_by_id.get("global", {}).get("assignments", {})
    # Use actual path identity for inheritance. The planner separately rejects
    # case-only destination collisions for portable installation names.
    global_roots = {
        tool: _path_key(homes[tool]) if os.name == "nt" else os.path.abspath(homes[tool])
        for tool in TOOLS
        if homes.get(tool)
    }
    global_names: dict[tuple[str, str, str], set[str]] = {}
    for tool in TOOLS:
        if tool not in global_roots:
            continue
        for asset_id in global_assignments.get(tool, []):
            asset = asset_by_id.get(asset_id)
            if asset is not None and (tool == "codex" or asset["kind"] == "skill"):
                name_key = (global_roots[tool], asset["kind"], asset["name"].casefold())
                global_names.setdefault(name_key, set()).add(asset_id)
    results = []

    for target in targets:
        assignments = target.get("assignments", {})
        for tool in TOOLS:
            for asset_id in dict.fromkeys(assignments.get(tool, [])):
                asset = asset_by_id.get(asset_id)
                if asset is None:
                    stub = {"id": asset_id, "name": asset_id.rsplit("/", 1)[-1]}
                    results.append(
                        _Assignment(
                            _record(target, tool, stub, "", ""), "conflict", "已分配的资源不存在"
                        )
                    )
                    continue
                source = destination = ""
                error = None
                preserve = False
                try:
                    source = str(_source_path(root, asset["source"]))
                except (ValueError, OSError) as exc:
                    error = str(exc)

                if tool != "codex" and asset["kind"] == "subagent":
                    action, reason = "conflict", f"{LABELS[tool]} 不支持分发 Codex subagent TOML"
                elif target["id"] != "global" and target.get("path") is None:
                    action, reason = "unbound", "本机尚未绑定项目路径"
                elif target["id"] == "global" and not homes.get(tool):
                    action, reason = "unbound", f"未配置 {LABELS[tool]} 全局目录"
                    preserve = True
                elif (
                    target["id"] != "global" and asset["kind"] == "skill" and not project_dirs.get(tool)
                ):
                    action, reason = "unbound", f"未配置 {LABELS[tool]} 项目 Skill 目录"
                    preserve = True
                else:
                    try:
                        destination = str(_destination(target, tool, asset, homes, project_dirs))
                    except (ValueError, OSError) as exc:
                        error = str(exc)
                    own_global = (
                        global_names.get(
                            (global_roots[tool], asset["kind"], asset["name"].casefold()), set()
                        )
                        if tool in global_roots
                        else set()
                    )
                    conflicting_global = own_global - {asset_id}
                    if target["id"] != "global" and asset["kind"] == "skill":
                        # A directory visible to several CLIs cannot safely
                        # host a variant shadowing one of their global skills.
                        for peer in TOOLS:
                            if (
                                peer in global_roots
                                and project_dirs.get(peer)
                                and _same_path(project_dirs[peer], project_dirs[tool])
                            ):
                                conflicting_global |= global_names.get(
                                    (global_roots[peer], asset["kind"], asset["name"].casefold()),
                                    set(),
                                ) - {asset_id}
                    if error:
                        action, reason = "conflict", error
                    elif target["id"] != "global" and conflicting_global:
                        action, reason = "conflict", "项目分配与共享目录可见的全局分配使用同名的不同资源"
                    elif target["id"] != "global" and asset_id in own_global:
                        action, reason = "inherited", "已配置共享全局目录分发"
                    else:
                        action, reason = None, ""

                record = _record(target, tool, asset, source, destination)
                results.append(_Assignment(record, action, reason, preserve))
    return results


def _build_plan(
    db: sqlite3.Connection,
    root: Path,
    targets: list[dict],
    assets: list[dict],
    homes: dict[str, Path],
    project_dirs: dict[str, str] | None = None,
) -> tuple[list[dict], dict[str, _Operation]]:
    _init(db)
    root = _absolute(root)
    existing = {row["key"]: dict(row) for row in db.execute("SELECT * FROM links")}
    existing_destinations = {_path_key(row["destination"]): row for row in existing.values()}
    target_names = {target["id"]: target["name"] for target in targets}
    wanted: set[str] = set()
    protected_assignments: set[tuple[str, str, str]] = set()
    unplaced_assets: set[tuple[str, str]] = set()
    rows: list[dict] = []
    operations: dict[str, _Operation] = {}
    assignments = _assignments(
        root, targets, assets, homes, project_dirs if project_dirs is not None else PROJECT_DIRS
    )
    groups: dict[str, list[_Assignment]] = {}
    for assignment in assignments:
        record = assignment.record
        if record["destination"] and assignment.action != "unbound":
            groups.setdefault(_path_key(record["destination"]), []).append(assignment)

    shared: dict[str, list[str]] = {}
    duplicates: set[str] = set()
    requested: set[str] = set()
    for destination_key, group in groups.items():
        physical = [item for item in group if item.action != "inherited"]
        if not physical:
            continue
        for item in physical:
            wanted.add(item.record["key"])
        old = existing_destinations.get(destination_key)
        # Logical ownership can change while the underlying link remains
        # identical. Keep the original installation record and its history.
        if old is not None and any(
            item.record["asset_id"] == old["asset_id"]
            and _same_path(item.record["destination"], old["destination"])
            for item in physical
        ):
            wanted.add(old["key"])
        representative = next(
            (item for item in physical if old is not None and item.record["key"] == old["key"]),
            physical[0],
        )
        record = representative.record
        if (
            any(
                item.record["asset_id"] != record["asset_id"]
                or not _same_path(item.record["destination"], record["destination"])
                for item in group
            )
            or len(physical) > 1
            and any(item.action is not None for item in physical)
        ):
            for item in physical:
                if item.action is None:
                    item.action = "conflict"
                    item.reason = "多个分配使用同一安装名称或目标路径"
            continue
        if representative.action is not None:
            continue
        requested.add(record["key"])
        if old is not None and old["key"] in wanted and old["asset_id"] == record["asset_id"]:
            requested.add(old["key"])
        if len(physical) > 1:
            shared[record["key"]] = list(dict.fromkeys(item.record["tool"] for item in physical))
            duplicates.update(item.record["key"] for item in physical if item is not representative)

    for assignment in assignments:
        record = assignment.record
        key = record["key"]
        if key in duplicates:
            continue
        action, reason = assignment.action, assignment.reason

        if action is not None:
            if assignment.preserve or (
                action == "conflict" and (not record["destination"] or not record["source"])
            ):
                protected_assignments.add((record["target_id"], record["tool"], record["asset_id"]))
                if not record["destination"]:
                    unplaced_assets.add((record["target_id"], record["asset_id"]))
            rows.append(_row(record, action, reason))
            continue

        source = Path(record["source"])
        destination = Path(record["destination"])
        other = existing_destinations.get(_path_key(destination))
        old = (
            other
            if other is not None
            and other["asset_id"] == record["asset_id"]
            and _same_path(other["destination"], destination)
            else None
        )
        actual = None
        adoption_digest = ""
        try:
            if other is not None and old is None:
                raise ValueError("该路径由另一条受管链接占用，请先移除原链接")
            try:
                _validate_source(root, source, _asset_kind(record["asset_id"]))
            except (ValueError, OSError):
                protected_assignments.add((record["target_id"], record["tool"], record["asset_id"]))
                raise
            if source == destination or source in destination.parents or destination in source.parents:
                raise ValueError("目标路径与资源源路径重叠")
            if any(
                destination.is_relative_to(root / part)
                for part in ("library", "targets", ".local", ".git")
            ):
                raise ValueError("目标路径位于资源库、分配配置、本地状态或 Git 目录")
            actual = _inspect(destination)

            if actual["kind"] == "missing":
                action, reason = "create", "目标路径尚无链接"
            elif actual["kind"] == "link":
                if old is None:
                    # A project may already alias another project's installation.
                    # Only adopt one direct hop through a verified managed peer.
                    peer = existing_destinations.get(_path_key(actual["source"]))
                    if (
                        not peer
                        or peer["key"] not in requested
                        or record["target_id"] == "global"
                        or peer["target_id"] in ("global", record["target_id"])
                        or peer["tool"] != record["tool"]
                        or peer["asset_id"] != record["asset_id"]
                        or _asset_kind(record["asset_id"]) != "skill"
                        or not _same_path(peer["destination"], actual["source"])
                        or not _same_path(peer["source"], source)
                        or not _state_matches(
                            _inspect(Path(peer["destination"])),
                            _link_state(peer),
                            Path(peer["destination"]),
                        )
                    ):
                        raise ValueError("目标为未受管或被修改的软链接")
                    actual = {"kind": "alias", "target": os.readlink(destination)}
                    adoption_digest = _hash(actual)
                    action, reason = "adopt", "原链接指向另一项目的同一受管 Skill，可备份并改为直接链接"
                elif not _state_matches(actual, _link_state(old), destination):
                    raise ValueError("目标为未受管或被修改的软链接")
                elif _same_path(old["source"], source):
                    action, reason = "keep", "受管链接已指向资源"
                else:
                    action, reason = "relink", "资源源路径已变更"
            elif actual["kind"] in ("file", "directory"):
                destination_digest = _digest(destination)
                source_digest = _digest(source)
                has_cache = destination_digest != source_digest
                if has_cache and (
                    record["target_id"] == "global"
                    or _asset_kind(record["asset_id"]) != "skill"
                    or _digest(destination, skip_bytecode=True) != source_digest
                ):
                    raise ValueError("现有真实文件与资源内容不同")
                # A source and destination must never be the same file via hardlink.
                if os.path.samefile(source, destination):
                    raise ValueError("目标文件与资源源为同一文件")
                adoption_digest = _hash([source_digest, destination_digest])
                actual = {"kind": "real", "digest": destination_digest, "source_digest": source_digest}
                action, reason = "adopt", "真实文件与资源内容一致，可备份并接管"
                if has_cache:
                    reason = "仅多出 Python 字节码缓存，可完整备份原目录并接管"
            else:
                raise ValueError("现有目标类型不支持分发")

        except (ValueError, OSError) as exc:
            action, reason = "conflict", str(exc)

        row = _row(record, action, reason, digest=adoption_digest)
        if key in shared:
            row["tools"] = shared[key]
            row["reason"] += "（共享链接：" + "、".join(LABELS[tool] for tool in shared[key]) + "）"
        rows.append(row)
        if action in ACTIONS:
            operations[row["key"]] = _Operation(row, old, record, actual, _link_state(record))

    for key, old in existing.items():
        if (
            key in wanted
            or (old["target_id"], old["tool"], old["asset_id"]) in protected_assignments
            or (old["target_id"], old["asset_id"]) in unplaced_assets
        ):
            continue
        record = {**old, "target_name": target_names.get(old["target_id"], old["target_name"])}
        destination = Path(old["destination"])
        try:
            actual = _inspect(destination)
            if actual["kind"] == "missing":
                reason = "受管链接已不存在，清理安装记录"
            elif _state_matches(actual, _link_state(old), destination):
                reason = "该位置不再分配资源，移除受管链接"
            else:
                raise ValueError("受管链接已被替换或修改，保留该位置")
            row = _row(record, "remove", reason)
            operations[row["key"]] = _Operation(row, old, None, actual, {"kind": "missing"})
        except (ValueError, OSError) as exc:
            row = _row(record, "conflict", str(exc), digest="stale")
        rows.append(row)

    rows.sort(
        key=lambda row: (
            row["target_id"] != "global",
            row["target_id"],
            row["tool"],
            row["asset_id"],
            row["destination"],
            row["action"],
        )
    )
    return rows, operations


def plan(
    db: sqlite3.Connection,
    root: Path,
    targets: list[dict],
    assets: list[dict],
    homes: dict[str, Path],
    project_dirs: dict[str, str] | None = None,
) -> list[dict]:
    return _build_plan(db, root, targets, assets, homes, project_dirs)[0]


def _mkdir_parents(path: Path, created: list[Path]) -> None:
    _validate_parents(path)
    for parent in reversed(path.parents):
        if _lstat(parent) is None:
            parent.mkdir()
            created.append(parent)
    _validate_parents(path)


def _symlink(path: Path, source: str, asset_id: str) -> None:
    try:
        path.symlink_to(source, target_is_directory=_asset_kind(asset_id) == "skill")
    except OSError as exc:
        if os.name == "nt" and (
            getattr(exc, "winerror", None) == 1314 or isinstance(exc, PermissionError)
        ):
            raise ValueError("Windows 创建符号链接需要开启开发者模式或管理员权限") from exc
        raise


@dataclass
class _FileChange:
    root: Path
    operation: _Operation
    backup: Path | None = None
    persistent_backup: Path | None = None
    created_link: bool = False
    restored_original: bool = False
    created_dirs: list[Path] = field(default_factory=list)

    @property
    def destination(self) -> Path:
        return Path(self.operation.row["destination"])

    def execute(self) -> None:
        operation = self.operation
        destination = self.destination
        before, after = operation.before_state, operation.after_state
        actual = _inspect(destination)
        if not _state_matches(actual, before, destination):
            raise ValueError("目标路径已发生变化，请重新生成分发计划")

        if after["kind"] == "link":
            _validate_source(self.root, Path(after["source"]), _asset_kind(operation.row["asset_id"]))
            if before["kind"] == "real" and _digest(Path(after["source"])) != before["source_digest"]:
                raise ValueError("接管的资源源文件已发生变化，请重新生成分发计划")
            if before["kind"] == "alias":
                peer = Path(actual["source"])
                if not _state_matches(_inspect(peer), after, peer):
                    raise ValueError("原链接指向的受管项目资源已变化，请重新预览")
            _mkdir_parents(destination, self.created_dirs)

        if before["kind"] in ("link", "real", "alias"):
            if before["kind"] in ("real", "alias"):
                if operation.row["action"] == "adopt":
                    backup = self.root / ".local" / "backups" / uuid.uuid4().hex / destination.name
                    _mkdir_parents(backup, self.created_dirs)
                else:
                    raise ValueError("无法移动非受管真实文件")
            else:
                backup = destination.with_name(f".localskillhub-{uuid.uuid4().hex}")
            if _lstat(backup) is not None:
                raise ValueError(f"备份路径已存在：{backup}")
            if not _state_matches(_inspect(destination), before, destination):
                raise ValueError("目标路径在执行时发生变化")
            try:
                destination.rename(backup)
            except OSError as exc:
                if exc.errno == errno.EXDEV and before["kind"] in ("real", "alias"):
                    raise ValueError("原件与备份目录不在同一磁盘，无法安全接管") from exc
                raise
            self.backup = backup
            if before["kind"] in ("real", "alias"):
                self.persistent_backup = backup

        if after["kind"] == "link":
            _symlink(destination, after["source"], operation.row["asset_id"])
            self.created_link = True
        elif after["kind"] in ("real", "alias"):
            source = operation.restore_from
            if source is None:
                raise ValueError("缺少原件备份")
            if not _state_matches(_inspect(source), after, source):
                raise ValueError("原件备份已丢失或被修改")
            if _inspect(destination)["kind"] != "missing":
                raise ValueError("目标路径被占用")
            try:
                source.rename(destination)
            except OSError as exc:
                if exc.errno == errno.EXDEV:
                    raise ValueError("原件备份与目标不在同一磁盘，无法安全回滚") from exc
                raise
            self.restored_original = True

    def undo(self) -> None:
        destination = self.destination
        after = self.operation.after_state
        if self.created_link:
            if not _state_matches(_inspect(destination), after, destination):
                raise ValueError(f"补偿失败，目标链接已被修改：{destination}")
            destination.unlink()
            self.created_link = False
        if self.restored_original:
            if not _state_matches(_inspect(destination), after, destination):
                raise ValueError(f"补偿失败，恢复的文件已被修改：{destination}")
            if _inspect(self.operation.restore_from)["kind"] != "missing":
                raise ValueError("补偿失败，原件备份路径被占用")
            destination.rename(self.operation.restore_from)
            self.restored_original = False
        if self.backup is not None:
            if not _state_matches(_inspect(self.backup), self.operation.before_state, self.backup):
                raise ValueError(f"补偿失败，临时备份已被修改：{self.backup}")
            if _inspect(destination)["kind"] != "missing":
                raise ValueError(f"补偿失败，目标被占用，备份保留在 {self.backup}")
            self.backup.rename(destination)
            self.backup = None
        for path in reversed(self.created_dirs):
            try:
                path.rmdir()
            except OSError:
                # Other files can have been created concurrently.
                pass

    def finish(self) -> None:
        if self.backup is not None and self.persistent_backup is None:
            if not _state_matches(_inspect(self.backup), self.operation.before_state, self.backup):
                raise ValueError(f"临时备份已被修改，请检查：{self.backup}")
            self.backup.unlink()
            self.backup = None
        if self.restored_original and self.operation.restore_from is not None:
            try:
                self.operation.restore_from.parent.rmdir()
            except OSError:
                pass


def _event(
    db: sqlite3.Connection, operation: _Operation, status: str, message: str, backup: Path | None = None
) -> None:
    row = operation.row
    db.execute(
        """
        INSERT INTO events (
            created_at, action, target_id, tool, asset_id, destination, status,
            message, before_record, after_record, before_state, after_state,
            backup_path, rollback_of
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """,
        (
            datetime.now(UTC).isoformat(),
            row["action"],
            row["target_id"],
            row["tool"],
            row["asset_id"],
            row["destination"],
            status,
            message,
            json.dumps(operation.before),
            json.dumps(operation.after),
            json.dumps(operation.before_state),
            json.dumps(operation.after_state),
            str(backup) if backup else None,
            operation.rollback_of,
        ),
    )


def _update_record(db: sqlite3.Connection, operation: _Operation) -> None:
    if operation.before is not None:
        db.execute("DELETE FROM links WHERE key = ?", (operation.before["key"],))
    if operation.after is not None:
        db.execute(
            """
            INSERT INTO links (
                key, target_id, target_name, tool, asset_id, name, source, destination
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
            tuple(operation.after[field] for field in RECORD_FIELDS),
        )


def _verify_record(db: sqlite3.Connection, operation: _Operation) -> None:
    records = _records_at(db, operation.row["destination"])
    expected = [operation.before] if operation.before is not None else []
    if records != expected:
        raise ValueError("安装记录已变更，请重新生成分发计划")


def _run(db: sqlite3.Connection, root: Path, operations: list[_Operation]) -> dict:
    """Execute under the caller's IMMEDIATE transaction, compensating failed writes."""
    completed: list[_FileChange] = []
    errors: list[str] = []
    failed = 0
    try:
        for operation in operations:
            change = _FileChange(root, operation)
            db.execute("SAVEPOINT link_operation")
            try:
                _verify_record(db, operation)
                change.execute()
                _update_record(db, operation)
                _event(db, operation, "success", operation.row["reason"], change.persistent_backup)
                db.execute("RELEASE link_operation")
                completed.append(change)
            except (OSError, ValueError, sqlite3.Error) as exc:
                db.execute("ROLLBACK TO link_operation")
                db.execute("RELEASE link_operation")
                message = str(exc)
                try:
                    change.undo()
                except (OSError, ValueError) as undo_error:
                    message += f"；{undo_error}"
                detail = f"{operation.row['destination']}：{message}"
                failed += 1
                errors.append(detail)
                _event(db, operation, "error", message)

        db.commit()
    except Exception as exc:
        db.rollback()
        compensation_errors = []
        for change in reversed(completed):
            try:
                change.undo()
            except (OSError, ValueError) as undo_error:
                compensation_errors.append(str(undo_error))
        message = f"链接事务失败：{exc}"
        if compensation_errors:
            message += "；补偿失败：" + "；".join(compensation_errors)
        raise ValueError(message) from exc

    for change in completed:
        try:
            change.finish()
        except (OSError, ValueError) as exc:
            errors.append(str(exc))
    return {"applied": len(completed), "failed": failed, "errors": errors}


def _begin(db: sqlite3.Connection) -> None:
    if db.in_transaction:
        raise ValueError("请先提交其他数据库事务，再执行分发")
    _init(db)
    try:
        db.execute("BEGIN IMMEDIATE")
    except sqlite3.Error as exc:
        raise ValueError(f"无法锁定链接数据库：{exc}") from exc


def apply(
    db: sqlite3.Connection,
    root: Path,
    targets: list[dict],
    assets: list[dict],
    homes: dict[str, Path],
    revision: str,
    keys: list[str],
    project_dirs: dict[str, str] | None = None,
) -> dict:
    root = _absolute(root)
    _begin(db)
    try:
        rows, operations = _build_plan(db, root, targets, assets, homes, project_dirs)
        if _hash(sorted(rows, key=lambda row: row["key"])) != revision:
            raise ValueError("分发计划已变更，请重新生成计划")
        selected = list(dict.fromkeys(keys))
        if any(key not in operations for key in selected):
            raise ValueError("所选操作不存在或不可执行，请重新选择")
        return _run(db, root, [operations[key] for key in selected])
    except Exception:
        if db.in_transaction:
            db.rollback()
        raise


def _rollback_eligible(db: sqlite3.Connection, event: sqlite3.Row) -> bool:
    if event["status"] != "success" or event["action"] not in ACTIONS:
        return False
    before_state = json.loads(event["before_state"])
    after_state = json.loads(event["after_state"])
    if before_state == after_state:
        return False
    # The latest still-active original operation on a path owns its post-state.
    latest = db.execute(
        """
        SELECT e.id FROM events e
        WHERE e.destination = ? AND e.status = 'success' AND e.rollback_of IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM events r WHERE r.rollback_of = e.id AND r.status = 'success'
          )
        ORDER BY e.id DESC LIMIT 1
    """,
        (event["destination"],),
    ).fetchone()
    if latest is None or latest["id"] != event["id"]:
        return False
    after_record = json.loads(event["after_record"])
    if _records_at(db, event["destination"]) != ([after_record] if after_record else []):
        return False
    try:
        destination = Path(event["destination"])
        if not _state_matches(_inspect(destination), after_state, destination):
            return False
        if before_state["kind"] in ("real", "alias"):
            if not event["backup_path"]:
                return False
            backup = Path(event["backup_path"])
            if not _state_matches(_inspect(backup), before_state, backup):
                return False
        return True
    except (OSError, ValueError):
        return False


def _parse_record(raw: str | None) -> dict | None:
    if not raw:
        return None
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def _event_row(db: sqlite3.Connection, event: sqlite3.Row, can_rollback: bool | None = None) -> dict:
    before_rec = _parse_record(event["before_record"])
    after_rec = _parse_record(event["after_record"])
    row = {
        field: event[field]
        for field in (
            "id",
            "created_at",
            "action",
            "target_id",
            "tool",
            "asset_id",
            "destination",
            "status",
            "message",
        )
    }
    row["source"] = (after_rec or before_rec or {}).get("source", "")
    row["before_source"] = (
        (before_rec or {}).get("source", "")
        if before_rec and after_rec and before_rec.get("source") != after_rec.get("source")
        else ""
    )
    row["backup_path"] = event["backup_path"] or ""
    row["can_rollback"] = _rollback_eligible(db, event) if can_rollback is None else can_rollback
    return row


def history(db: sqlite3.Connection) -> list[dict]:
    _init(db)
    return [
        _event_row(db, event)
        for event in db.execute("SELECT * FROM events ORDER BY id DESC LIMIT 100").fetchall()
    ]


def history_page(
    db: sqlite3.Connection,
    *,
    page: int = 1,
    page_size: int = 20,
    target_id: str = "",
    tool: str = "",
    action: str = "",
    status: str = "",
    query: str = "",
) -> dict:
    _init(db)
    action_counts: dict[str, int] = {}
    target_counts: dict[str, int] = {}
    tool_counts: dict[str, int] = {}
    status_counts: dict[str, int] = {"success": 0, "error": 0}
    total_all = 0
    for row in db.execute(
        "SELECT action, target_id, tool, status, COUNT(*) AS cnt FROM events GROUP BY action, target_id, tool, status"
    ).fetchall():
        cnt = int(row["cnt"])
        total_all += cnt
        action_counts[row["action"]] = action_counts.get(row["action"], 0) + cnt
        target_counts[row["target_id"]] = target_counts.get(row["target_id"], 0) + cnt
        if row["tool"]:
            tool_counts[row["tool"]] = tool_counts.get(row["tool"], 0) + cnt
        status_counts[row["status"]] = status_counts.get(row["status"], 0) + cnt

    clauses: list[str] = []
    params: list[Any] = []
    if target_id:
        clauses.append("e.target_id = ?")
        params.append(target_id)
    if tool:
        clauses.append("e.tool = ?")
        params.append(tool)
    if action:
        clauses.append("e.action = ?")
        params.append(action)
    if status in ("success", "error"):
        clauses.append("e.status = ?")
        params.append(status)
    elif status == "rollbackable":
        placeholders = ",".join("?" for _ in ACTIONS)
        clauses.append(f"e.status = 'success' AND e.action IN ({placeholders})")
        params.extend(ACTIONS)
        clauses.append(
            """e.id IN (
                SELECT MAX(e2.id)
                FROM events e2
                WHERE e2.status = 'success'
                  AND e2.rollback_of IS NULL
                  AND NOT EXISTS (
                      SELECT 1 FROM events r WHERE r.rollback_of = e2.id AND r.status = 'success'
                  )
                GROUP BY e2.destination
            )"""
        )
    search = query.strip().lower()
    if search:
        escaped = search.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        pattern = f"%{escaped}%"
        clauses.append(
            "(LOWER(e.asset_id) LIKE ? ESCAPE '\\' OR LOWER(e.destination) LIKE ? ESCAPE '\\' "
            "OR LOWER(e.message) LIKE ? ESCAPE '\\' OR LOWER(e.target_id) LIKE ? ESCAPE '\\')"
        )
        params.extend([pattern, pattern, pattern, pattern])

    where_sql = (" WHERE " + " AND ".join(clauses)) if clauses else ""
    if status == "rollbackable":
        candidates = db.execute(
            f"SELECT e.* FROM events e{where_sql} ORDER BY e.id DESC", params
        ).fetchall()
        eligible = [event for event in candidates if _rollback_eligible(db, event)]
        total = len(eligible)
        max_page = max(1, (total + page_size - 1) // page_size)
        actual_page = min(max(1, page), max_page)
        start = (actual_page - 1) * page_size
        items = [_event_row(db, event, True) for event in eligible[start : start + page_size]]
    else:
        total = int(
            db.execute(f"SELECT COUNT(*) FROM events e{where_sql}", params).fetchone()[0]
        )
        max_page = max(1, (total + page_size - 1) // page_size)
        actual_page = min(max(1, page), max_page)
        offset = (actual_page - 1) * page_size
        events = db.execute(
            f"SELECT e.* FROM events e{where_sql} ORDER BY e.id DESC LIMIT ? OFFSET ?",
            [*params, page_size, offset],
        ).fetchall()
        items = [_event_row(db, event) for event in events]

    return {
        "items": items,
        "total": total,
        "page": actual_page,
        "page_size": page_size,
        "facets": {
            "total": total_all,
            "actions": action_counts,
            "targets": target_counts,
            "tools": tool_counts,
            "statuses": status_counts,
        },
    }


def rollback(
    db: sqlite3.Connection,
    root: Path,
    targets: list[dict],
    assets: list[dict],
    homes: dict[str, Path],
    event_id: int,
) -> dict:
    root = _absolute(root)
    _begin(db)
    try:
        event = db.execute("SELECT * FROM events WHERE id = ?", (event_id,)).fetchone()
        if event is None or not _rollback_eligible(db, event):
            raise ValueError("该操作不可回滚，链接、安装记录或备份已变更")
        before_record = json.loads(event["before_record"])
        after_record = json.loads(event["after_record"])
        before_state = json.loads(event["before_state"])
        after_state = json.loads(event["after_state"])
        record = before_record or after_record
        if before_state["kind"] == "link":
            # On Windows readlink can return a device-qualified path. Compare
            # identities first, then validate and recreate the original managed
            # path in the same namespace as the workspace root. Older events
            # may already have persisted the device-qualified spelling.
            if not before_record or not _same_path(before_state["source"], before_record["source"]):
                raise ValueError("历史链接与原安装记录不一致，无法回滚")
            before_state = _link_state(before_record)
        row = _row(record, "rollback", f"撤销链接操作 #{event_id}")
        restore_from = Path(event["backup_path"]) if before_state["kind"] in ("real", "alias") else None
        if restore_from is not None and not _inside(restore_from, root / ".local" / "backups"):
            raise ValueError("备份路径越界")
        operation = _Operation(
            row,
            after_record,
            before_record,
            after_state,
            before_state,
            restore_from=restore_from,
            rollback_of=event_id,
        )
        # Rollback operates on the original link destination, even if the user
        # has since changed its assignment or the project's bound path.
        return _run(db, root, [operation])
    except Exception:
        if db.in_transaction:
            db.rollback()
        raise
