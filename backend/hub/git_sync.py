"""Synchronize the shared resource library with the configured origin."""

from __future__ import annotations

import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import tomllib
from contextlib import contextmanager
from itertools import pairwise
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit, urlunsplit

import tomli_w

_MANAGED = ("library", "targets")
_DEVICES_PATH = "targets/devices.toml"
_CACHE_NAMES = {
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
    ".coverage",
}
_CACHE_SUFFIXES = (".pyc", ".pyo")
_PRIVATE_NAMES = {
    ".git",
    ".svn",
    ".hg",
    ".env",
    ".ssh",
    ".aws",
    ".gnupg",
    ".netrc",
    ".npmrc",
    ".credentials",
    ".kube",
    ".pypirc",
    ".gitconfig",
    "auth.json",
    "token.json",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "credentials.json",
    "credentials.toml",
    "secrets.json",
    "secrets.toml",
}
_PRIVATE_SUFFIXES = (".key", ".pem", ".p12", ".pfx", ".kdbx")
_ENV_TEMPLATES = {".env.example", ".env.sample", ".env.template"}
_URL = re.compile(r"[a-zA-Z][a-zA-Z0-9+.-]*://[^\s<>\x22\x27]+")
_SECRETS = re.compile(
    rb"-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----\r?\n[A-Za-z0-9+/]{32}"
    rb"|\bgh[pousr]_[A-Za-z0-9]{36,}\b"
    rb"|\bgithub_pat_[A-Za-z0-9_]{60,}\b"
    rb"|\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{40,}\b"
)


def _safe_url(url: str) -> str:
    if "://" not in url:
        return url
    try:
        parts = urlsplit(url)
        return urlunsplit((parts.scheme, parts.netloc.rsplit("@", 1)[-1], parts.path, "", ""))
    except ValueError:
        return "[已隐藏远端地址]"


def _text(raw: bytes) -> str:
    return raw.decode("utf-8", errors="replace")


def _diagnostic(raw: bytes) -> str:
    text = _URL.sub(lambda match: _safe_url(match.group()), _text(_SECRETS.sub(b"[REDACTED]", raw)))
    text = re.sub(
        r"(?i)\b(password|passwd|token|authorization)([=:]\s*)\S+",
        r"\1\2[已隐藏]",
        text,
    )
    return text.strip()[-1500:]


def _external_git_environment() -> dict[str, str]:
    env = os.environ.copy()
    if getattr(sys, "frozen", False):
        # PyInstaller adjusts library search paths for its bundled interpreter.
        # Git and its credential helpers need their original system libraries.
        if sys.platform.startswith("linux"):
            if "LD_LIBRARY_PATH_ORIG" in env:
                env["LD_LIBRARY_PATH"] = env["LD_LIBRARY_PATH_ORIG"]
            else:
                env.pop("LD_LIBRARY_PATH", None)
        bundle = Path(sys._MEIPASS)
        for key in ("PATH", "DYLD_LIBRARY_PATH"):
            if key in env:
                env[key] = os.pathsep.join(
                    part
                    for part in env[key].split(os.pathsep)
                    if part and not Path(part).is_relative_to(bundle)
                )
        if sys.platform == "darwin":
            # Finder provides a shorter PATH than Terminal. Include common
            # Homebrew and system Git locations when opening the installed app.
            entries = env.get("PATH", "").split(os.pathsep)
            env["PATH"] = os.pathsep.join(
                dict.fromkeys(
                    [
                        *filter(None, entries),
                        "/opt/homebrew/bin",
                        "/usr/local/bin",
                        "/usr/bin",
                        "/bin",
                        "/usr/sbin",
                        "/sbin",
                    ]
                )
            )
    return env


@contextmanager
def _system_dll_search():
    if sys.platform == "win32" and getattr(sys, "frozen", False):
        # On Windows the bootloader also modifies the inherited DLL search
        # directory. Scope the reset to the external child process creation.
        import ctypes
        from ctypes import wintypes

        set_directory = ctypes.WinDLL("kernel32", use_last_error=True).SetDllDirectoryW
        set_directory.argtypes = [wintypes.LPCWSTR]
        set_directory.restype = wintypes.BOOL
        if not set_directory(None):
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            yield
        finally:
            set_directory(sys._MEIPASS)
    else:
        yield


