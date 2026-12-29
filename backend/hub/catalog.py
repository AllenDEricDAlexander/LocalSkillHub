"""Portable, file-backed resource library and generated SQLite catalog."""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import stat
import sys
import tempfile
import tomllib
import unicodedata
import uuid
from collections import Counter
from contextlib import closing
from datetime import UTC, datetime
from functools import wraps
from pathlib import Path

import yaml

KINDS = {"skill", "subagent"}
SCHEMA_VERSION = 1
_RESERVED_NAMES = {
    "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
    *(f"{prefix}{i}" for prefix in ("COM", "LPT") for i in "¹²³"),
}
_IGNORED_NAMES = {
    ".cache", ".venv", "venv", "node_modules",
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
    ".ds_store", "thumbs.db",
}
_BLOCKED_NAMES = {
    ".git", ".svn", ".hg", ".env", ".credentials", "credentials.json",
    ".npmrc", ".pypirc", ".netrc", ".ssh", "id_rsa", "id_ed25519", "id_dsa", "id_ecdsa",
    ".aws", ".kube", ".gnupg", ".gitconfig", "auth.json", "token.json",
    "credentials.toml", "secrets.json", "secrets.toml",
}


def _user_errors(func):
    @wraps(func)
    def wrapped(*args, **kwargs):
        try:
            return func(*args, **kwargs)
        except (OSError, UnicodeError, yaml.YAMLError) as exc:
            raise ValueError(str(exc)) from exc
    return wrapped


def _kind(kind: str) -> str:
    if kind not in KINDS:
        raise ValueError(f"Unsupported resource type: {kind}")
    return kind


def _portable_name(value: str) -> str:
    if (
        not isinstance(value, str)
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", value)
        or value.endswith(".")
        or value.split(".")[0].upper() in _RESERVED_NAMES
    ):
        raise ValueError(f"Unsafe resource name or ID: {value!r}")
    return value


def _slug(value: str) -> str:
    value = _portable_name(value)
    if len(value) > 64:
        raise ValueError("Resource slug must contain at most 64 characters")
    return value


def _asset_key(asset_id: str) -> tuple[str, str]:
    if not isinstance(asset_id, str) or asset_id.count("/") != 1:
        raise ValueError("Invalid resource ID (expected kind/slug)")
    kind, slug = asset_id.split("/")
    return _kind(kind), _slug(slug)


def _check_meta(category: str, tags: list[str]) -> tuple[str, list[str]]:
    if not isinstance(category, str) or not category.strip():
        raise ValueError("Category must be a non-empty string")
    if not isinstance(tags, list) or any(
        not isinstance(tag, str) or not tag.strip() for tag in tags
    ):
        raise ValueError("Tags must be a list of non-empty strings")
    return category.strip(), list(dict.fromkeys(tag.strip() for tag in tags))


def _meta_bytes(category: str, tags: list[str]) -> bytes:
    category, tags = _check_meta(category, tags)
    text = (
        f"category = {json.dumps(category, ensure_ascii=False)}\n"
        f"tags = {json.dumps(tags, ensure_ascii=False)}\n"
    )
    tomllib.loads(text)
    return text.encode("utf-8")


def _check_stat(path: Path) -> os.stat_result:
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or (
        getattr(info, "st_file_attributes", 0)
        & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    ):
        raise ValueError(f"Symbolic link or reparse point is not allowed: {path}")
    if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
        raise ValueError(f"Unsupported filesystem entry: {path}")
    return info


def _assert_real_path(path: Path, *, missing_ok: bool = False) -> None:
    """Check every ancestor, including Windows directory junctions."""
    if ".." in path.parts or not path.is_absolute():
        raise ValueError(f"Expected an absolute path without traversal: {path}")
    for part in [*reversed(path.parents), path]:
        try:
            _check_stat(part)
        except FileNotFoundError:
            if not missing_ok:
                raise


def _root(root: Path) -> Path:
    # The repository root is the trusted anchor. Check all managed children
    # before access instead of resolving an untrusted child through symlinks.
    path = Path(root).resolve(strict=True)
    if not path.is_dir():
        raise ValueError("Repository root must be a directory")
    return path


