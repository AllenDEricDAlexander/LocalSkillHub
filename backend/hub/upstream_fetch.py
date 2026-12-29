"""Resolve public upstream revisions and extract read-only source snapshots."""

from __future__ import annotations

import json
import re
import shutil
import ssl
import stat
import sys
import tempfile
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path
from typing import BinaryIO

_GITHUB_URL = "https://github.com"
_GITHUB_ARCHIVES = "https://codeload.github.com"
_SKILLHUB_URL = "https://api.skillhub.cn"
_ALLOWED_HOSTS = {
    "github.com",
    "codeload.github.com",
    "api.skillhub.cn",
    "skillhub-1388575217.cos.accelerate.myqcloud.com",
    "skillhub-1388575217.cos.ap-guangzhou.myqcloud.com",
}
_IDENTIFIER = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}\Z")
_VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}\Z")
_COMMIT = re.compile(r"[a-fA-F0-9]{40}\Z")
_REF = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_./-]{0,255}\Z")
_UNPORTABLE = re.compile(r'[<>:"\\|?*\x00-\x1f\x7f]')
_RESERVED = {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"} | {
    f"{prefix}{suffix}" for prefix in ("COM", "LPT") for suffix in "123456789¹²³"
}
_MAX_ARCHIVE = 256 * 1024 * 1024
_MAX_TREE = 512 * 1024 * 1024
_MAX_FILE = 100 * 1024 * 1024
_MAX_ENTRIES = 100_000
_MAX_METADATA = 16 * 1024 * 1024
_CHUNK = 64 * 1024


def _validate_url(url: str) -> None:
    try:
        parts = urllib.parse.urlsplit(url)
        valid = (
            parts.scheme == "https"
            and parts.hostname in _ALLOWED_HOSTS
            and parts.username is None
            and parts.password is None
            and parts.port in (None, 443)
            and not parts.fragment
        )
    except ValueError:
        valid = False
    if not valid:
        raise ValueError("上游请求仅允许 GitHub 和 SkillHub 的官方 HTTPS 地址")


class _TrustedRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        _validate_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _read_response(url: str, target: BinaryIO, limit: int, *, accept: str) -> None:
    _validate_url(url)
    request = urllib.request.Request(
        url, headers={"User-Agent": "LocalSkillHub/1.0", "Accept": accept}, method="GET"
    )
    context = ssl.create_default_context()
    # Frozen applications may run on systems without the certificate files
    # belonging to the Python installation that produced the executable.
    # Prefer the system/custom trust store and fall back to bundled roots.
    if getattr(sys, "frozen", False) and not context.cert_store_stats()["x509_ca"]:
        import certifi

        context.load_verify_locations(certifi.where())
    opener = urllib.request.build_opener(
        _TrustedRedirects(), urllib.request.HTTPSHandler(context=context)
    )
    try:
        with opener.open(request, timeout=45) as response:
            _validate_url(response.geturl())
            declared_size = response.headers.get("Content-Length")
            if declared_size and declared_size.isdecimal() and int(declared_size) > limit:
                raise ValueError("上游响应超过下载大小限制")
            total = 0
            while chunk := response.read(_CHUNK):
                total += len(chunk)
                if total > limit:
                    raise ValueError("上游响应超过下载大小限制")
                target.write(chunk)
    except urllib.error.HTTPError as exc:
        raise ValueError(f"获取上游资源失败，HTTP {exc.code}（请检查仓库、版本和访问权限）") from exc
    except (urllib.error.URLError, OSError) as exc:
        raise ValueError("无法连接上游，请检查网络后重试") from exc


def _read_bytes(url: str, *, accept: str) -> bytes:
    from io import BytesIO

    target = BytesIO()
    _read_response(url, target, _MAX_METADATA, accept=accept)
    return target.getvalue()


def _name(value: str) -> bool:
    return (
        bool(_IDENTIFIER.fullmatch(value))
        and not value.endswith(".")
        and value.split(".")[0].upper() not in _RESERVED
    )


