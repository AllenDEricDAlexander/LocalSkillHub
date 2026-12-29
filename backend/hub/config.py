"""Shared resource assignments and machine-specific paths."""

from __future__ import annotations

import os
import re
import stat
import tempfile
import tomllib
from pathlib import Path, PureWindowsPath

import tomli_w

from .tool_profiles import LABELS, PROJECT_DIRS, TOOLS, default_homes

ID_RE = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}")
RESERVED = re.compile(r"(?:con|prn|aux|nul|(?:com|lpt)[0-9])(?:\..*)?", re.IGNORECASE)
PRIVATE_DIRECTORIES = {
    ".git",
    ".svn",
    ".hg",
    ".local",
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".credentials",
}


def project_id(value: str) -> str:
    if (
        not ID_RE.fullmatch(value)
        or value.endswith(".")
        or RESERVED.fullmatch(value)
        or value.lower() == "global"
    ):
        raise ValueError("项目 ID 请使用 1–64 位字母、数字、点、下划线或短横线，避免系统保留名称")
    return value


def is_link(path: Path) -> bool:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def local_path(value: str, *, existing: bool = False) -> Path:
    if not isinstance(value, str) or not value.strip() or "\0" in value:
        raise ValueError("请输入目录路径")
    path = Path(value.strip()).expanduser()
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError("请使用绝对路径或以 ~/ 开头的路径")
    if is_link(path):
        raise ValueError("请直接填写真实目录，不能使用符号链接或目录联接")
    if existing and not path.is_dir():
        raise ValueError(f"目录不存在：{path}")
    if path.exists() and not path.is_dir():
        raise ValueError("路径必须是目录")
    return path


def assignment_data(data: dict) -> dict[str, list[str]]:
    if not isinstance(data, dict) or not set(data).issubset(TOOLS):
        raise ValueError("分配清单包含未知工具")
    result = {tool: [] for tool in TOOLS}
    for tool, ids in data.items():
        if not isinstance(ids, list) or not all(isinstance(key, str) for key in ids):
            raise ValueError("分配清单应为资源 ID 列表")
        for key in ids:
            kind, _, slug = key.partition("/")
            if kind not in ("skill", "subagent") or not ID_RE.fullmatch(slug) or slug.endswith("."):
                raise ValueError(f"资源 ID 无效：{key}")
            if kind == "subagent" and tool != "codex":
                raise ValueError(f"{LABELS[tool]} 不支持 Codex Subagent TOML")
        result[tool] = sorted(set(ids))
    return result


def _stored_assignments(assignments: dict[str, list[str]]) -> dict[str, list[str]]:
    return {tool: ids for tool, ids in assignments.items() if ids or tool in ("codex", "claude")}


GROUP_PREFIXES = ("github:", "skillhub:", "local-group:", "local:", "category:")