def _repo_path(root: Path, *parts: str) -> Path:
    path = root.joinpath(*parts)
    if not path.is_relative_to(root) or ".." in path.parts:
        raise ValueError("Resource path escapes repository")
    _assert_real_path(path, missing_ok=True)
    return path


def _require_directory(path: Path) -> None:
    if not stat.S_ISDIR(_check_stat(path).st_mode):
        raise ValueError(f"Expected a directory: {path}")


def _require_file(path: Path) -> None:
    if not stat.S_ISREG(_check_stat(path).st_mode):
        raise ValueError(f"Expected a regular file: {path}")


def _blocked(path: Path) -> bool:
    name = path.name.casefold()
    if name in _BLOCKED_NAMES:
        return True
    if name.startswith(".env.") and name not in {".env.example", ".env.sample", ".env.template"}:
        return True
    return name.endswith((".pem", ".p12", ".pfx", ".key", ".kdbx"))


def _ignored(path: Path) -> bool:
    name = path.name.casefold()
    return name in _IGNORED_NAMES or name.endswith((".pyc", ".pyo"))


def _raise_walk_error(error: OSError) -> None:
    raise error


def _walk_payload(folder: Path) -> tuple[list[Path], list[Path]]:
    """Return only regular files and directories in a portable resource tree."""
    _require_directory(folder)
    files, directories = [], []
    for current, dirs, names in os.walk(folder, followlinks=False, onerror=_raise_walk_error):
        base = Path(current)
        _require_directory(base)
        dirs[:] = [name for name in dirs if not _ignored(base / name)]
        names = [name for name in names if not _ignored(base / name)]
        all_names = dirs + names
        if len({unicodedata.normalize("NFC", name).casefold() for name in all_names}) != len(all_names):
            raise ValueError(f"Case-insensitive path collision: {base}")
        for name in sorted(all_names):
            child = base / name
            if (
                name.endswith((".", " "))
                or name.split(".")[0].upper() in _RESERVED_NAMES
                or any(ord(char) < 32 or char in '<>:"/\\|?*' for char in name)
            ):
                raise ValueError(f"Non-portable filename: {child}")
            if _blocked(child):
                raise ValueError(f"Credential, cache or nested repository entry is excluded: {child}")
            info = _check_stat(child)
            if stat.S_ISDIR(info.st_mode):
                directories.append(child)
            else:
                files.append(child)
    return sorted(files), sorted(directories)


def _parse_content(kind: str, content: str) -> tuple[str, str]:
    if not isinstance(content, str):
        raise ValueError("资源内容必须为字符串")  # noqa: TRY004 - user input error
    if kind == "skill":
        lines = content.lstrip("\ufeff").splitlines()
        if not lines or lines[0].strip() != "---":
            raise ValueError("SKILL.md requires YAML front matter")
        try:
            end = next(i for i, line in enumerate(lines[1:], 1) if line.strip() == "---")
        except StopIteration as exc:
            raise ValueError("SKILL.md front matter is missing its closing delimiter") from exc
        value = yaml.safe_load("\n".join(lines[1:end]))
    else:
        value = tomllib.loads(content)
    if not isinstance(value, dict):
        raise ValueError("资源元数据需要键值对")  # noqa: TRY004 - invalid file
    name = _portable_name(value.get("name"))
    payload_name = name if kind == "skill" else f"{name}.toml"
    if payload_name.casefold() == "meta.toml":
        raise ValueError("Resource name is reserved for library metadata")
    if _ignored(Path(payload_name)) or _blocked(Path(payload_name)):
        raise ValueError("Resource name is reserved for excluded filesystem entries")
    for field in (
        ("description", "developer_instructions") if kind == "subagent" else ("description",)
    ):
        if not isinstance(value.get(field), str) or not value[field].strip():
            raise ValueError(f"Resource requires non-empty {field!r}")
    return name, value["description"].strip()


