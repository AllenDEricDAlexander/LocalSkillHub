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

import tomli_w
import yaml

from .tool_profiles import TOOLS

KINDS = {"skill", "subagent"}
SCHEMA_VERSION = 4
_ORIGINS = {"github": "GitHub", "skillhub": "SkillHub"}
_RESERVED_NAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    "CONIN$",
    "CONOUT$",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
    *(f"{prefix}{i}" for prefix in ("COM", "LPT") for i in "¹²³"),
}
_IGNORED_NAMES = {
    ".cache",
    ".venv",
    "venv",
    "node_modules",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".ds_store",
    "thumbs.db",
}
_BLOCKED_NAMES = {
    ".git",
    ".svn",
    ".hg",
    ".env",
    ".credentials",
    "credentials.json",
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".ssh",
    "id_rsa",
    "id_ed25519",
    "id_dsa",
    "id_ecdsa",
    ".aws",
    ".kube",
    ".gnupg",
    ".gitconfig",
    "auth.json",
    "token.json",
    "credentials.toml",
    "secrets.json",
    "secrets.toml",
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
        raise ValueError(f"不支持的资源类型：{kind}")
    return kind


def _portable_name(value: str) -> str:
    if (
        not isinstance(value, str)
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", value)
        or value.endswith(".")
        or value.split(".")[0].upper() in _RESERVED_NAMES
    ):
        raise ValueError(f"资源名或 ID 无效，请使用跨平台安全名称：{value!r}")
    return value


def _slug(value: str) -> str:
    value = _portable_name(value)
    if len(value) > 64:
        raise ValueError("资源 ID 最多 64 个字符")
    return value


def _asset_key(asset_id: str) -> tuple[str, str]:
    if not isinstance(asset_id, str) or asset_id.count("/") != 1:
        raise ValueError("资源 ID 应为 类型/标识")
    kind, slug = asset_id.split("/")
    return _kind(kind), _slug(slug)


def _check_tags(tags: list[str]) -> list[str]:
    if not isinstance(tags, list) or any(not isinstance(tag, str) or not tag.strip() for tag in tags):
        raise ValueError("请检查标签中是否存在空值")
    return list(dict.fromkeys(tag.strip() for tag in tags))


def _clean_tag(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("标签名称必须为字符串")  # noqa: TRY004 - user input error
    if any(ord(ch) < 32 for ch in value):
        raise ValueError("标签名称不能含有控制字符")
    cleaned = value.strip()
    if not (1 <= len(cleaned) <= 64):
        raise ValueError("标签名称长度需为 1–64 个字符")
    return cleaned


def _check_meta(category: str, tags: list[str]) -> tuple[str, list[str]]:
    if not isinstance(category, str) or not category.strip():
        raise ValueError("分类不能为空")
    return category.strip(), _check_tags(tags)


def _optional_text(value: str, field: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{field}必须为字符串")  # noqa: TRY004 - invalid file metadata
    return value.strip()


def _upstream_parts(upstream: dict) -> tuple[str, ...]:
    if not isinstance(upstream, dict):
        raise ValueError("upstream 必须为键值表")  # noqa: TRY004 - invalid file metadata
    provider = upstream.get("provider")
    if not isinstance(provider, str) or provider not in ("github", "skillhub"):
        raise ValueError("不支持的上游来源类型")
    repo = upstream.get("repo")
    if not isinstance(repo, str) or not repo:
        raise ValueError("上游仓库不能为空")
    repo_parts = repo.split("/")
    if provider == "github":
        if len(repo_parts) != 2:
            raise ValueError("GitHub 仓库应为 owner/repo")
        for part in repo_parts:
            _portable_name(part)
    elif len(repo_parts) == 1:
        _portable_name(repo_parts[0])
    elif len(repo_parts) == 2 and repo_parts[0].startswith("@"):
        _portable_name(repo_parts[0][1:])
        _portable_name(repo_parts[1])
    else:
        raise ValueError("SkillHub 仓库应为 slug 或 @org/slug")
    channel = _slug(upstream.get("channel", "default"))
    path = upstream.get("path", "")
    if not isinstance(path, str):
        raise ValueError("上游相对路径必须为字符串")  # noqa: TRY004 - invalid file metadata
    parts = path.split("/") if path else []
    if any(
        part in ("", ".", "..")
        or part.endswith((".", " "))
        or part.split(".")[0].upper() in _RESERVED_NAMES
        or any(ord(char) < 32 or char in '<>:"\\|?*' for char in part)
        for part in parts
    ):
        raise ValueError("上游相对路径包含不安全的目录名")
    all_parts = [*repo_parts, channel, *parts]
    if any(_blocked(Path(part)) or _ignored(Path(part)) for part in all_parts):
        raise ValueError("上游相对路径包含保留目录")
    return ("library", provider, *all_parts)


def _read_upstream(value: dict, kind: str) -> dict | None:
    if "upstream" not in value:
        return None
    upstream = value["upstream"]
    _upstream_parts(upstream)
    _check_upstream_kind(kind, upstream)
    result = {
        "provider": upstream["provider"],
        "repo": upstream["repo"],
        "channel": upstream.get("channel", "default"),
        "path": upstream.get("path", ""),
    }
    for key in ("revision", "ref", "digest"):
        result[key] = _optional_text(upstream.get(key, ""), key)
    modified = upstream.get("modified", False)
    if not isinstance(modified, bool):
        raise ValueError("upstream.modified 必须为布尔值")  # noqa: TRY004 - invalid file metadata
    result["modified"] = modified
    return result


def stored_source(value: dict) -> dict | None:
    """A fork or local takeover keeps installed links at their existing path."""
    return value.get("managed_source") or value.get("upstream")


def _asset_metadata(value: dict, kind: str) -> dict:
    category, tags = _check_meta(value.get("category"), value.get("tags", []))
    upstream = _read_upstream(value, kind)
    physical = (
        _read_upstream({"upstream": value["managed_source"]}, kind)
        if "managed_source" in value
        else None
    )
    group = _optional_text(value.get("group", ""), "本地分组")
    legacy_origin = _optional_text(value.get("origin", ""), "来源")
    origin_tags = _check_tags(value.get("origin_tags", []))
    summary = _optional_text(value.get("summary", ""), "用途")
    # Older metadata used the same field for an upstream repository and the
    # location from which a resource was collected.
    source_names = {"github", "skillhub", "本地"}
    if upstream is not None:
        source_names.add(upstream["repo"].casefold())
    fallback_scope = "" if legacy_origin.casefold() in source_names else legacy_origin
    imported_scope = _optional_text(value.get("imported_scope", fallback_scope), "历史作用域")
    # Older imported Codex subagents used category and tags for provenance.
    # Present their normalized metadata without rewriting any files on read.
    if (
        kind == "subagent"
        and "imported_scope" not in value
        and "origin" not in value
        and "origin_tags" not in value
        and category == "Codex 全局"
        and tags == ["全局", ".codex/agents"]
    ):
        imported_scope, origin_tags = category, tags
        category, tags = "未分类", []
    return {
        "category": category,
        "tags": tags,
        "origin": _ORIGINS[upstream["provider"]] if upstream is not None else "本地",
        "origin_tags": origin_tags,
        "imported_scope": imported_scope,
        "summary": summary,
        "upstream": upstream,
        **({"group": group} if group else {}),
        **({"managed_source": physical} if physical else {}),
    }


def _canonical_metadata(value: dict, kind: str) -> dict:
    """Convert legacy provenance on write while retaining unrelated metadata."""
    existing = _asset_metadata(value, kind)
    updated = dict(value)
    updated.pop("origin", None)
    updated.update(
        category=existing["category"],
        tags=existing["tags"],
        imported_scope=existing["imported_scope"],
    )
    return updated


def _meta_bytes(category: str, tags: list[str], summary: str | None = None, group: str = "") -> bytes:
    category, tags = _check_meta(category, tags)
    value = {"category": category, "tags": tags, "imported_scope": ""}
    trimmed_group = _optional_text(group, "本地分组")
    if len(trimmed_group) > 64 or any(unicodedata.category(char) == "Cc" for char in group):
        raise ValueError("本地分组最多 64 个字符且不能含有控制字符")
    if trimmed_group:
        value["group"] = trimmed_group
    if summary is not None:
        value["summary"] = _optional_text(summary, "用途")
    return tomli_w.dumps(value).encode("utf-8")


def _updated_meta(
    path: Path,
    kind: str,
    category: str,
    tags: list[str],
    summary: str | None,
) -> bytes | None:
    value = tomllib.loads(path.read_text(encoding="utf-8"))
    category, tags = _check_meta(category, tags)
    updated = {**_canonical_metadata(value, kind), "category": category, "tags": tags}
    if summary is not None:
        updated["summary"] = _optional_text(summary, "用途")
    if updated == value:
        return None
    return tomli_w.dumps(updated).encode("utf-8")


def _check_stat(path: Path) -> os.stat_result:
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or (
        getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    ):
        raise ValueError(f"不支持符号链接或重解析点，请选择真实路径：{path}")
    if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
        raise ValueError(f"不支持的文件类型：{path}")
    return info


def _assert_real_path(path: Path, *, missing_ok: bool = False) -> None:
    """Check every ancestor, including Windows directory junctions."""
    if ".." in path.parts or not path.is_absolute():
        raise ValueError(f"请填写不含上级引用的绝对路径：{path}")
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
        raise ValueError("仓库根路径必须是目录")
    return path


def _repo_path(root: Path, *parts: str) -> Path:
    path = root.joinpath(*parts)
    if not path.is_relative_to(root) or ".." in path.parts:
        raise ValueError("资源路径超出仓库")
    _assert_real_path(path, missing_ok=True)
    return path


def _check_upstream_kind(kind: str, upstream: dict) -> None:
    if _kind(kind) == "subagent" and (
        upstream["provider"] != "github" or not upstream.get("path", "").lower().endswith(".toml")
    ):
        raise ValueError("Subagent 需要 GitHub 仓库中的 TOML 文件路径")


@_user_errors
def upstream_path(root: Path, upstream: dict, kind: str = "skill") -> Path:
    """Resolve a portable upstream payload coordinate under the repository."""
    path = _repo_path(_root(root), *_upstream_parts(upstream))
    _check_upstream_kind(kind, upstream)
    if path.exists():
        if kind == "subagent":
            _require_file(path)
        else:
            _require_directory(path)
    return path


def _path_identity(path: Path) -> tuple[str, ...]:
    return tuple(unicodedata.normalize("NFC", part).casefold() for part in path.parts)


def _upstream_conflicts(root: Path) -> dict[str, list[str]]:
    """Find overlapping registered payloads even when other metadata is invalid."""
    claims = {}
    for kind in KINDS:
        try:
            base = _repo_path(root, "library", kind)
            if not base.is_dir():
                continue
            entries = list(base.iterdir())
        except (OSError, ValueError):
            # Inventory reports inaccessible roots independently.
            continue
        for item in entries:
            if item.name.startswith("."):
                continue
            try:
                slug = _slug(item.name)
                meta = _repo_path(root, "library", kind, slug, "meta.toml")
                _require_file(meta)
                value = tomllib.loads(meta.read_text(encoding="utf-8"))
                source = stored_source(value)
                if source is not None:
                    path = upstream_path(root, source, kind)
                    claims[f"{kind}/{slug}"] = _path_identity(path)
            except (ValueError, OSError, UnicodeError):
                continue
    conflicts = {}
    for slug, path in claims.items():
        overlaps = [
            other
            for other, candidate in claims.items()
            if slug != other and (path[: len(candidate)] == candidate or candidate[: len(path)] == path)
        ]
        if overlaps:
            conflicts[slug] = sorted(overlaps)
    return conflicts


def _require_directory(path: Path) -> None:
    if not stat.S_ISDIR(_check_stat(path).st_mode):
        raise ValueError(f"找不到目录：{path}")


def _require_file(path: Path) -> None:
    if not stat.S_ISREG(_check_stat(path).st_mode):
        raise ValueError(f"需要普通文件：{path}")


def _blocked(path: Path) -> bool:
    name = path.name.casefold()
    if name in _BLOCKED_NAMES:
        return True
    if name.startswith(".env.") and name not in {".env.example", ".env.sample", ".env.template"}:
        return True
    return name.endswith((".pem", ".p12", ".pfx", ".key", ".kdbx"))


def _ignored(path: Path) -> bool:
    name = path.name.casefold()
    return (
        name in _IGNORED_NAMES
        or name.endswith((".pyc", ".pyo"))
        or (name == ".runtime" and path.parent.name.casefold() == "impeccable")
    )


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
            raise ValueError(f"存在仅大小写不同的重复路径：{base}")
        for name in sorted(all_names):
            child = base / name
            if (
                name.endswith((".", " "))
                or name.split(".")[0].upper() in _RESERVED_NAMES
                or any(ord(char) < 32 or char in '<>:"/\\|?*' for char in name)
            ):
                raise ValueError(f"文件名不兼容其他系统：{child}")
            if _blocked(child):
                raise ValueError(f"不能导入凭证文件或嵌套仓库：{child}")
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
            raise ValueError("SKILL.md 需要以 --- 开始的 YAML 元数据")
        try:
            end = next(i for i, line in enumerate(lines[1:], 1) if line.strip() == "---")
        except StopIteration as exc:
            raise ValueError("SKILL.md 的 YAML 元数据缺少结束分隔符 ---") from exc
        header = lines[1:end]
        try:
            value = yaml.safe_load("\n".join(header))
        except yaml.scanner.ScannerError as error:
            # Some upstream descriptions contain unquoted inline code such as
            # `scroll-behavior: smooth`. Parse that scalar without editing the file.
            mark = error.problem_mark
            if not mark or not 0 <= mark.line < len(header):
                raise
            line = header[mark.line]
            text = line.removeprefix("description:").strip()
            if (
                not line.startswith("description:")
                or not re.search(r"`[^`]*: [^`]*`", text)
                or not text[0].isalnum()
            ):
                raise
            header[mark.line] = "description: " + json.dumps(text, ensure_ascii=False)
            value = yaml.safe_load("\n".join(header))
    else:
        value = tomllib.loads(content)
    if not isinstance(value, dict):
        raise ValueError("资源元数据需要键值对")  # noqa: TRY004 - invalid file
    if not isinstance(value.get("name"), str) or not value["name"].strip():
        raise ValueError("请在资源正文中填写 name 字段")
    name = _portable_name(value["name"])
    payload_name = name if kind == "skill" else f"{name}.toml"
    if payload_name.casefold() == "meta.toml":
        raise ValueError("这是资源元数据的保留名称")
    if _ignored(Path(payload_name)) or _blocked(Path(payload_name)):
        raise ValueError("请避免使用系统保留名称")
    for field in ("description", "developer_instructions") if kind == "subagent" else ("description",):
        if not isinstance(value.get(field), str) or not value[field].strip():
            raise ValueError(f"以下字段不能为空：{field!r}")
    return name, value["description"].strip()


def _entry(
    root: Path,
    kind: str,
    slug: str,
    *,
    check_slug: bool = True,
    upstream_conflicts: dict[str, list[str]] | None = None,
) -> tuple[dict, str, list[str], Path]:
    asset_dir = _repo_path(root, "library", kind, slug)
    if check_slug and not asset_dir.exists():
        raise ValueError("资源 ID 对应的目录不存在")
    _require_directory(asset_dir)
    if check_slug:
        siblings = [path.name for path in asset_dir.parent.iterdir()]
        if slug not in siblings:
            raise ValueError("资源 ID 与目录名大小写不一致")
        if sum(sibling.casefold() == slug.casefold() for sibling in siblings) > 1:
            raise ValueError("资源 ID 存在大小写冲突")
    meta_file = asset_dir / "meta.toml"
    _require_file(meta_file)
    value = tomllib.loads(meta_file.read_text(encoding="utf-8"))
    metadata = _asset_metadata(value, kind)
    children = [path for path in asset_dir.iterdir() if path != meta_file and not _ignored(path)]
    upstream = stored_source(metadata)
    if upstream is not None:
        if children:
            raise ValueError("上游资源元数据目录应只含 meta.toml")
        conflicts = _upstream_conflicts(root) if upstream_conflicts is None else upstream_conflicts
        asset_id = f"{kind}/{slug}"
        if asset_id in conflicts:
            others = "、".join(conflicts[asset_id])
            raise ValueError(f"上游资源路径与其他资源重叠：{others}")
        payload = upstream_path(root, upstream, kind)
    else:
        if len(children) != 1:
            raise ValueError("资源目录应只含 meta.toml 与一个资源文件或目录")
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
    if upstream is None and payload.name != expected:
        raise ValueError(f"资源目录或文件名应与声明匹配，预期名称为 {expected!r}")
    # A migrated installation can have a stable directory name even when the
    # upstream uses a shorter name in its manifest, e.g. two distinct devtools.
    install_name = (
        _portable_name(value["install_name"]) if upstream and "install_name" in value else name
    )
    modified = max(path.stat().st_mtime for path in [meta_file, *files])
    row = {
        "id": f"{kind}/{slug}",
        "kind": kind,
        "slug": slug,
        "name": install_name,
        **({"payload_name": name} if install_name != name else {}),
        "description": description,
        **metadata,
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
    conflicts = _upstream_conflicts(root)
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
                    raise ValueError("资源 ID 存在大小写冲突")
                row, _, _, _ = _entry(root, kind, slug, check_slug=False, upstream_conflicts=conflicts)
                assets.append(row)
            except (ValueError, OSError, yaml.YAMLError, UnicodeError) as exc:
                issues.append(f"{kind}/{path.name}: {exc}")
    return assets, issues


@_user_errors
def detail(root: Path, asset_id: str) -> dict:
    kind, slug = _asset_key(asset_id)
    row, content, tree, _ = _entry(_root(root), kind, slug)
    return {**row, "content": content, "tree": tree}


def _new_asset_dir(root: Path, kind: str, slug: str, name: str) -> tuple[Path, Path]:
    base = _repo_path(root, "library", kind)
    base.mkdir(parents=True, exist_ok=True)
    destination = base / slug
    if any(path.name.casefold() == slug.casefold() for path in base.iterdir()):
        raise ValueError(f"资源已存在，请改用其他 ID：{kind}/{slug}")
    assets, _ = inventory(root)
    for asset in assets:
        if asset["kind"] == kind and asset["name"].casefold() == name.casefold():
            raise ValueError(f"已有同名资源 {asset['id']}，请直接分配已有资源")
    staging = Path(tempfile.mkdtemp(prefix=".staging-", dir=base))
    return destination, staging


def _atomic_write(path: Path, content: bytes, *, newer_than: str | None = None) -> None:
    fd, temporary = tempfile.mkstemp(prefix=".write-", dir=path.parent)
    temp = Path(temporary)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        if path.exists():
            shutil.copymode(path, temp)
        # The asset timestamp includes all payload files. A future-dated
        # imported file or coarse filesystem clock must not mask a new edit.
        if newer_than is not None:
            previous = datetime.fromisoformat(newer_than)
            temp_stat = temp.stat()
            if datetime.fromtimestamp(temp_stat.st_mtime, UTC) <= previous:
                os.utime(temp, (temp_stat.st_atime, previous.timestamp() + 2))
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def _write_new_asset(staging: Path, kind: str, name: str, content: bytes, metadata: bytes) -> None:
    """Populate a private staging directory using the shared local resource layout."""
    if kind == "skill":
        (staging / name).mkdir()
        entry = staging / name / "SKILL.md"
    else:
        entry = staging / f"{name}.toml"
    entry.write_bytes(content)
    (staging / "meta.toml").write_bytes(metadata)


@_user_errors
def save(
    root: Path,
    kind: str,
    slug: str,
    content: str,
    category: str,
    tags: list[str],
    create: bool,
    *,
    summary: str | None = None,
    group: str = "",
) -> dict:
    root = _root(root)
    kind, slug = _kind(kind), _slug(slug)
    name, _ = _parse_content(kind, content)
    payload_data = content.encode("utf-8")
    if create:
        meta = _meta_bytes(category, tags, summary, group)
        destination, staging = _new_asset_dir(root, kind, slug, name)
        try:
            _write_new_asset(staging, kind, name, payload_data, meta)
            if destination.exists() or destination.is_symlink():
                raise ValueError(f"资源已存在，请改用其他 ID：{kind}/{slug}")
            staging.rename(destination)
        finally:
            if staging.exists():
                shutil.rmtree(staging)
    else:
        old, old_content, _, entry = _entry(root, kind, slug)
        if name != old.get("payload_name", old["name"]):
            raise ValueError("修改 name 会导致已分配的链接失效，请创建新资源")
        meta_path = _repo_path(root, "library", kind, slug, "meta.toml")
        # Browser textareas normalize line endings, including on an unchanged
        # CRLF file. Avoid replacing its inode or original bytes in that case.
        original_text = old_content.replace("\r\n", "\n").replace("\r", "\n")
        changed_content = content.replace("\r\n", "\n").replace("\r", "\n") != original_text
        if changed_content and old["upstream"]:
            raise ValueError("已关联资源请向上游提交修改，再拉取更新")
        meta = _updated_meta(meta_path, kind, category, tags, summary)
        if changed_content:
            _atomic_write(entry, payload_data, newer_than=old["updated_at"])
        try:
            if meta is not None:
                _atomic_write(meta_path, meta, newer_than=old["updated_at"])
        except OSError:
            if changed_content:
                _atomic_write(entry, old_content.encode("utf-8"))
            raise
    return _entry(root, kind, slug)[0]


@_user_errors
def update_metadata(
    root: Path,
    asset_id: str,
    category: str,
    tags: list[str],
    summary: str,
    updated_at: str,
) -> dict:
    root = _root(root)
    kind, slug = _asset_key(asset_id)
    old, _, _, _ = _entry(root, kind, slug)
    if old["updated_at"] != updated_at:
        raise ValueError("资源已变更，请重新打开后编辑")
    path = _repo_path(root, "library", kind, slug, "meta.toml")
    meta = _updated_meta(path, kind, category, tags, summary)
    if meta is not None:
        _atomic_write(path, meta, newer_than=updated_at)
    return _entry(root, kind, slug)[0]


def _read_defined_tags(root: Path) -> list[str]:
    path = _repo_path(root, "library", "tags.toml")
    if not path.exists():
        return []
    _require_file(path)
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    raw = data.get("tags", [])
    if not isinstance(raw, list):
        raise ValueError("library/tags.toml 中的 tags 必须为列表")  # noqa: TRY004 - invalid file metadata
    return list(dict.fromkeys(_clean_tag(tag) for tag in raw))


@_user_errors
def list_tags(root: Path, assets: list[dict] | None = None) -> list[str]:
    root = _root(root)
    defined = _read_defined_tags(root)
    if assets is None:
        assets, _ = inventory(root)
    combined = set(defined)
    for asset in assets:
        for tag in asset.get("tags", ()):
            if isinstance(tag, str) and tag.strip():
                combined.add(tag.strip())
    return sorted(combined, key=lambda tag: (tag.casefold(), tag))


def _apply_tag_mutations(
    root: Path,
    asset_updates: list[tuple[dict, list[str]]],
    defined_tags: list[str] | None,
) -> int:
    planned: list[tuple[Path, bytes, bytes, str]] = []
    for asset, new_tags in asset_updates:
        meta_path = _repo_path(root, "library", asset["kind"], asset["slug"], "meta.toml")
        _require_file(meta_path)
        original = meta_path.read_bytes()
        replacement = _updated_meta(meta_path, asset["kind"], asset["category"], new_tags, None)
        if replacement is not None:
            planned.append((meta_path, original, replacement, asset["updated_at"]))

    tags_path = _repo_path(root, "library", "tags.toml")
    had_tags_file = tags_path.exists()
    old_tags_bytes = b""
    if had_tags_file:
        _require_file(tags_path)
        old_tags_bytes = tags_path.read_bytes()

    written: list[tuple[Path, bytes]] = []
    try:
        for meta_path, original, replacement, updated_at in planned:
            _atomic_write(meta_path, replacement, newer_than=updated_at)
            written.append((meta_path, original))
        if defined_tags is not None:
            cleaned = list(dict.fromkeys(_clean_tag(tag) for tag in defined_tags))
            new_tags_bytes = tomli_w.dumps({"tags": cleaned}).encode("utf-8")
            if not had_tags_file or old_tags_bytes != new_tags_bytes:
                tags_path.parent.mkdir(parents=True, exist_ok=True)
                _atomic_write(tags_path, new_tags_bytes)
    except BaseException:
        for meta_path, original in reversed(written):
            try:
                _atomic_write(meta_path, original)
            except OSError:
                pass
        raise
    return len(planned)


@_user_errors
def tag_create(root: Path, name: str, asset_ids: list[str] | None = None) -> dict:
    root = _root(root)
    clean_name = _clean_tag(name)
    targets = list(dict.fromkeys(asset_ids or []))
    for aid in targets:
        _asset_key(aid)
    defined = _read_defined_tags(root)
    assets, _ = inventory(root)
    by_id = {asset["id"]: asset for asset in assets}
    unknown = [aid for aid in targets if aid not in by_id]
    if unknown:
        raise ValueError("未知资源：" + "、".join(unknown))
    updates = [
        (by_id[aid], [*by_id[aid]["tags"], clean_name])
        for aid in targets
        if clean_name not in by_id[aid]["tags"]
    ]
    next_defined = defined if clean_name in defined else [*defined, clean_name]
    updated = _apply_tag_mutations(root, updates, next_defined)
    return {"name": clean_name, "updated": updated, "tags": list_tags(root)}


@_user_errors
def tag_rename(root: Path, old_name: str, new_name: str) -> dict:
    root = _root(root)
    clean_old = _clean_tag(old_name)
    clean_new = _clean_tag(new_name)
    defined = _read_defined_tags(root)
    assets, _ = inventory(root)
    updates: list[tuple[dict, list[str]]] = []
    if clean_old != clean_new:
        for asset in assets:
            if clean_old in asset["tags"]:
                replaced = list(
                    dict.fromkeys(clean_new if tag == clean_old else tag for tag in asset["tags"])
                )
                updates.append((asset, replaced))
    next_defined = (
        list(dict.fromkeys(clean_new if tag == clean_old else tag for tag in defined))
        if clean_old in defined
        else None
    )
    updated = _apply_tag_mutations(root, updates, next_defined)
    return {"name": clean_new, "updated": updated, "tags": list_tags(root)}


@_user_errors
def tag_delete(root: Path, name: str) -> dict:
    root = _root(root)
    clean_name = _clean_tag(name)
    defined = _read_defined_tags(root)
    assets, _ = inventory(root)
    updates = [
        (asset, [tag for tag in asset["tags"] if tag != clean_name])
        for asset in assets
        if clean_name in asset["tags"]
    ]
    next_defined = [tag for tag in defined if tag != clean_name] if clean_name in defined else None
    updated = _apply_tag_mutations(root, updates, next_defined)
    return {"deleted": clean_name, "updated": updated, "tags": list_tags(root)}


@_user_errors
def tag_set_assets(root: Path, name: str, asset_ids: list[str]) -> dict:
    root = _root(root)
    clean_name = _clean_tag(name)
    if not isinstance(asset_ids, list):
        raise ValueError("资源列表格式无效")  # noqa: TRY004 - user input error
    targets = list(dict.fromkeys(asset_ids))
    for aid in targets:
        _asset_key(aid)
    wanted = set(targets)
    defined = _read_defined_tags(root)
    assets, _ = inventory(root)
    by_id = {asset["id"]: asset for asset in assets}
    unknown = [aid for aid in targets if aid not in by_id]
    if unknown:
        raise ValueError("未知资源：" + "、".join(unknown))
    updates: list[tuple[dict, list[str]]] = []
    for asset in assets:
        has_tag = clean_name in asset["tags"]
        should_have = asset["id"] in wanted
        if should_have and not has_tag:
            updates.append((asset, [*asset["tags"], clean_name]))
        elif not should_have and has_tag:
            updates.append((asset, [tag for tag in asset["tags"] if tag != clean_name]))
    next_defined = defined if clean_name in defined else [*defined, clean_name]
    updated = _apply_tag_mutations(root, updates, next_defined)
    return {"name": clean_name, "updated": updated, "tags": list_tags(root)}


@_user_errors
def remove(root: Path, asset_id: str) -> None:
    root = _root(root)
    kind, slug = _asset_key(asset_id)
    row, _, _, _ = _entry(root, kind, slug)
    source = _repo_path(root, "library", kind, slug)
    trash = _repo_path(root, ".local", "trash")
    trash.mkdir(parents=True, exist_ok=True)
    backup = trash / f"{kind}-{slug}-{uuid.uuid4().hex}"
    physical = stored_source(row)
    if physical is None:
        source.rename(backup)
        return
    payload = upstream_path(root, physical, kind)
    backup.mkdir()
    moved_payload = backup / "payload"
    try:
        moved_payload = payload.rename(moved_payload)
        try:
            source.rename(backup / "metadata")
        except OSError:
            try:
                moved_payload.rename(payload)
            except OSError as exc:
                raise ValueError(f"无法恢复上游资源，备份仍保存在 {backup}") from exc
            raise
    finally:
        if not any(backup.iterdir()):
            backup.rmdir()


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
        "path": str(path),
        "name": path.name if kind == "skill" else path.stem,
        "kind": kind,
        "description": "",
        "error": "",
    }
    try:
        _assert_real_path(path)
        if _blocked(path) or _ignored(path):
            raise ValueError(f"不能导入此文件：{path}")
        if kind == "skill":
            _walk_payload(path)
            entry = path / "SKILL.md"
        else:
            if path.suffix.lower() != ".toml":
                raise ValueError("请为 Subagent 选择 TOML 文件")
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
    root: Path,
    path: Path,
    kind: str,
    slug: str,
    category: str,
    tags: list[str],
    *,
    summary: str | None = None,
    group: str = "",
) -> dict:
    root = _root(root)
    kind, slug = _kind(kind), _slug(slug)
    path = _external_path(path)
    meta = _meta_bytes(category, tags, summary, group)
    row = _scan_one(path, kind)
    if row["error"]:
        raise ValueError(row["error"])
    name = row["name"]
    destination, staging = _new_asset_dir(root, kind, slug, name)
    try:
        if kind == "skill":
            if staging.is_relative_to(path):
                raise ValueError("导入目录不能包含资源库本身")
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
            raise ValueError("导入时资源已发生变化")
        (staging / "meta.toml").write_bytes(meta)
        if destination.exists() or destination.is_symlink():
            raise ValueError(f"资源已存在，请改用其他 ID：{kind}/{slug}")
        staging.rename(destination)
    finally:
        if staging.exists():
            shutil.rmtree(staging)
    return _entry(root, kind, slug)[0]


@_user_errors
def export_snapshot(root: Path, targets: list[dict], destination: Path, commit: str) -> None:
    assets, issues = inventory(root)
    if issues:
        raise ValueError("资源库包含无效资源：" + "; ".join(issues))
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
            supported_tools = ", ".join(f"'{tool}'" for tool in TOOLS)
            db.executescript(f"""
                CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE categories (name TEXT PRIMARY KEY);
                CREATE TABLE assets (
                    id TEXT PRIMARY KEY, kind TEXT NOT NULL, slug TEXT NOT NULL,
                    name TEXT NOT NULL, description TEXT NOT NULL,
                    category TEXT NOT NULL REFERENCES categories(name),
                    tags TEXT NOT NULL, origin TEXT NOT NULL, origin_tags TEXT NOT NULL,
                    imported_scope TEXT NOT NULL, summary TEXT NOT NULL, upstream TEXT NOT NULL,
                    source TEXT NOT NULL, updated_at TEXT NOT NULL,
                    files INTEGER NOT NULL
                );
                CREATE TABLE targets (id TEXT PRIMARY KEY, name TEXT NOT NULL);
                CREATE TABLE assignments (
                    target_id TEXT NOT NULL REFERENCES targets(id),
                    tool TEXT NOT NULL CHECK(tool IN ({supported_tools})),
                    asset_id TEXT NOT NULL REFERENCES assets(id),
                    PRIMARY KEY(target_id, tool, asset_id)
                );
            """)
            db.executemany(
                "INSERT INTO metadata VALUES (?, ?)",
                [
                    ("schema_version", str(SCHEMA_VERSION)),
                    ("commit", commit),
                ],
            )
            db.executemany(
                "INSERT INTO categories VALUES (?)",
                [(category,) for category in sorted({asset["category"] for asset in assets})],
            )
            db.executemany(
                "INSERT INTO assets VALUES (:id, :kind, :slug, :name, :description, "
                ":category, :tags, :origin, :origin_tags, :imported_scope, :summary, :upstream, "
                ":source, :updated_at, :files)",
                [
                    {
                        **asset,
                        "tags": json.dumps(asset["tags"], ensure_ascii=False),
                        "origin_tags": json.dumps(asset["origin_tags"], ensure_ascii=False),
                        "upstream": json.dumps(asset["upstream"], ensure_ascii=False),
                    }
                    for asset in assets
                ],
            )
            for target in targets:
                db.execute("INSERT INTO targets VALUES (?, ?)", (target["id"], target["name"]))
                for tool, assigned in target["assignments"].items():
                    db.executemany(
                        "INSERT INTO assignments VALUES (?, ?, ?)",
                        [(target["id"], tool, asset_id) for asset_id in assigned],
                    )
        # Close the database before publication. Every snapshot is generated
        # anew from the shared files, with no local installation state.
        os.replace(temp, destination)
    except (sqlite3.Error, KeyError, TypeError) as exc:
        raise ValueError(f"无法生成目录快照：{exc}") from exc
    finally:
        temp.unlink(missing_ok=True)