def _github_repo(repo: str) -> tuple[str, str]:
    parts = repo.split("/")
    if len(parts) != 2 or not all(_name(part) for part in parts) or parts[1].lower().endswith(".git"):
        raise ValueError("GitHub 来源请填写 owner/repo 格式的仓库标识")
    return parts[0], parts[1]


def _skillhub_repo(repo: str) -> tuple[str, str]:
    parts = repo.split("/")
    if len(parts) == 1 and _name(parts[0]):
        return "", parts[0]
    if len(parts) == 2 and parts[0].startswith("@") and _name(parts[0][1:]) and _name(parts[1]):
        return parts[0][1:], parts[1]
    raise ValueError("SkillHub 来源请填写 slug 或 @namespace/slug 格式的技能标识")


def _github_ref(ref: str) -> None:
    if ref and (
        not _REF.fullmatch(ref)
        or any(part in {"", ".", ".."} or part.endswith(".lock") for part in ref.split("/"))
        or ".." in ref
        or ref.endswith(".")
    ):
        raise ValueError("GitHub 分支、标签或提交号无效")


def _skillhub_version(ref: str) -> str:
    if not _VERSION.fullmatch(ref) or ".." in ref:
        raise ValueError("SkillHub 版本号无效")
    return ref


def _git_refs(data: bytes) -> dict[str, str]:
    """Parse the smart-HTTP git-upload-pack v0 ref advertisement (GET)."""
    refs: dict[str, str] = {}
    offset = 0
    while offset < len(data):
        if offset + 4 > len(data):
            raise ValueError("GitHub 返回不完整的版本信息")
        try:
            length = int(data[offset : offset + 4], 16)
        except ValueError as exc:
            raise ValueError("GitHub 返回无法识别的版本信息") from exc
        offset += 4
        if length == 0:
            continue
        if length < 4 or offset + length - 4 > len(data):
            raise ValueError("GitHub 返回无效的版本信息")
        line = data[offset : offset + length - 4].split(b"\x00", 1)[0].rstrip(b"\n")
        offset += length - 4
        sha, _, name = line.partition(b" ")
        if re.fullmatch(rb"[a-f0-9]{40}", sha) and name:
            try:
                refs[name.decode("utf-8")] = sha.decode("ascii")
            except UnicodeDecodeError:
                continue
    return refs


def _github_latest(repo: str, ref: str) -> str:
    owner, name = _github_repo(repo)
    _github_ref(ref)
    if _COMMIT.fullmatch(ref):
        return ref.lower()
    # The public refs advertisement avoids the unauthenticated REST API quota.
    # https://git-scm.com/docs/http-protocol#_smart_clients
    url = f"{_GITHUB_URL}/{owner}/{name}.git/info/refs?service=git-upload-pack"
    refs = _git_refs(_read_bytes(url, accept="application/x-git-upload-pack-advertisement"))
    if ref in {"", "HEAD"}:
        revision = refs.get("HEAD")
    else:
        if ref.startswith("refs/tags/"):
            names = (ref + "^{}", ref)
        elif ref.startswith("refs/heads/"):
            names = (ref,)
        else:
            names = (f"refs/heads/{ref}", f"refs/tags/{ref}^{{}}", f"refs/tags/{ref}")
        revision = next((refs[key] for key in names if key in refs), None)
    if not revision or revision == "0" * 40:
        raise ValueError("GitHub 仓库中找不到指定的分支或标签")
    return revision