def _entry(
    root: Path, kind: str, slug: str, *, check_slug: bool = True,
) -> tuple[dict, str, list[str], Path]:
    asset_dir = _repo_path(root, "library", kind, slug)
    _require_directory(asset_dir)
    if check_slug:
        siblings = [path.name for path in asset_dir.parent.iterdir()]
        if slug not in siblings:
            raise ValueError("Resource ID does not match the library directory")
        if sum(sibling.casefold() == slug.casefold() for sibling in siblings) > 1:
            raise ValueError("Case-insensitive resource ID collision")
    meta_file = asset_dir / "meta.toml"
    _require_file(meta_file)
    value = tomllib.loads(meta_file.read_text(encoding="utf-8"))
    category, tags = _check_meta(value.get("category"), value.get("tags", []))
    children = [path for path in asset_dir.iterdir() if path != meta_file and not _ignored(path)]
    if len(children) != 1:
        raise ValueError("Resource directory must contain meta.toml and exactly one payload")
    payload = children[0]
    if kind == "skill":
        files, _ = _walk_payload(payload)
        entry = payload / "SKILL.md"
        _require_file(entry)
        tree = sorted(path.relative_to(payload).as_posix() for path in files)
    else:
        _require_file(payload)
        entry = payload
        files = [payload]
        tree = [payload.name]
    content = entry.read_bytes().decode("utf-8")
    name, description = _parse_content(kind, content)
    expected = name if kind == "skill" else f"{name}.toml"
    if payload.name != expected:
        raise ValueError(f"Payload must be named {expected!r} to match its declared name")
    modified = max(path.stat().st_mtime for path in [meta_file, *files])
    row = {
        "id": f"{kind}/{slug}",
        "kind": kind,
        "slug": slug,
        "name": name,
        "description": description,
        "category": category,
        "tags": tags,
        "source": payload.relative_to(root).as_posix(),
        "updated_at": datetime.fromtimestamp(modified, UTC).isoformat(),
        "files": len(files),
    }
    return row, content, tree, entry


@_user_errors
def inventory(root: Path) -> tuple[list[dict], list[str]]:
    root = _root(root)
    assets: list[dict] = []
    issues: list[str] = []
    for kind in sorted(KINDS):
        try:
            base = _repo_path(root, "library", kind)
            if not base.exists():
                continue
            _require_directory(base)
            paths = sorted(path for path in base.iterdir() if not path.name.startswith("."))
        except (ValueError, OSError) as exc:
            issues.append(f"{kind}: {exc}")
            continue
        names = Counter(path.name.casefold() for path in paths)
        for path in paths:
            try:
                slug = _slug(path.name)
                if names[slug.casefold()] > 1:
                    raise ValueError("Case-insensitive resource ID collision")
                row, _, _, _ = _entry(root, kind, slug, check_slug=False)
                assets.append(row)
            except (ValueError, OSError, yaml.YAMLError, UnicodeError) as exc:
                issues.append(f"{kind}/{path.name}: {exc}")
    return assets, issues


@_user_errors
def detail(root: Path, asset_id: str) -> dict:
    kind, slug = _asset_key(asset_id)
    row, content, tree, _ = _entry(_root(root), kind, slug)
    return {**row, "content": content, "tree": tree}


def _new_asset_dir(root: Path, kind: str, slug: str) -> tuple[Path, Path]:
    base = _repo_path(root, "library", kind)
    base.mkdir(parents=True, exist_ok=True)
    destination = base / slug
    if any(path.name.casefold() == slug.casefold() for path in base.iterdir()):
        raise ValueError(f"Resource already exists: {kind}/{slug}")
    staging = Path(tempfile.mkdtemp(prefix=".staging-", dir=base))
    return destination, staging


def _atomic_write(path: Path, content: bytes) -> None:
    fd, temporary = tempfile.mkstemp(prefix=".write-", dir=path.parent)
    temp = Path(temporary)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        if path.exists():
            shutil.copymode(path, temp)
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