def _git(
    root: Path,
    *args: str,
    allow_failure: bool = False,
    remote: bool = False,
    input_data: bytes | None = None,
) -> subprocess.CompletedProcess[bytes]:
    env = _external_git_environment()
    for key in (
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_NAMESPACE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ):
        env.pop(key, None)
    env.update(GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never", SSH_ASKPASS_REQUIRE="never")
    if remote:
        env.setdefault("GIT_SSH_COMMAND", "ssh -o BatchMode=yes")
    executable = shutil.which("git", path=env.get("PATH"))
    if not executable:
        raise ValueError("无法执行 Git，请检查 Git 是否已安装及仓库路径")
    try:
        with _system_dll_search():
            process = subprocess.Popen(
                [executable, "--literal-pathspecs", *args],
                cwd=root,
                env=env,
                stdin=subprocess.DEVNULL if input_data is None else subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
        with process:
            try:
                stdout, stderr = process.communicate(input_data, timeout=90 if remote else 30)
            except BaseException:
                process.kill()
                raise
        result = subprocess.CompletedProcess(process.args, process.returncode, stdout, stderr)
    except subprocess.TimeoutExpired:
        raise ValueError("Git 操作超时，请检查网络或 Git 凭证") from None
    except OSError:
        raise ValueError("无法执行 Git，请检查 Git 是否已安装及仓库路径") from None
    if result.returncode and not allow_failure:
        detail = _diagnostic(result.stderr or result.stdout)
        raise ValueError(f"Git {args[0]} 失败" + (f"：{detail}" if detail else ""))
    return result


def _optional(root: Path, *args: str) -> str:
    result = _git(root, *args, allow_failure=True)
    return _text(result.stdout).strip() if result.returncode == 0 else ""


def _require_repo(root: Path) -> None:
    top = _optional(root, "rev-parse", "--show-toplevel")
    if not top or Path(top).resolve() != root.resolve():
        raise ValueError("当前目录尚未初始化为独立 Git 仓库")


def _branch(root: Path) -> str:
    return _optional(root, "symbolic-ref", "--quiet", "--short", "HEAD")


def _head(root: Path) -> str:
    return _optional(root, "rev-parse", "--verify", "HEAD")


def _remote(root: Path) -> str:
    return _optional(root, "remote", "get-url", "origin")


def _remote_head(root: Path, branch: str) -> str:
    return _optional(root, "rev-parse", "--verify", f"refs/remotes/origin/{branch}") if branch else ""


def _managed(path: str) -> bool:
    return path.startswith(("library/", "targets/"))


def _cache_path(path: str) -> bool:
    parts = PurePosixPath(path).parts
    if ("impeccable", ".runtime") in pairwise(parts):
        return True
    return any(
        part.casefold() in _CACHE_NAMES or part.casefold().endswith(_CACHE_SUFFIXES)
        for part in parts
    )


def _ignored_payloads(root: Path) -> list[str]:
    raw = _git(
        root,
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "-z",
        "--",
        *_MANAGED,
    ).stdout
    return [path for entry in raw.split(b"\0") if entry if not _cache_path(path := os.fsdecode(entry))]


def _fetch_origin(root: Path) -> None:
    # Explicit refs ensure the comparison uses current origin tips even when a
    # developer cloned a single branch or customized origin's fetch refspec.
    _git(
        root,
        "fetch",
        "--prune",
        "--no-tags",
        "--no-recurse-submodules",
        "origin",
        "+refs/heads/*:refs/remotes/origin/*",
        remote=True,
    )


def _changes(root: Path) -> list[tuple[str, str, str | None]]:
    raw = _git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all").stdout
    parts = raw.split(b"\0")
    result: list[tuple[str, str, str | None]] = []
    index = 0
    while index < len(parts) and parts[index]:
        entry = parts[index]
        change = _text(entry[:2])
        path = os.fsdecode(entry[3:])
        index += 1
        original = None
        if "R" in change or "C" in change:
            original = os.fsdecode(parts[index])
            index += 1
        if change == "??" and _managed(path) and _cache_path(path):
            continue
        result.append((change, path, original))
    return result


def _managed_change(change: tuple[str, str, str | None]) -> bool:
    _, path, original = change
    return _managed(path) and (original is None or _managed(original))


def _only_devices_dirty(root: Path, changes: list[tuple[str, str, str | None]]) -> bool:
    if not changes:
        return True
    for change, path, original in changes:
        if path != _DEVICES_PATH or original is not None:
            return False
        if any(flag in change for flag in ("U", "D", "R", "C")):
            return False
    devices_file = root / _DEVICES_PATH
    try:
        st = devices_file.lstat()
    except FileNotFoundError:
        return False
    return not stat.S_ISLNK(st.st_mode) and stat.S_ISREG(st.st_mode)


def _parse_devices_bytes(raw: bytes) -> dict[str, dict] | None:
    try:
        data = tomllib.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError):
        return None
    devices = data.get("devices", {})
    if not isinstance(devices, dict) or not all(
        isinstance(k, str) and isinstance(v, dict) for k, v in devices.items()
    ):
        return None
    return devices


def _write_devices_atomic(path: Path, devices: dict[str, dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        temp = Path(tmp.name)
        tomli_w.dump({"devices": devices}, tmp)
    try:
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def _counts(root: Path, local: str, remote: str) -> tuple[int, int]:
    if local and remote:
        ahead, behind = _text(
            _git(root, "rev-list", "--left-right", "--count", f"{local}...{remote}").stdout
        ).split()
        return int(ahead), int(behind)
    tip = local or remote
    count = int(_text(_git(root, "rev-list", "--count", tip).stdout)) if tip else 0
    return (count, 0) if local else (0, count)


def _commits(root: Path, local: str, remote: str) -> list[str]:
    if not local or local == remote:
        return []
    args = ["rev-list", local]
    if remote:
        args.append("^" + remote)
    return _text(_git(root, *args).stdout).splitlines()


def _validate_path(path: str) -> None:
    if _cache_path(path):
        raise ValueError(f"待发布数据包含缓存，请先通过 Git 忽略或移除：{path}")
    for part in PurePosixPath(path).parts:
        lowered = part.casefold()
        if (
            lowered in _PRIVATE_NAMES
            or (lowered.startswith(".env.") and lowered not in _ENV_TEMPLATES)
            or lowered.endswith(_PRIVATE_SUFFIXES)
        ):
            raise ValueError(f"待发布数据包含可能的凭证或私钥文件：{path}")


def _validate_tree_entry(path: str, mode: str) -> None:
    _validate_path(path)
    if mode not in ("100644", "100755"):
        raise ValueError(f"仓库资源必须使用普通文件，不能发布软链接或嵌套 Git 仓库：{path}")


def _validate_worktree_entry(root: Path, path: str) -> None:
    # Git on Windows may materialize links as ordinary files when core.symlinks
    # is disabled. Check the filesystem before staging as well as the Git mode.
    entry = root
    for part in PurePosixPath(path).parts:
        entry = entry / part
        try:
            info = entry.lstat()
        except FileNotFoundError:
            return  # Deletion.
        if stat.S_ISLNK(info.st_mode) or (
            getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
        ):
            raise ValueError(f"仓库资源必须使用普通文件，不能发布软链接或重解析点：{path}")
    _validate_path(path)


def _check_blobs(root: Path, objects: dict[str, str]) -> None:
    # Read the exact blobs that would be published, including earlier unpushed
    # revisions. Reports contain only paths, never the matched credential.
    if not objects:
        return
    ids = list(objects)
    for offset in range(0, len(ids), 24):
        batch = ids[offset : offset + 24]
        raw = _git(
            root, "cat-file", "--batch", input_data=("\n".join(batch) + "\n").encode("ascii")
        ).stdout
        cursor = 0
        for oid in batch:
            boundary = raw.find(b"\n", cursor)
            header = raw[cursor:boundary].split()
            if boundary < 0 or len(header) != 3 or header[:2] != [oid.encode("ascii"), b"blob"]:
                raise ValueError("Git 对象无法读取，请检查仓库完整性")
            size = int(header[2])
            start = boundary + 1
            end = start + size
            if end >= len(raw) or raw[end : end + 1] != b"\n":
                raise ValueError("Git 对象无法读取，请检查仓库完整性")
            if _SECRETS.search(raw, start, end):
                raise ValueError(f"待发布数据包含疑似凭证或私钥：{objects[oid]}")
            cursor = end + 1


def _commit_objects(root: Path, local: str, remote: str, *, inspect: bool) -> dict[str, str]:
    objects: dict[str, str] = {}
    for commit in _commits(root, local, remote):
        entries = _git(
            root,
            "diff-tree",
            "--root",
            "-r",
            "-m",
            "--no-abbrev",
            "--no-commit-id",
            "--no-renames",
            "--raw",
            "-z",
            commit,
        ).stdout.split(b"\0")
        for offset in range(0, len(entries) - 1, 2):
            header = entries[offset].split()
            path = os.fsdecode(entries[offset + 1])
            if not _managed(path):
                raise ValueError("待推送提交包含资源库之外的文件，请先通过 Git 单独完成程序代码的发布")
            new_mode = _text(header[1])
            if inspect and new_mode != "000000":
                _validate_tree_entry(path, new_mode)
                objects[_text(header[3])] = path
    return objects


def status(root: Path) -> dict:
    """Read the local checkout and its last fetched origin state."""
    state: dict = {
        "branch": "",
        "remote": "",
        "upstream": "",
        "head": "",
        "ahead": 0,
        "behind": 0,
        "changes": [],
        "other_changes": 0,
        "can_push": False,
        "can_pull": False,
        "message": "",
    }
    try:
        _require_repo(root)
    except ValueError as exc:
        state["message"] = str(exc)
        return state

    branch = _branch(root)
    local = _head(root)
    remote = _remote(root)
    remote_tip = _remote_head(root, branch)
    changes = _changes(root)
    managed = [entry for entry in changes if _managed_change(entry)]
    pullable = _only_devices_dirty(root, changes)
    ahead, behind = _counts(root, local, remote_tip)
    state.update(
        branch=branch,
        remote=_safe_url(remote),
        upstream=_optional(root, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"),
        head=local[:7],
        ahead=ahead,
        behind=behind,
        changes=[{"path": path, "status": change} for change, path, _ in managed],
        other_changes=len(changes) - len(managed),
        can_pull=bool(branch and remote and pullable and not ahead),
    )
    if not branch or not remote:
        state["message"] = "请切换至本地分支并配置 origin 远端"
    elif state["other_changes"]:
        state["message"] = "工作区存在资源库之外的变更，请先通过 Git 处理"
    elif behind:
        state["message"] = "远端包含新提交，请先拉取或解决分叉"
    else:
        try:
            ignored = _ignored_payloads(root)
            if ignored:
                raise ValueError(f"资源文件被 Git 忽略，请检查忽略规则：{ignored[0]}")
            _commit_objects(root, local, remote_tip, inspect=False)
        except ValueError as exc:
            state["message"] = str(exc)
        else:
            state["can_push"] = bool(managed or ahead)
            state["message"] = "本地状态已读取，远端状态以上次 fetch 为准"
    if branch and remote and pullable and not remote_tip:
        # A new checkout may have no remote-tracking branch until fetch.
        state["can_pull"] = True
    return state


def _require_branch_remote(root: Path) -> str:
    _require_repo(root)
    branch = _branch(root)
    if not branch or not _remote(root):
        raise ValueError("请切换至本地分支并配置 origin 远端")
    return branch


def fetch(root: Path) -> dict:
    _require_branch_remote(root)
    _fetch_origin(root)
    return status(root)


def pull(root: Path) -> dict:
    branch = _require_branch_remote(root)
    changes = _changes(root)
    devices_file = root / _DEVICES_PATH
    saved_bytes: bytes | None = None
    local_devices: dict[str, dict] | None = None
    head_devices: dict[str, dict] = {}
    in_head = False

    if changes:
        if not _only_devices_dirty(root, changes):
            raise ValueError("工作区存在未提交的变更，请先处理后拉取")
        saved_bytes = devices_file.read_bytes()
        local_devices = _parse_devices_bytes(saved_bytes)
        if local_devices is None:
            raise ValueError("工作区存在未提交的变更，请先处理后拉取")
        head_cat = _git(root, "show", f"HEAD:{_DEVICES_PATH}", allow_failure=True)
        if head_cat.returncode == 0:
            in_head = True
            head_devices = _parse_devices_bytes(head_cat.stdout) or {}

    _fetch_origin(root)
    after_fetch_changes = _changes(root)
    if branch != _branch(root) or (
        saved_bytes is None and after_fetch_changes
    ) or (
        saved_bytes is not None
        and (
            not _only_devices_dirty(root, after_fetch_changes)
            or devices_file.read_bytes() != saved_bytes
        )
    ):
        raise ValueError("拉取期间工作区已变化，请重新操作")

    tip = _remote_head(root, branch)
    if not tip:
        raise ValueError(f"origin 中不存在分支 {branch}")

    if saved_bytes is not None and local_devices is not None:
        cleaned = False
        try:
            if in_head:
                _git(root, "checkout", "HEAD", "--", _DEVICES_PATH)
            else:
                _git(
                    root,
                    "rm",
                    "--cached",
                    "-f",
                    "--ignore-unmatch",
                    "--",
                    _DEVICES_PATH,
                    allow_failure=True,
                )
                devices_file.unlink(missing_ok=True)
            cleaned = True
            if _changes(root):
                raise ValueError("拉取期间工作区已变化，请重新操作")
            _git(root, "merge", "--ff-only", tip)
        except BaseException:
            if cleaned:
                devices_file.parent.mkdir(parents=True, exist_ok=True)
                devices_file.write_bytes(saved_bytes)
            raise

        pulled_devices = (
            _parse_devices_bytes(devices_file.read_bytes()) if devices_file.is_file() else None
        ) or {}
        locally_upserted = {
            k: v for k, v in local_devices.items() if head_devices.get(k) != v
        }
        locally_deleted = set(head_devices) - set(local_devices)
        merged_devices = dict(pulled_devices)
        for k in locally_deleted:
            if pulled_devices.get(k) == head_devices.get(k):
                merged_devices.pop(k, None)
        for k, v in locally_upserted.items():
            merged_devices[k] = v
        if merged_devices != pulled_devices:
            _write_devices_atomic(devices_file, merged_devices)
    else:
        _git(root, "merge", "--ff-only", tip)
    return status(root)


def _staged_objects(root: Path) -> dict[str, str]:
    objects: dict[str, str] = {}
    raw = _git(
        root,
        "diff",
        "--cached",
        "--raw",
        "--no-abbrev",
        "--no-renames",
        "-z",
    ).stdout.split(b"\0")
    for offset in range(0, len(raw) - 1, 2):
        header = raw[offset].split()
        path = os.fsdecode(raw[offset + 1])
        if not _managed(path):
            raise ValueError("暂存区存在资源库之外的文件，请先通过 Git 处理")
        new_mode = _text(header[1])
        if new_mode != "000000":
            _validate_tree_entry(path, new_mode)
            objects[_text(header[3])] = path
    return objects


def publish(root: Path, message: str) -> dict:
    branch = _require_branch_remote(root)
    if not isinstance(message, str) or not message.strip() or "\0" in message:
        raise ValueError("请填写有效的提交说明")
    push_urls = _optional(root, "remote", "get-url", "--push", "--all", "origin").splitlines()
    if push_urls != [_remote(root)]:
        raise ValueError("origin 的读取与推送地址不同，无法验证待推送历史，请通过 Git 处理")
    if any(not _managed_change(change) for change in _changes(root)):
        raise ValueError("工作区存在资源库之外的变更，请先通过 Git 处理")

    _fetch_origin(root)
    remote_tip = _remote_head(root, branch)
    local = _head(root)
    if _counts(root, local, remote_tip)[1]:
        raise ValueError("远端包含新提交，请先拉取或解决分叉")
    committed = _commit_objects(root, local, remote_tip, inspect=True)
    _check_blobs(root, committed)

    changes = _changes(root)
    if _branch(root) != branch or any(not _managed_change(change) for change in changes):
        raise ValueError("发布期间工作区已变化，请重新检查")
    if any(change[:1] == "U" or "U" in change or change in ("AA", "DD") for change, _, _ in changes):
        raise ValueError("工作区存在合并冲突，请先解决")
    ignored = _ignored_payloads(root)
    if ignored:
        raise ValueError(f"资源文件被 Git 忽略，请检查忽略规则：{ignored[0]}")
    if changes:
        for _, path, _ in changes:
            _validate_worktree_entry(root, path)
        unstaged = {path for change, path, _ in changes if change[1] != " "}
        paths = {path for _, path, _ in changes} | {old for _, _, old in changes if old}
        if unstaged:
            _git(
                root,
                "add",
                "--all",
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
                input_data=b"".join(os.fsencode(path) + b"\0" for path in sorted(unstaged)),
            )
        _check_blobs(root, _staged_objects(root))
        staged = _git(root, "diff", "--cached", "--quiet", allow_failure=True)
        if staged.returncode == 1:
            _git(
                root,
                "commit",
                "--only",
                "-m",
                message.strip(),
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
                input_data=b"".join(os.fsencode(path) + b"\0" for path in sorted(paths)),
            )
        elif staged.returncode:
            raise ValueError("无法检查 Git 暂存区")

    local = _head(root)
    _check_blobs(root, _commit_objects(root, local, remote_tip, inspect=True))
    if _branch(root) != branch:
        raise ValueError("发布期间分支已变化，请重新检查")
    if local and local != remote_tip:
        _git(
            root,
            "push",
            "--no-follow-tags",
            "--recurse-submodules=no",
            "origin",
            f"{local}:refs/heads/{branch}",
            remote=True,
        )
        cached = _remote_head(root, branch)
        if cached == remote_tip and cached != local:
            _git(root, "update-ref", f"refs/remotes/origin/{branch}", local, cached)
        if _remote_head(root, branch):
            _git(
                root, "branch", "--set-upstream-to", f"origin/{branch}", "--", branch, allow_failure=True
            )
    return status(root)
