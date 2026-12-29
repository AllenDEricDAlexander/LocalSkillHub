"""Shared resource assignments and machine-specific paths."""

from __future__ import annotations

import os
import re
import stat
import tempfile
import tomllib
from datetime import UTC, datetime
from pathlib import Path, PureWindowsPath

import tomli_w

from .device_id import detect_device, normalize_mac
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


_SKIP_SCAN_DIRS = {
    "node_modules",
    "venv",
    "__pycache__",
    "dist",
    "build",
    "target",
    "vendor",
    "library",
}


def _now_iso() -> str:
    return datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _safe_resolve(value: str) -> Path | None:
    try:
        return Path(value).expanduser().resolve()
    except (OSError, RuntimeError, ValueError):
        return None


def _clean_str_map(raw: object, *, allowed_keys: set[str] | None = None) -> dict[str, str]:
    if not isinstance(raw, dict):
        return {}
    result: dict[str, str] = {}
    for key, val in raw.items():
        if not isinstance(key, str) or not key.strip() or not isinstance(val, str):
            continue
        if allowed_keys is not None and key not in allowed_keys:
            continue
        cleaned = val.strip()
        if cleaned and "\0" not in cleaned and not any(ord(ch) < 32 for ch in cleaned):
            result[key.strip()] = cleaned
    return result


def _remote_path_hints(raw_path: str) -> tuple[str | None, str | None]:
    norm = raw_path.strip().replace("\\", "/").rstrip("/")
    parts = [seg for seg in norm.split("/") if seg and not seg.endswith(":")]
    if not parts:
        return None, None
    base = parts[-1].lower()
    rel2 = f"{parts[-2]}/{parts[-1]}".lower() if len(parts) >= 2 else None
    return base, rel2