@_user_errors
def save(
    root: Path, kind: str, slug: str, content: str, category: str,
    tags: list[str], create: bool,
) -> dict:
    root = _root(root)
    kind, slug = _kind(kind), _slug(slug)
    name, _ = _parse_content(kind, content)
    meta = _meta_bytes(category, tags)
    payload_data = content.encode("utf-8")
    if create:
        destination, staging = _new_asset_dir(root, kind, slug)
        try:
            if kind == "skill":
                (staging / name).mkdir()
                entry = staging / name / "SKILL.md"
            else:
                entry = staging / f"{name}.toml"
            entry.write_bytes(payload_data)
            (staging / "meta.toml").write_bytes(meta)
            if destination.exists() or destination.is_symlink():
                raise ValueError(f"Resource already exists: {kind}/{slug}")
            staging.rename(destination)
        finally:
            if staging.exists():
                shutil.rmtree(staging)
    else:
        old, _, _, entry = _entry(root, kind, slug)
        if name != old["name"]:
            raise ValueError("Changing the resource name would invalidate existing links")
        meta_path = _repo_path(root, "library", kind, slug, "meta.toml")
        previous = entry.read_bytes()
        _atomic_write(entry, payload_data)
        try:
            _atomic_write(meta_path, meta)
        except OSError:
            _atomic_write(entry, previous)
            raise
    return _entry(root, kind, slug)[0]


@_user_errors
def remove(root: Path, asset_id: str) -> None:
    root = _root(root)
    kind, slug = _asset_key(asset_id)
    _entry(root, kind, slug)
    source = _repo_path(root, "library", kind, slug)
    trash = _repo_path(root, ".local", "trash")
    trash.mkdir(parents=True, exist_ok=True)
    source.rename(trash / f"{kind}-{slug}-{uuid.uuid4().hex}")


def _absolute_path(path: Path) -> Path:
    path = Path(path).expanduser().absolute()
    # macOS exposes these fixed system directories under /private and through
    # POSIX aliases. Normalizing them avoids mistaking /var/folders (tempfile's
    # normal location) for a user-created symlink. Check every remaining part.
    if sys.platform == "darwin" and len(path.parts) > 1:
        alias = path.parts[1]
        if alias in {"var", "tmp", "etc"}:
            expected = Path("/private") / alias
            if (Path("/") / alias).resolve() == expected:
                return Path("/private") / path.relative_to("/")
    return path


def _external_path(path: Path) -> Path:
    path = _absolute_path(path)
    _assert_real_path(path)
    return path


def _scan_one(path: Path, kind: str) -> dict:
    row = {
        "path": str(path), "name": path.name if kind == "skill" else path.stem,
        "kind": kind, "description": "", "error": "",
    }
    try:
        _assert_real_path(path)
        if _blocked(path) or _ignored(path):
            raise ValueError(f"Excluded source: {path}")
        if kind == "skill":
            _walk_payload(path)
            entry = path / "SKILL.md"
        else:
            if path.suffix.lower() != ".toml":
                raise ValueError("Subagent source must be a TOML file")
            entry = path
        _require_file(entry)
        row["name"], row["description"] = _parse_content(kind, entry.read_bytes().decode("utf-8"))
    except (ValueError, OSError, yaml.YAMLError, UnicodeError) as exc:
        row["error"] = str(exc)
    return row


@_user_errors
def scan(folder: Path, kind: str) -> list[dict]:
    kind = _kind(kind)
    folder = _absolute_path(folder)
    try:
        _assert_real_path(folder)
    except ValueError:
        # Return a visible validation error for a selected link or junction.
        return [_scan_one(folder, kind)]
    if kind == "subagent" and folder.is_file():
        return [_scan_one(folder, kind)]
    _require_directory(folder)
    if kind == "skill" and os.path.lexists(folder / "SKILL.md"):
        return [_scan_one(folder, kind)]
    candidates: list[dict] = []
    for path in sorted(folder.iterdir()):
        if path.name.startswith(".") or _ignored(path):
            continue
        if kind == "subagent":
            if path.suffix.lower() == ".toml":
                candidates.append(_scan_one(path, kind))
        else:
            # Links are candidates with an explicit error. Do not follow them
            # just to discover whether they point at a skill.
            try:
                info = _check_stat(path)
                if stat.S_ISDIR(info.st_mode) and os.path.lexists(path / "SKILL.md"):
                    candidates.append(_scan_one(path, kind))
            except (ValueError, OSError):
                candidates.append(_scan_one(path, kind))
    return candidates