def _skillhub_latest(repo: str, ref: str) -> str:
    namespace, slug = _skillhub_repo(repo)
    if ref:
        return _skillhub_version(ref)
    # Public API routes used by the official SkillHub CLI distribution.
    # https://skillhub.cn/install/skillhub.md
    if namespace:
        query = urllib.parse.urlencode({"coordinate": f"@{namespace}/{slug}"})
        url = f"{_SKILLHUB_URL}/api/v1/skills/resolve?{query}"
    else:
        url = f"{_SKILLHUB_URL}/api/v1/skills/{urllib.parse.quote(slug, safe='')}"
    try:
        payload = json.loads(_read_bytes(url, accept="application/json"))
        revision = payload["latestVersion"]["version"]
        if not isinstance(revision, str):
            raise TypeError("invalid version")
        return _skillhub_version(revision)
    except (KeyError, TypeError, json.JSONDecodeError, UnicodeError) as exc:
        raise ValueError("SkillHub 未返回有效的最新版本信息") from exc


def latest(provider: str, repo: str, ref: str = "") -> str:
    """Return the resolved commit (GitHub) or release version (SkillHub)."""
    if provider == "github":
        return _github_latest(repo, ref)
    if provider == "skillhub":
        return _skillhub_latest(repo, ref)
    raise ValueError("仅支持 GitHub 和 SkillHub 上游来源")


def _parts(name: str, *, archive: bool = False) -> tuple[str, ...]:
    if archive and name.endswith("/"):
        name = name[:-1]
    parts = tuple(name.split("/"))
    if any(part in {"", ".", ".."} or "\x00" in part or "\\" in part for part in parts):
        raise ValueError("上游包含不安全的路径")
    return parts


def _portable(parts: tuple[str, ...]) -> None:
    if any(
        _UNPORTABLE.search(part)
        or part.endswith((" ", "."))
        or part.split(".")[0].upper() in _RESERVED
        or part.casefold() == ".git"
        for part in parts
    ):
        raise ValueError("上游包含非跨平台安全的文件名或 Git 内部目录")


def _selected_paths(paths: list[str] | None) -> list[tuple[str, ...]]:
    desired = [() if path in {"", "."} else _parts(path) for path in (paths or [])]
    for path in desired:
        _portable(path)
    return desired


def _is_link(path: Path) -> bool:
    info = path.lstat()
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    )


def _check_destination(destination: Path) -> None:
    if not destination.is_absolute() or ".." in destination.parts:
        raise ValueError("上游快照目标必须使用有效的绝对路径")
    for part in [*reversed(destination.parents), destination]:
        try:
            linked = _is_link(part)
        except FileNotFoundError:
            continue
        if linked or not part.is_dir():
            raise ValueError("上游快照目标不能通过链接或非目录路径写入")
    if destination.exists() and any(destination.iterdir()):
        raise ValueError("上游快照目标目录必须为空")