class Config:
    def __init__(self, root: Path, home: Path | None = None):
        self.root = root.resolve()
        self.local = self.root / ".local"
        self.device = self.local / "device.toml"
        self.shared = self.root / "targets"
        self.projects = self.shared / "projects"
        self.devices_file = self.shared / "devices.toml"
        self._isolated_home = home
        self.home = home or Path.home()
        self.defaults = default_homes(self.home, use_env=home is None)

    def ensure_safe(self):
        for path in (
            self.local,
            self.shared,
            self.projects,
            self.devices_file,
            self.local / "state.sqlite",
        ):
            if is_link(path):
                raise ValueError(f"拒绝使用链接目录或文件：{path}")

    def detect(self) -> dict:
        return detect_device(self._isolated_home)

    def _read_devices_map(self) -> dict[str, dict]:
        self.ensure_safe()
        data = read_toml(self.devices_file, {})
        raw_devices = data.get("devices", {})
        if not isinstance(raw_devices, dict):
            raise ValueError("devices.toml 格式无效：devices 应为表结构")  # noqa: TRY004
        tool_set = set(TOOLS)
        parsed: dict[str, dict] = {}
        for dev_id, entry in raw_devices.items():
            if not isinstance(dev_id, str) or not dev_id.strip() or not isinstance(entry, dict):
                continue
            key = dev_id.strip()
            raw_mac = str(entry.get("mac", "")).strip()
            primary_mac = normalize_mac(raw_mac) or normalize_mac(key) or (raw_mac or key)
            raw_macs = entry.get("macs", [])
            mac_list: list[str] = []
            for candidate in [primary_mac, *(raw_macs if isinstance(raw_macs, list) else [])]:
                if (
                    isinstance(candidate, str)
                    and (nm := normalize_mac(candidate))
                    and nm not in mac_list
                ):
                    mac_list.append(nm)
            if not mac_list and primary_mac:
                mac_list = [primary_mac]
            name = str(entry.get("name", "")).strip() or key
            platform = str(entry.get("platform", "")).strip() or "Unknown"
            updated_at = str(entry.get("updated_at", "")).strip()
            parsed[key] = {
                "id": key,
                "name": name,
                "mac": primary_mac,
                "macs": mac_list,
                "platform": platform,
                "updated_at": updated_at,
                "projects": _clean_str_map(entry.get("projects")),
                "tools": _clean_str_map(entry.get("tools"), allowed_keys=tool_set),
                "project_dirs": _clean_str_map(entry.get("project_dirs"), allowed_keys=tool_set),
            }
        return parsed

    def find_device_entry(
        self,
        devices_map: dict[str, dict] | None = None,
        detected: dict | None = None,
    ) -> tuple[str | None, dict | None]:
        entries = self._read_devices_map() if devices_map is None else devices_map
        info = self.detect() if detected is None else detected
        my_macs = {
            nm
            for raw in [info.get("id", ""), info.get("mac", ""), *info.get("macs", ())]
            if isinstance(raw, str) and (nm := normalize_mac(raw))
        }
        if info["id"] in entries:
            return info["id"], entries[info["id"]]
        for dev_id, entry in entries.items():
            entry_macs = {
                nm
                for raw in [dev_id, entry.get("mac", ""), *entry.get("macs", ())]
                if isinstance(raw, str) and (nm := normalize_mac(raw))
            }
            if entry_macs & my_macs:
                return dev_id, entry
        return None, None

    def _legacy_local_machine(self) -> dict:
        raw = read_toml(self.device, {})
        tool_set = set(TOOLS)
        return {
            "projects": _clean_str_map(raw.get("projects")),
            "tools": _clean_str_map(raw.get("tools"), allowed_keys=tool_set),
            "project_dirs": _clean_str_map(raw.get("project_dirs"), allowed_keys=tool_set),
        }

    def machine(self) -> dict:
        self.ensure_safe()
        devices_map = self._read_devices_map()
        _, synced = self.find_device_entry(devices_map)
        if synced is not None:
            return {
                "projects": dict(synced["projects"]),
                "tools": dict(synced["tools"]),
                "project_dirs": dict(synced["project_dirs"]),
            }
        return self._legacy_local_machine()

    def _build_current_profile(
        self,
        devices_map: dict[str, dict],
        detected: dict,
    ) -> tuple[str, dict]:
        matched_key, synced = self.find_device_entry(devices_map, detected)
        if synced is not None and matched_key is not None:
            merged_macs = list(
                dict.fromkeys([*synced.get("macs", ()), *detected.get("macs", ())])
            )
            primary_mac = synced.get("mac") or detected["mac"]
            if (nm := normalize_mac(primary_mac)) and nm not in merged_macs:
                merged_macs.insert(0, nm)
            profile = {
                "id": matched_key,
                "name": synced["name"] or detected["name"],
                "mac": primary_mac,
                "macs": merged_macs or list(detected["macs"]),
                "platform": detected["platform"],
                "projects": dict(synced["projects"]),
                "tools": dict(synced["tools"]),
                "project_dirs": dict(synced["project_dirs"]),
                "updated_at": synced.get("updated_at", ""),
                "is_current": True,
            }
            return matched_key, profile

        legacy = self._legacy_local_machine()
        dev_id = detected["id"]
        profile = {
            "id": dev_id,
            "name": detected["name"],
            "mac": detected["mac"],
            "macs": list(detected["macs"]),
            "platform": detected["platform"],
            "projects": dict(legacy["projects"]),
            "tools": dict(legacy["tools"]),
            "project_dirs": dict(legacy["project_dirs"]),
            "updated_at": "",
            "is_current": True,
        }
        return dev_id, profile

    def current_device(self) -> dict:
        devices_map = self._read_devices_map()
        detected = self.detect()
        _, profile = self._build_current_profile(devices_map, detected)
        return profile

    def devices(self) -> list[dict]:
        devices_map = self._read_devices_map()
        detected = self.detect()
        current_key, current = self._build_current_profile(devices_map, detected)
        others = [
            {
                "id": dev_id,
                "name": entry["name"],
                "mac": entry["mac"],
                "macs": list(entry["macs"]),
                "platform": entry["platform"],
                "projects": dict(entry["projects"]),
                "tools": dict(entry["tools"]),
                "project_dirs": dict(entry["project_dirs"]),
                "updated_at": entry.get("updated_at", ""),
                "is_current": False,
            }
            for dev_id, entry in devices_map.items()
            if dev_id != current_key
        ]
        return [current, *others]

    def _write_devices_and_local(
        self,
        devices_map: dict[str, dict],
        current_profile: dict | None = None,
    ) -> None:
        serialized: dict[str, dict] = {}
        for dev_id, entry in devices_map.items():
            record: dict = {
                "name": entry["name"],
                "mac": entry["mac"],
                "macs": list(entry["macs"]),
                "platform": entry["platform"],
                "updated_at": entry.get("updated_at") or _now_iso(),
                "projects": dict(entry.get("projects", {})),
            }
            if entry.get("tools"):
                record["tools"] = dict(entry["tools"])
            if entry.get("project_dirs"):
                record["project_dirs"] = dict(entry["project_dirs"])
            serialized[dev_id] = record
        write_toml(self.devices_file, {"devices": serialized})

        if current_profile is not None:
            local_payload: dict = {"projects": dict(current_profile.get("projects", {}))}
            if current_profile.get("tools"):
                local_payload["tools"] = dict(current_profile["tools"])
            if current_profile.get("project_dirs"):
                local_payload["project_dirs"] = dict(current_profile["project_dirs"])
            write_toml(self.device, local_payload)

    def homes(self) -> dict[str, Path]:
        override = self.machine().get("tools", {})
        # A CLI may have an inaccessible default directory on this device, and a
        # synced override path could be invalid on the current OS. Skip invalid
        # overrides safely so reading workspace() never crashes.
        valid_overrides: dict[str, Path] = {}
        for key, val in override.items():
            if key not in TOOLS or not isinstance(val, str):
                continue
            try:
                candidate = local_path(val)
                resolved = candidate.resolve()
                if resolved == Path(resolved.anchor) or any(
                    resolved.is_relative_to(self.root / name)
                    for name in ("library", ".git", ".local")
                ):
                    continue
                valid_overrides[key] = candidate
            except (ValueError, OSError):
                continue
        return {
            **{
                tool: path
                for tool, path in self.defaults.items()
                if path.is_absolute() and ".." not in path.parts and path != Path(path.anchor)
            },
            **valid_overrides,
        }

    def project_dirs(self) -> dict[str, str]:
        overrides = self.machine().get("project_dirs", {})
        result: dict[str, str] = {}
        for key in TOOLS:
            if key in overrides:
                try:
                    result[key] = project_skill_dir(overrides[key])
                    continue
                except ValueError:
                    pass
            result[key] = project_skill_dir(PROJECT_DIRS.get(key, ""))
        return result

    def set_homes(
        self, values: dict[str, str], project_dirs: dict[str, str] | None = None
    ) -> None:
        if not set(values).issubset(TOOLS) or not set(project_dirs or {}).issubset(TOOLS):
            raise ValueError("本机设置包含未知工具")
        devices_map = self._read_devices_map()
        detected = self.detect()
        current_key, current = self._build_current_profile(devices_map, detected)

        paths = dict(current["tools"])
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

        directories = dict(current["project_dirs"])
        if project_dirs is not None:
            for tool, value in project_dirs.items():
                path = project_skill_dir(value)
                if path:
                    directories[tool] = path
                else:
                    directories.pop(tool, None)

        current["tools"] = paths
        current["project_dirs"] = directories
        current["updated_at"] = _now_iso()
        devices_map[current_key] = current
        self._write_devices_and_local(devices_map, current)

    def filename(self, key: str) -> Path:
        self.ensure_safe()
        return (
            self.shared / "global.toml"
            if key == "global"
            else self.projects / f"{project_id(key)}.toml"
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
            effective = (
                resolve_assignments(direct, groups, assets) if assets is not None else direct
            )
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

        devices_map = self._read_devices_map()
        detected = self.detect()
        current_key, current = self._build_current_profile(devices_map, detected)
        mapping = dict(current["projects"])
        if path:
            folder = local_path(path, existing=True).resolve()
            if folder == Path(folder.anchor) or folder.is_relative_to(self.root / "library"):
                raise ValueError("项目目录不能是文件系统根目录或资源库")
            if any(
                t["id"] != key and t["path"] and _safe_resolve(t["path"]) == folder
                for t in projects
            ):
                raise ValueError("此路径已绑定其他项目")
            mapping[key] = str(folder)
        else:
            mapping.pop(key, None)

        data = (
            {"assignments": _stored_assignments(assignment_data({}))}
            if create
            else read_toml(file)
        )
        if data.get("name") != name.strip():
            write_toml(
                file, {"name": name.strip(), **{k: v for k, v in data.items() if k != "name"}}
            )

        current["projects"] = mapping
        current["updated_at"] = _now_iso()
        devices_map[current_key] = current
        self._write_devices_and_local(devices_map, current)

    def delete_project(self, key: str) -> None:
        file = self.filename(project_id(key))
        data = read_toml(file)
        if any(assignment_data(data.get("assignments")).values()) or any(
            group_assignment_data(data.get("group_assignments")).values()
        ):
            raise ValueError("请先取消项目的所有资源分配")

        now = _now_iso()
        devices_map = self._read_devices_map()
        detected = self.detect()
        current_key, current = self._build_current_profile(devices_map, detected)
        current["projects"].pop(key, None)
        current["updated_at"] = now
        for entry in devices_map.values():
            if key in entry["projects"]:
                entry["projects"].pop(key, None)
                entry["updated_at"] = now
        devices_map[current_key] = current
        self._write_devices_and_local(devices_map, current)
        file.unlink()

    def save_device(
        self,
        device_id: str | None = None,
        name: str | None = None,
        projects: dict[str, str] | None = None,
    ) -> tuple[dict, bool]:
        devices_map = self._read_devices_map()
        detected = self.detect()
        current_key, current = self._build_current_profile(devices_map, detected)
        current_macs = {
            nm
            for raw in [current_key, current["mac"], *current["macs"]]
            if (nm := normalize_mac(raw))
        }

        requested_id = device_id.strip() if isinstance(device_id, str) else ""
        requested_mac = normalize_mac(requested_id) if requested_id else None
        is_current = (
            not requested_id
            or requested_id == current_key
            or (requested_mac is not None and requested_mac in current_macs)
        )

        if is_current:
            target_key = current_key
            entry = dict(current)
        else:
            matched_other = requested_id if requested_id in devices_map else None
            if matched_other is None and requested_mac is not None:
                for dev_id, candidate in devices_map.items():
                    if dev_id == current_key:
                        continue
                    cand_macs = {
                        nm
                        for raw in [dev_id, candidate["mac"], *candidate["macs"]]
                        if (nm := normalize_mac(raw))
                    }
                    if requested_mac in cand_macs:
                        matched_other = dev_id
                        break
            if matched_other is not None:
                target_key = matched_other
                entry = {**devices_map[target_key], "is_current": False}
            elif requested_mac is not None:
                target_key = requested_mac
                entry = {
                    "id": target_key,
                    "name": requested_mac,
                    "mac": requested_mac,
                    "macs": [requested_mac],
                    "platform": "Unknown",
                    "projects": {},
                    "tools": {},
                    "project_dirs": {},
                    "updated_at": "",
                    "is_current": False,
                }
            else:
                raise ValueError(f"未找到设备记录：{requested_id}")

        if name is not None:
            clean_name = name.strip()
            if not (1 <= len(clean_name) <= 64) or any(ord(ch) < 32 for ch in clean_name):
                raise ValueError("设备名称长度需为 1–64 个字符")
            entry["name"] = clean_name

        known_projects = {
            t["id"] for t in self.targets(shared_only=True) if t["id"] != "global"
        }
        next_projects = {
            k: v for k, v in entry.get("projects", {}).items() if k in known_projects
        }
        if projects is not None:
            if not isinstance(projects, dict):
                raise ValueError("项目路径配置格式无效")
            for pid, raw_path in projects.items():
                if pid not in known_projects:
                    raise ValueError(f"项目不存在：{pid}")
                if not isinstance(raw_path, str) or "\0" in raw_path:
                    raise ValueError("项目路径格式无效")
                stripped = raw_path.strip()
                if not stripped:
                    next_projects.pop(pid, None)
                    continue
                if any(ord(ch) < 32 for ch in stripped):
                    raise ValueError("项目路径包含无效字符")
                if is_current:
                    folder = local_path(stripped, existing=True).resolve()
                    if folder == Path(folder.anchor) or folder.is_relative_to(
                        self.root / "library"
                    ):
                        raise ValueError("项目目录不能是文件系统根目录或资源库")
                    next_projects[pid] = str(folder)
                else:
                    next_projects[pid] = stripped

            if is_current:
                seen_folders: dict[Path, str] = {}
                for pid, bound in next_projects.items():
                    resolved = _safe_resolve(bound)
                    if resolved is None:
                        continue
                    if resolved in seen_folders:
                        raise ValueError("此路径已绑定其他项目")
                    seen_folders[resolved] = pid
            else:
                seen_raw: set[str] = set()
                for bound in next_projects.values():
                    norm_bound = bound.rstrip("/\\") or bound
                    if norm_bound in seen_raw:
                        raise ValueError("此路径已绑定其他项目")
                    seen_raw.add(norm_bound)

        now = _now_iso()
        entry["projects"] = next_projects
        entry["updated_at"] = now
        entry["is_current"] = is_current

        if is_current:
            devices_map[target_key] = entry
            self._write_devices_and_local(devices_map, entry)
        else:
            if current_key not in devices_map:
                current["updated_at"] = now
                devices_map[current_key] = current
            devices_map[target_key] = entry
            self._write_devices_and_local(devices_map, current)
        return entry, is_current

    def remove_device(self, device_id: str) -> str:
        target_id = device_id.strip()
        if not target_id:
            raise ValueError("请指定要移除的设备 ID")
        devices_map = self._read_devices_map()
        detected = self.detect()
        current_key, current = self._build_current_profile(devices_map, detected)
        current_macs = {
            nm
            for raw in [current_key, current["mac"], *current["macs"]]
            if (nm := normalize_mac(raw))
        }
        target_mac = normalize_mac(target_id)
        if (
            target_id == current_key
            or (target_mac is not None and target_mac in current_macs)
        ):
            raise ValueError("不能移除当前正在使用的本机设备记录")
        if target_id not in devices_map:
            raise ValueError(f"未找到设备记录：{target_id}")

        devices_map.pop(target_id)
        if current_key not in devices_map:
            current["updated_at"] = _now_iso()
        devices_map[current_key] = current
        self._write_devices_and_local(devices_map, current)
        return target_id

    def scan_device_projects(self, parent_dir: str) -> dict[str, str]:
        parent = local_path(parent_dir, existing=True).resolve()
        if parent == Path(parent.anchor) or parent.is_relative_to(self.root / "library"):
            raise ValueError("扫描父目录不能是文件系统根目录或资源库")

        devices_map = self._read_devices_map()
        detected = self.detect()
        current_key, current = self._build_current_profile(devices_map, detected)
        defined = [t for t in self.targets(shared_only=True) if t["id"] != "global"]

        # Collect candidate directories under parent (depth 1 and depth 2).
        candidates: list[tuple[int, str, str, Path]] = []
        library_root = (self.root / "library").resolve()

        def _valid_scan_dir(entry: Path) -> Path | None:
            name = entry.name
            if name.startswith(".") or name.casefold() in _SKIP_SCAN_DIRS or is_link(entry):
                return None
            try:
                if not entry.is_dir():
                    return None
                resolved = entry.resolve()
            except OSError:
                return None
            if resolved == self.root or resolved.is_relative_to(library_root):
                return None
            return resolved

        try:
            level1_entries = sorted(parent.iterdir(), key=lambda p: p.name.casefold())
        except OSError as exc:
            raise ValueError(f"无法读取目录：{parent}") from exc

        for child in level1_entries:
            resolved1 = _valid_scan_dir(child)
            if resolved1 is None:
                continue
            base1 = child.name.lower()
            candidates.append((1, base1, base1, resolved1))
            try:
                level2_entries = sorted(child.iterdir(), key=lambda p: p.name.casefold())
            except OSError:
                continue
            for sub in level2_entries:
                resolved2 = _valid_scan_dir(sub)
                if resolved2 is None:
                    continue
                base2 = sub.name.lower()
                rel2 = f"{base1}/{base2}"
                candidates.append((2, base2, rel2, resolved2))

        known_ids = {t["id"] for t in defined}
        next_projects = {
            pid: path for pid, path in current["projects"].items() if pid in known_ids
        }
        used_folders: set[Path] = set()
        unbound_targets: list[dict] = []

        for target in defined:
            pid = target["id"]
            existing = next_projects.get(pid)
            if existing:
                try:
                    valid_existing = local_path(existing, existing=True).resolve()
                    if valid_existing != Path(
                        valid_existing.anchor
                    ) and not valid_existing.is_relative_to(library_root):
                        used_folders.add(valid_existing)
                        continue
                except (ValueError, OSError):
                    pass
            unbound_targets.append(target)

        # Gather folder basenames and 2-segment relative paths from other synced devices.
        other_bases: dict[str, set[str]] = {t["id"]: set() for t in unbound_targets}
        other_rel2s: dict[str, set[str]] = {t["id"]: set() for t in unbound_targets}
        for dev_id, entry in devices_map.items():
            if dev_id == current_key:
                continue
            for pid, other_path in entry.get("projects", {}).items():
                if pid in other_bases:
                    base_hint, rel2_hint = _remote_path_hints(other_path)
                    if base_hint:
                        other_bases[pid].add(base_hint)
                    if rel2_hint:
                        other_rel2s[pid].add(rel2_hint)

        proposed: dict[str, Path] = {}
        folder_claims: dict[Path, list[str]] = {}

        for target in unbound_targets:
            pid = target["id"]
            names = {pid.lower(), target["name"].strip().lower()} | other_bases[pid]
            rel2_hints = other_rel2s[pid]

            available = [c for c in candidates if c[3] not in used_folders]
            tier1 = (
                [c[3] for c in available if c[0] == 2 and c[2] in rel2_hints]
                if rel2_hints
                else []
            )
            tier2 = [c[3] for c in available if c[0] == 1 and c[1] in names]
            tier3 = [c[3] for c in available if c[0] == 2 and c[1] in names]

            winner: Path | None = None
            for tier in (tier1, tier2, tier3):
                unique_paths = list(dict.fromkeys(tier))
                if len(unique_paths) == 1:
                    winner = unique_paths[0]
                    break
                if len(unique_paths) > 1:
                    break
            if winner is not None:
                proposed[pid] = winner
                folder_claims.setdefault(winner, []).append(pid)

        matched: dict[str, str] = {}
        for pid, folder in proposed.items():
            if len(folder_claims.get(folder, ())) == 1:
                path_str = str(folder)
                next_projects[pid] = path_str
                matched[pid] = path_str

        current["projects"] = next_projects
        current["updated_at"] = _now_iso()
        devices_map[current_key] = current
        self._write_devices_and_local(devices_map, current)
        return matched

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