@_user_errors
def import_asset(
    root: Path, path: Path, kind: str, slug: str, category: str, tags: list[str],
) -> dict:
    root = _root(root)
    kind, slug = _kind(kind), _slug(slug)
    path = _external_path(path)
    meta = _meta_bytes(category, tags)
    row = _scan_one(path, kind)
    if row["error"]:
        raise ValueError(row["error"])
    destination, staging = _new_asset_dir(root, kind, slug)
    try:
        name = row["name"]
        if kind == "skill":
            if staging.is_relative_to(path):
                raise ValueError("Cannot import a directory that contains the destination library")
            files, directories = _walk_payload(path)
            payload = staging / name
            payload.mkdir()
            for directory in directories:
                (payload / directory.relative_to(path)).mkdir(parents=True, exist_ok=True)
            for file in files:
                target = payload / file.relative_to(path)
                target.parent.mkdir(parents=True, exist_ok=True)
                _assert_real_path(file)
                shutil.copy2(file, target, follow_symlinks=False)
            _walk_payload(payload)
            entry = payload / "SKILL.md"
        else:
            entry = staging / f"{name}.toml"
            _assert_real_path(path)
            shutil.copy2(path, entry, follow_symlinks=False)
            _require_file(entry)
        copied_name, _ = _parse_content(kind, entry.read_bytes().decode("utf-8"))
        if copied_name != name:
            raise ValueError("Resource changed during import")
        (staging / "meta.toml").write_bytes(meta)
        if destination.exists() or destination.is_symlink():
            raise ValueError(f"Resource already exists: {kind}/{slug}")
        staging.rename(destination)
    finally:
        if staging.exists():
            shutil.rmtree(staging)
    return _entry(root, kind, slug)[0]


@_user_errors
def export_snapshot(root: Path, targets: list[dict], destination: Path, commit: str) -> None:
    assets, issues = inventory(root)
    if issues:
        raise ValueError("Catalog contains invalid resources: " + "; ".join(issues))
    destination = _absolute_path(destination)
    _assert_real_path(destination, missing_ok=True)
    if destination.exists():
        _require_file(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".catalog-", suffix=".sqlite", dir=destination.parent)
    os.close(fd)
    temp = Path(temporary)
    try:
        with closing(sqlite3.connect(temp)) as db, db:
            db.execute("PRAGMA foreign_keys = ON")
            db.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
            db.executescript("""
                CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE categories (name TEXT PRIMARY KEY);
                CREATE TABLE assets (
                    id TEXT PRIMARY KEY, kind TEXT NOT NULL, slug TEXT NOT NULL,
                    name TEXT NOT NULL, description TEXT NOT NULL,
                    category TEXT NOT NULL REFERENCES categories(name),
                    tags TEXT NOT NULL, source TEXT NOT NULL, updated_at TEXT NOT NULL,
                    files INTEGER NOT NULL
                );
                CREATE TABLE targets (id TEXT PRIMARY KEY, name TEXT NOT NULL);
                CREATE TABLE assignments (
                    target_id TEXT NOT NULL REFERENCES targets(id),
                    tool TEXT NOT NULL CHECK(tool IN ('codex', 'claude')),
                    asset_id TEXT NOT NULL REFERENCES assets(id),
                    PRIMARY KEY(target_id, tool, asset_id)
                );
            """)
            db.executemany("INSERT INTO metadata VALUES (?, ?)", [
                ("schema_version", str(SCHEMA_VERSION)), ("commit", commit),
            ])
            db.executemany("INSERT INTO categories VALUES (?)", [
                (category,) for category in sorted({asset["category"] for asset in assets})
            ])
            db.executemany(
                "INSERT INTO assets VALUES (:id, :kind, :slug, :name, :description, "
                ":category, :tags, :source, :updated_at, :files)",
                [{**asset, "tags": json.dumps(asset["tags"], ensure_ascii=False)} for asset in assets],
            )
            for target in targets:
                db.execute("INSERT INTO targets VALUES (?, ?)", (target["id"], target["name"]))
                for tool, assigned in target["assignments"].items():
                    db.executemany("INSERT INTO assignments VALUES (?, ?, ?)", [
                        (target["id"], tool, asset_id) for asset_id in assigned
                    ])
        # Close the database before publication. Every snapshot is generated
        # anew from the shared files, with no local installation state.
        os.replace(temp, destination)
    except (sqlite3.Error, KeyError, TypeError) as exc:
        raise ValueError(f"Cannot generate catalog snapshot: {exc}") from exc
    finally:
        temp.unlink(missing_ok=True)