def _archive_entries(
    source: zipfile.ZipFile, provider: str, paths: list[str] | None
) -> list[tuple[zipfile.ZipInfo, tuple[str, ...]]]:
    entries = source.infolist()
    if not entries or len(entries) > _MAX_ENTRIES:
        raise ValueError("上游压缩包为空或包含过多文件")
    items = [(entry, _parts(entry.orig_filename, archive=True)) for entry in entries]
    wrapper = ""
    top = {parts[0] for _, parts in items}
    if provider == "github":
        if len(top) != 1 or any(len(parts) == 1 and not entry.is_dir() for entry, parts in items):
            raise ValueError("GitHub 压缩包结构无效")
        wrapper = next(iter(top))
    elif len(top) == 1 and any(len(parts) == 2 and parts[-1] == "SKILL.md" for _, parts in items):
        # SkillHub normally publishes a root-level SKILL.md. Accept its single-folder variants as well.
        wrapper = next(iter(top))
    desired = _selected_paths(paths)
    seen: dict[tuple[str, ...], tuple[tuple[str, ...], bool]] = {}
    explicit: set[tuple[str, ...]] = set()
    result = []
    total = 0
    for entry, original in items:
        parts = original[1:] if wrapper else original
        if not parts:
            if not entry.is_dir():
                raise ValueError("上游压缩包顶层结构无效")
            continue
        candidates = [path for path in desired if parts[: len(path)] == path]
        if desired and not candidates:
            continue
        _portable(parts)
        mode = stat.S_IFMT(entry.external_attr >> 16)
        if mode not in (0, stat.S_IFREG, stat.S_IFDIR) or (mode == stat.S_IFDIR and not entry.is_dir()):
            raise ValueError("上游压缩包包含符号链接或特殊文件")
        if entry.flag_bits & 1:
            raise ValueError("上游压缩包包含加密文件")
        for count in range(1, len(parts) + 1):
            exact = parts[:count]
            folded = tuple(unicodedata.normalize("NFC", part).casefold() for part in exact)
            directory = count < len(parts) or entry.is_dir()
            if folded in seen and seen[folded] != (exact, directory):
                raise ValueError("上游压缩包存在路径冲突或文件名大小写冲突")
            seen[folded] = (exact, directory)
        if parts in explicit:
            raise ValueError("上游压缩包重复包含同一路径")
        explicit.add(parts)
        if not entry.is_dir():
            total += entry.file_size
            if (
                entry.file_size > _MAX_FILE
                or total > _MAX_TREE
                or (
                    entry.file_size > 2 * 1024 * 1024
                    and entry.file_size > 1000 * max(1, entry.compress_size)
                )
            ):
                raise ValueError("上游压缩包解压大小或压缩比超过限制")
        result.append((entry, parts))
    # An absent selected directory represents a deleted upstream skill.
    # The update preview must be able to compare this with its local entry.
    if not result and not desired:
        raise ValueError("上游快照没有有效内容")
    return result


def _extract(archive: BinaryIO, destination: Path, provider: str, paths: list[str] | None) -> None:
    try:
        with zipfile.ZipFile(archive) as source:
            entries = _archive_entries(source, provider, paths)
            for entry, parts in entries:
                target = destination.joinpath(*parts)
                if entry.is_dir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                with source.open(entry) as contents, target.open("xb") as output:
                    shutil.copyfileobj(contents, output, length=_CHUNK)
                target.chmod(0o755 if entry.external_attr >> 16 & 0o111 else 0o644)
    except (zipfile.BadZipFile, OSError, RuntimeError, NotImplementedError) as exc:
        raise ValueError("上游压缩包无法完整解压，请检查资源") from exc


def fetch(provider: str, repo: str, ref: str, destination: Path, paths: list[str] | None = None) -> str:
    """Extract a pinned upstream snapshot to an empty directory and return its revision.

    GitHub snapshots preserve original repo-relative paths. SkillHub packages are
    extracted at their original root. Requested paths restrict archive extraction.
    Only public HTTPS GET requests are used.
    """
    destination = Path(destination).absolute()
    _check_destination(destination)
    _selected_paths(paths)
    revision = latest(provider, repo, ref)
    if provider == "github":
        owner, name = _github_repo(repo)
        url = f"{_GITHUB_ARCHIVES}/{owner}/{name}/zip/{revision}"
    else:
        namespace, slug = _skillhub_repo(repo)
        parameters = {"slug": slug, "version": revision}
        if namespace:
            parameters["namespace"] = namespace
        url = f"{_SKILLHUB_URL}/api/v1/download?{urllib.parse.urlencode(parameters)}"
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".upstream-fetch-", dir=destination.parent) as tmp:
        staging = Path(tmp) / "contents"
        staging.mkdir()
        with tempfile.TemporaryFile(mode="w+b", dir=tmp) as archive:
            _read_response(
                url, archive, _MAX_ARCHIVE, accept="application/zip, application/octet-stream"
            )
            archive.seek(0)
            _extract(archive, staging, provider, paths)
        # Move the validated snapshot only after the entire archive was inspected and extracted.
        _check_destination(destination)
        existed = destination.exists()
        if existed:
            destination.rmdir()
        try:
            staging.rename(destination)
        except OSError as exc:
            if existed and not destination.exists():
                destination.mkdir()
            raise ValueError("上游快照写入失败，请检查目录权限") from exc
    return revision