def normalize_group_key(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("分组标识必须为字符串")  # noqa: TRY004 - invalid configuration
    text = value.strip()
    prefix = next((p for p in GROUP_PREFIXES if text.startswith(p)), None)
    if (
        prefix is None
        or len(text) > 260
        or any(ord(ch) < 32 for ch in text)
    ):
        raise ValueError(f"分组标识无效：{value}")
    rest = text[len(prefix) :].strip()
    if not rest:
        raise ValueError(f"分组标识无效：{value}")
    if prefix in ("github:", "skillhub:"):
        rest = rest.lower()
        if prefix == "github:" and (rest.count("/") != 1 or any(not part for part in rest.split("/"))):
            raise ValueError(f"GitHub 分组标识无效：{value}")
    return prefix + rest


def group_assignment_data(data: dict | None) -> dict[str, list[str]]:
    if data is None:
        return {tool: [] for tool in TOOLS}
    if not isinstance(data, dict) or not set(data).issubset(TOOLS):
        raise ValueError("分组订阅清单包含未知工具")
    result = {tool: [] for tool in TOOLS}
    for tool, keys in data.items():
        if not isinstance(keys, list) or not all(isinstance(key, str) for key in keys):
            raise ValueError("分组订阅清单应为分组标识列表")
        result[tool] = sorted({normalize_group_key(key) for key in keys})
    return result


def _stored_group_assignments(groups: dict[str, list[str]]) -> dict[str, list[str]]:
    return {tool: keys for tool, keys in groups.items() if keys}


def asset_group_keys(asset: dict) -> set[str]:
    category = asset.get("category") or "未分类"
    keys = {f"category:{category}"}
    upstream = asset.get("upstream")
    if upstream:
        keys.add(f"{upstream['provider']}:{upstream['repo'].lower()}")
    else:
        custom = (asset.get("group") or "").strip()
        if custom:
            keys.add(f"local-group:{custom}")
        else:
            keys.add(f"local:{category}")
    return keys


def resolve_assignments(
    direct: dict[str, list[str]],
    group_assignments: dict[str, list[str]],
    assets: list[dict],
) -> dict[str, list[str]]:
    if not any(group_assignments.values()):
        return {tool: list(ids) for tool, ids in direct.items()}
    asset_keys = [(asset, asset_group_keys(asset)) for asset in assets]
    resolved: dict[str, list[str]] = {}
    for tool in TOOLS:
        wanted_groups = set(group_assignments.get(tool, ()))
        expanded = set(direct.get(tool, ()))
        if wanted_groups:
            for asset, keys in asset_keys:
                if not (keys & wanted_groups):
                    continue
                if asset["kind"] == "subagent" and tool != "codex":
                    continue
                if tool == "claude" and asset["name"].lower() in {"synced", "anthropic-skills"}:
                    continue
                expanded.add(asset["id"])
        resolved[tool] = sorted(expanded)
    return resolved


def project_skill_dir(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("项目 Skill 目录必须为字符串")  # noqa: TRY004 - invalid user configuration
    path = value.strip().replace("\\", "/")
    if not path:
        return ""
    parts = path.split("/")
    if PureWindowsPath(path).drive or any(
        part in ("", ".", "..")
        or part.casefold() in PRIVATE_DIRECTORIES
        or part.endswith((".", " "))
        or RESERVED.fullmatch(part)
        or any(char in '<>:"|?*' or ord(char) < 32 for char in part)
        for part in parts
    ):
        raise ValueError("项目 Skill 目录必须为安全的相对路径，不能包含上级目录、盘符或敏感目录")
    return path


def read_toml(path: Path, default: dict | None = None) -> dict:
    if is_link(path):
        raise ValueError(f"配置不能是链接：{path.name}")
    if not path.exists() and default is not None:
        return default
    with path.open("rb") as file:
        return tomllib.load(file)


def write_toml(path: Path, data: dict) -> None:
    if is_link(path) or is_link(path.parent):
        raise ValueError("拒绝写入链接指向的配置")
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        temp = Path(tmp.name)
        tomli_w.dump(data, tmp)
    try:
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


class Config:
    def __init__(self, root: Path, home: Path | None = None):
        self.root = root.resolve()
        self.local = self.root / ".local"
        self.device = self.local / "device.toml"
        self.shared = self.root / "targets"
        self.projects = self.shared / "projects"
        self.home = home or Path.home()
        self.defaults = default_homes(self.home, use_env=home is None)

    def ensure_safe(self):
        for path in (self.local, self.shared, self.projects, self.local / "state.sqlite"):
            if is_link(path):
                raise ValueError(f"拒绝使用链接目录或文件：{path}")

    def machine(self) -> dict:
        self.ensure_safe()
        return read_toml(self.device, {})

    def homes(self) -> dict[str, Path]:
        override = self.machine().get("tools", {})
        # A CLI may have an inaccessible default directory on this device.
        # Listing the resource library need not access an unassigned CLI's
        # filesystem. The link planner validates each destination when used.
        return {
            **{
                tool: path
                for tool, path in self.defaults.items()
                if path.is_absolute() and ".." not in path.parts and path != Path(path.anchor)
            },
            **{key: local_path(val) for key, val in override.items() if key in TOOLS},
        }

    def project_dirs(self) -> dict[str, str]:
        overrides = self.machine().get("project_dirs", {})
        return {key: project_skill_dir(overrides.get(key, PROJECT_DIRS.get(key, ""))) for key in TOOLS}

    def set_homes(self, values: dict[str, str], project_dirs: dict[str, str] | None = None) -> None:
        if not set(values).issubset(TOOLS) or not set(project_dirs or {}).issubset(TOOLS):
            raise ValueError("本机设置包含未知工具")
        device = self.machine()
        paths = device.setdefault("tools", {})
        for tool, value in values.items():
            if value.strip() and Path(value.strip()).expanduser() != self.defaults.get(tool):
                paths[tool] = str(local_path(value))
            else:
                paths.pop(tool, None)
        for value in paths.values():
            path = local_path(value).resolve()
            if path == Path(path.anchor) or any(
                path.is_relative_to(self.root / name) for name in ("library", ".git", ".local")
            ):
                raise ValueError("不能将文件系统根目录、资源库或敏感目录作为工具配置目录")
        if project_dirs is not None:
            directories = device.setdefault("project_dirs", {})
            for tool, value in project_dirs.items():
                path = project_skill_dir(value)
                if path:
                    directories[tool] = path
                else:
                    directories.pop(tool, None)
        write_toml(self.device, device)

    def filename(self, key: str) -> Path:
        self.ensure_safe()
        return (
            self.shared / "global.toml" if key == "global" else self.projects / f"{project_id(key)}.toml"
        )

    def targets(
        self, *, shared_only: bool = False, assets: list[dict] | None = None
    ) -> list[dict]:
        self.ensure_safe()
        paths = {} if shared_only else self.machine().get("projects", {})
        result = []
        seen = {"global"}
        for path in [self.filename("global"), *sorted(self.projects.glob("*.toml"))]:
            key = path.stem
            if path.parent == self.projects:
                project_id(key)
                if key.lower() in seen:
                    raise ValueError(f"同名项目已存在：{key}")
                seen.add(key.lower())
            data = read_toml(path)
            name = "全局" if key == "global" else data.get("name", key)
            if not isinstance(name, str) or not name.strip():
                raise ValueError(f"{path.name} 缺少有效名称")
            direct = assignment_data(data.get("assignments"))
            groups = group_assignment_data(data.get("group_assignments"))
            effective = resolve_assignments(direct, groups, assets) if assets is not None else direct
            result.append(
                {
                    "id": key,
                    "name": name,
                    "path": paths.get(key) if key != "global" else None,
                    "assignments": effective,
                    "direct_assignments": direct,
                    "group_assignments": groups,
                }
            )
        return result

    def set_project(self, key: str, name: str, path: str | None, create: bool) -> None:
        file = self.filename(project_id(key))
        if not name.strip():
            raise ValueError("项目名称不能为空")
        projects = self.targets()
        if create and any(t["id"].lower() == key.lower() for t in projects):
            raise ValueError("项目 ID 已存在")
        if not create and key not in {t["id"] for t in projects}:
            raise ValueError("项目不存在")
        device = self.machine()
        mapping = device.setdefault("projects", {})
        if path:
            folder = local_path(path, existing=True).resolve()
            if folder == Path(folder.anchor) or folder.is_relative_to(self.root / "library"):
                raise ValueError("项目目录不能是文件系统根目录或资源库")
            if any(
                t["id"] != key and t["path"] and Path(t["path"]).resolve() == folder for t in projects
            ):
                raise ValueError("此路径已绑定其他项目")
            mapping[key] = str(folder)
        else:
            mapping.pop(key, None)
        data = {"assignments": _stored_assignments(assignment_data({}))} if create else read_toml(file)
        if data.get("name") != name.strip():
            write_toml(file, {"name": name.strip(), **{k: v for k, v in data.items() if k != "name"}})
        write_toml(self.device, device)

    def delete_project(self, key: str) -> None:
        file = self.filename(project_id(key))
        data = read_toml(file)
        if any(assignment_data(data.get("assignments")).values()) or any(
            group_assignment_data(data.get("group_assignments")).values()
        ):
            raise ValueError("请先取消项目的所有资源分配")
        device = self.machine()
        device.setdefault("projects", {}).pop(key, None)
        write_toml(self.device, device)
        file.unlink()

    def assign(
        self,
        key: str,
        assignments: dict,
        assets: list[dict],
        group_assignments: dict | None = None,
    ) -> None:
        file = self.filename(key)
        if key not in {t["id"] for t in self.targets()}:
            raise ValueError("作用域不存在")
        items = {a["id"]: a for a in assets}
        data = read_toml(file)
        existing_groups = group_assignment_data(data.get("group_assignments"))
        next_groups = (
            {
                **existing_groups,
                **{
                    tool: keys
                    for tool, keys in group_assignment_data(group_assignments).items()
                    if tool in group_assignments
                },
            }
            if group_assignments is not None
            else existing_groups
        )
        checked = {
            **assignment_data(data.get("assignments")),
            **{tool: ids for tool, ids in assignment_data(assignments).items() if tool in assignments},
        }
        for tool, ids in checked.items():
            for aid in ids:
                if aid not in items:
                    raise ValueError(f"未知资源：{aid}")
                if tool == "claude" and items[aid]["name"].lower() in {"synced", "anthropic-skills"}:
                    raise ValueError("这个名称是 Claude Code 的保留名称")
        # Strip explicit IDs that are already covered by an active group subscription for the same tool
        group_covered = resolve_assignments({tool: [] for tool in TOOLS}, next_groups, assets)
        cleaned_direct = {
            tool: [aid for aid in ids if aid not in set(group_covered[tool])]
            for tool, ids in checked.items()
        }
        updated = {
            **{k: v for k, v in data.items() if k not in ("assignments", "group_assignments")},
            "assignments": _stored_assignments(cleaned_direct),
        }
        stored_groups = _stored_group_assignments(next_groups)
        if stored_groups:
            updated["group_assignments"] = stored_groups
        write_toml(file, updated)
