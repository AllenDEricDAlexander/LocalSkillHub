pub mod device_id;
pub mod order;
pub mod tool_profiles;

use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use crate::catalog::{self, is_link, is_reserved_windows_name, Asset};
use self::device_id::{detect_device, normalize_mac, DetectedDevice};
use self::tool_profiles::{
    default_homes, default_project_dir, expand_tilde, is_valid_tool, label, user_home_dir, TOOLS,
};

static ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$").unwrap());

const PRIVATE_DIRECTORIES: &[&str] = &[
    ".git",
    ".svn",
    ".hg",
    ".local",
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".credentials",
];

const SKIP_SCAN_DIRS: &[&str] = &[
    "node_modules",
    "venv",
    "__pycache__",
    "dist",
    "build",
    "target",
    "vendor",
    "library",
];

const GROUP_PREFIXES: &[&str] = &["github:", "skillhub:", "local-group:", "local:", "category:"];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TargetInfo {
    pub id: String,
    pub name: String,
    pub path: Option<String>,
    pub assignments: BTreeMap<String, Vec<String>>,
    pub direct_assignments: BTreeMap<String, Vec<String>>,
    pub group_assignments: BTreeMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceProfile {
    pub id: String,
    pub name: String,
    pub mac: String,
    pub macs: Vec<String>,
    pub platform: String,
    pub projects: BTreeMap<String, String>,
    pub tools: BTreeMap<String, String>,
    pub project_dirs: BTreeMap<String, String>,
    pub updated_at: String,
    pub is_current: bool,
}

pub fn check_project_id(value: &str) -> Result<String, String> {
    let stem = value.split('.').next().unwrap_or("").to_uppercase();
    if !ID_RE.is_match(value)
        || value.ends_with('.')
        || is_reserved_windows_name(&stem)
        || value.eq_ignore_ascii_case("global")
    {
        return Err(
            "项目 ID 请使用 1–64 位字母、数字、点、下划线或短横线，避免系统保留名称".into(),
        );
    }
    Ok(value.to_string())
}

pub fn local_path(value: &str, home: &Path, existing: bool) -> Result<PathBuf, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("请输入目录路径".into());
    }
    let path = expand_tilde(trimmed, home);
    if !path.is_absolute() || catalog::has_parent_dir_component(&path) {
        return Err("请使用绝对路径或以 ~/ 开头的路径".into());
    }
    if is_link(&path) {
        return Err("请直接填写真实目录，不能使用符号链接或目录联接".into());
    }
    if existing && !path.is_dir() {
        return Err(format!("目录不存在：{}", path.display()));
    }
    if path.exists() && !path.is_dir() {
        return Err("路径必须是目录".into());
    }
    Ok(path)
}

pub fn project_skill_dir(value: &str) -> Result<String, String> {
    let path = value.trim().replace('\\', "/");
    if path.is_empty() {
        return Ok(String::new());
    }
    if path.contains(':') {
        return Err("项目 Skill 目录必须为安全的相对路径，不能包含上级目录、盘符或敏感目录".into());
    }
    for part in path.split('/') {
        let lower = part.to_lowercase();
        let stem = part.split('.').next().unwrap_or("").to_uppercase();
        if part.is_empty()
            || part == "."
            || part == ".."
            || PRIVATE_DIRECTORIES.contains(&lower.as_str())
            || part.ends_with('.')
            || part.ends_with(' ')
            || is_reserved_windows_name(&stem)
            || part
                .chars()
                .any(|c| (c as u32) < 32 || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        {
            return Err(
                "项目 Skill 目录必须为安全的相对路径，不能包含上级目录、盘符或敏感目录".into(),
            );
        }
    }
    Ok(path)
}

pub fn empty_tool_lists() -> BTreeMap<String, Vec<String>> {
    TOOLS
        .iter()
        .map(|t| ((*t).to_string(), Vec::new()))
        .collect()
}

pub fn validate_assignment_map(
    raw: &BTreeMap<String, Vec<String>>,
) -> Result<BTreeMap<String, Vec<String>>, String> {
    let mut result = empty_tool_lists();
    for (tool, ids) in raw {
        if !is_valid_tool(tool) {
            return Err("分配清单包含未知工具".into());
        }
        let mut set = BTreeSet::new();
        for key in ids {
            let (kind, rest) = key
                .split_once('/')
                .ok_or_else(|| format!("资源 ID 无效：{key}"))?;
            if !matches!(kind, "skill" | "subagent")
                || !ID_RE.is_match(rest)
                || rest.ends_with('.')
            {
                return Err(format!("资源 ID 无效：{key}"));
            }
            if kind == "subagent" && tool != "codex" {
                return Err(format!("{} 不支持 Codex Subagent TOML", label(tool)));
            }
            set.insert(key.clone());
        }
        result.insert(tool.clone(), set.into_iter().collect());
    }
    Ok(result)
}

pub fn normalize_group_key(value: &str) -> Result<String, String> {
    let text = value.trim();
    let Some(prefix) = GROUP_PREFIXES.iter().copied().find(|p| text.starts_with(p)) else {
        return Err(format!("分组标识无效：{value}"));
    };
    if text.chars().count() > 260 || text.chars().any(|c| (c as u32) < 32) {
        return Err(format!("分组标识无效：{value}"));
    }
    let mut rest = text[prefix.len()..].trim().to_string();
    if rest.is_empty() {
        return Err(format!("分组标识无效：{value}"));
    }
    if matches!(prefix, "github:" | "skillhub:") {
        rest = rest.to_lowercase();
        if prefix == "github:" {
            let parts: Vec<&str> = rest.split('/').collect();
            if parts.len() != 2 || parts.iter().any(|p| p.is_empty()) {
                return Err(format!("GitHub 分组标识无效：{value}"));
            }
        }
    }
    Ok(format!("{prefix}{rest}"))
}

pub fn validate_group_assignment_map(
    raw: Option<&BTreeMap<String, Vec<String>>>,
) -> Result<BTreeMap<String, Vec<String>>, String> {
    let mut result = empty_tool_lists();
    let Some(map) = raw else {
        return Ok(result);
    };
    for (tool, keys) in map {
        if !is_valid_tool(tool) {
            return Err("分组订阅清单包含未知工具".into());
        }
        let mut set = BTreeSet::new();
        for key in keys {
            set.insert(normalize_group_key(key)?);
        }
        result.insert(tool.clone(), set.into_iter().collect());
    }
    Ok(result)
}

pub fn asset_group_keys(asset: &Asset) -> BTreeSet<String> {
    let cat = if asset.category.is_empty() {
        "未分类"
    } else {
        &asset.category
    };
    let mut keys = BTreeSet::new();
    keys.insert(format!("category:{cat}"));
    if let Some(ref u) = asset.upstream {
        keys.insert(format!("{}:{}", u.provider, u.repo.to_lowercase()));
    } else if let Some(ref g) = asset.group {
        let trimmed = g.trim();
        if !trimmed.is_empty() {
            keys.insert(format!("local-group:{trimmed}"));
        } else {
            keys.insert(format!("local:{cat}"));
        }
    } else {
        keys.insert(format!("local:{cat}"));
    }
    keys
}

pub fn resolve_assignments(
    direct: &BTreeMap<String, Vec<String>>,
    group_assignments: &BTreeMap<String, Vec<String>>,
    assets: &[Asset],
) -> BTreeMap<String, Vec<String>> {
    if group_assignments.values().all(|v| v.is_empty()) {
        return direct.clone();
    }
    let asset_keys: Vec<(&Asset, BTreeSet<String>)> =
        assets.iter().map(|a| (a, asset_group_keys(a))).collect();
    let mut resolved = BTreeMap::new();
    for tool in TOOLS {
        let wanted: BTreeSet<&String> = group_assignments
            .get(tool)
            .map(|v| v.iter().collect())
            .unwrap_or_default();
        let mut expanded: BTreeSet<String> = direct
            .get(tool)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .collect();
        if !wanted.is_empty() {
            for (asset, keys) in &asset_keys {
                if !keys.iter().any(|k| wanted.contains(k)) {
                    continue;
                }
                if asset.kind == "subagent" && tool != "codex" {
                    continue;
                }
                if tool == "claude"
                    && matches!(
                        asset.name.to_ascii_lowercase().as_str(),
                        "synced" | "anthropic-skills"
                    )
                {
                    continue;
                }
                expanded.insert(asset.id.clone());
            }
        }
        resolved.insert(tool.to_string(), expanded.into_iter().collect());
    }
    resolved
}

fn read_toml_table(path: &Path, allow_missing: bool) -> Result<toml::map::Map<String, toml::Value>, String> {
    if is_link(path) {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        return Err(format!("配置不能是链接：{name}"));
    }
    if !path.exists() {
        if allow_missing {
            return Ok(toml::map::Map::new());
        }
        return Err(format!("配置文件不存在：{}", path.display()));
    }
    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let val: toml::Value = toml::from_str(&raw).map_err(|e| e.to_string())?;
    val.as_table()
        .cloned()
        .ok_or_else(|| format!("配置文件格式无效：{}", path.display()))
}

pub fn write_toml_table(path: &Path, table: &toml::map::Map<String, toml::Value>) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "缺少配置目录".to_string())?;
    if is_link(path) || is_link(parent) {
        return Err("拒绝写入链接指向的配置".into());
    }
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let text = toml::to_string(&toml::Value::Table(table.clone())).map_err(|e| e.to_string())?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".toml-")
        .tempfile_in(parent)
        .map_err(|e| e.to_string())?;
    tmp.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    let temp_path = tmp.into_temp_path();
    fs::rename(&temp_path, path).map_err(|e| e.to_string())
}

fn parse_string_list_table(
    val: Option<&toml::Value>,
    label_msg: &str,
) -> Result<BTreeMap<String, Vec<String>>, String> {
    let mut out = BTreeMap::new();
    let Some(v) = val else {
        return Ok(out);
    };
    let tbl = v.as_table().ok_or_else(|| label_msg.to_string())?;
    for (k, arr_v) in tbl {
        let arr = arr_v.as_array().ok_or_else(|| label_msg.to_string())?;
        let mut items = Vec::with_capacity(arr.len());
        for item in arr {
            let s = item.as_str().ok_or_else(|| label_msg.to_string())?;
            items.push(s.to_string());
        }
        out.insert(k.clone(), items);
    }
    Ok(out)
}

fn clean_str_map(
    val: Option<&toml::Value>,
    only_valid_tools: bool,
) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Some(tbl) = val.and_then(|v| v.as_table()) else {
        return out;
    };
    for (k, v) in tbl {
        let key = k.trim();
        if key.is_empty() || (only_valid_tools && !is_valid_tool(key)) {
            continue;
        }
        if let Some(s) = v.as_str() {
            let cleaned = s.trim();
            if !cleaned.is_empty() && !cleaned.contains('\0') && !cleaned.chars().any(|c| (c as u32) < 32) {
                out.insert(key.to_string(), cleaned.to_string());
            }
        }
    }
    out
}

fn now_iso() -> String {
    Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

fn remote_path_hints(raw_path: &str) -> (Option<String>, Option<String>) {
    let norm = raw_path.trim().replace('\\', "/");
    let norm = norm.trim_end_matches('/');
    let parts: Vec<&str> = norm
        .split('/')
        .filter(|seg| !seg.is_empty() && !seg.ends_with(':'))
        .collect();
    if parts.is_empty() {
        return (None, None);
    }
    let base = parts.last().unwrap().to_lowercase();
    let rel2 = if parts.len() >= 2 {
        Some(format!(
            "{}/{}",
            parts[parts.len() - 2].to_lowercase(),
            base
        ))
    } else {
        None
    };
    (Some(base), rel2)
}

#[derive(Clone)]
pub struct Config {
    pub root: PathBuf,
    pub local: PathBuf,
    pub device_file: PathBuf,
    pub shared: PathBuf,
    pub projects_dir: PathBuf,
    pub devices_file: PathBuf,
    isolated_home: Option<PathBuf>,
    pub home: PathBuf,
    pub defaults: BTreeMap<String, PathBuf>,
}

impl Config {
    pub fn new(root: &Path, isolated_home: Option<PathBuf>) -> Self {
        let root = dunce::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let isolated_home = isolated_home.map(|p| catalog::absolute_path(&p));
        let home = isolated_home
            .clone()
            .unwrap_or_else(|| catalog::absolute_path(&user_home_dir()));
        let defaults = default_homes(&home, isolated_home.is_none());
        let local = root.join(".local");
        let shared = root.join("targets");
        Self {
            device_file: local.join("device.toml"),
            projects_dir: shared.join("projects"),
            devices_file: shared.join("devices.toml"),
            root,
            local,
            shared,
            isolated_home,
            home,
            defaults,
        }
    }

    pub fn ensure_safe(&self) -> Result<(), String> {
        for p in [
            &self.local,
            &self.shared,
            &self.projects_dir,
            &self.devices_file,
            &self.local.join("state.sqlite"),
        ] {
            if is_link(p) {
                return Err(format!("拒绝使用链接目录或文件：{}", p.display()));
            }
        }
        Ok(())
    }

    pub fn detect(&self) -> DetectedDevice {
        detect_device(self.isolated_home.as_deref())
    }

    pub fn order(&self) -> Result<order::GlobalOrder, String> {
        self.ensure_safe()?;
        order::read_order(&self.root)
    }

    pub fn save_order(&self, input: order::OrderSaveInput) -> Result<order::GlobalOrder, String> {
        self.ensure_safe()?;
        order::save_order(&self.root, input)
    }

    fn read_devices_map(&self) -> Result<BTreeMap<String, DeviceProfile>, String> {
        self.ensure_safe()?;
        let data = read_toml_table(&self.devices_file, true)?;
        let Some(raw_val) = data.get("devices") else {
            return Ok(BTreeMap::new());
        };
        let raw_devices = raw_val
            .as_table()
            .ok_or_else(|| "devices.toml 格式无效：devices 应为表结构".to_string())?;
        let mut parsed = BTreeMap::new();
        for (dev_id, entry_val) in raw_devices {
            let key = dev_id.trim();
            let Some(entry) = entry_val.as_table() else {
                continue;
            };
            if key.is_empty() {
                continue;
            }
            let raw_mac = entry
                .get("mac")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let primary_mac = normalize_mac(raw_mac)
                .or_else(|| normalize_mac(key))
                .unwrap_or_else(|| {
                    if raw_mac.is_empty() {
                        key.to_string()
                    } else {
                        raw_mac.to_string()
                    }
                });
            let mut mac_list = Vec::new();
            if let Some(nm) = normalize_mac(&primary_mac) {
                mac_list.push(nm);
            }
            if let Some(arr) = entry.get("macs").and_then(|v| v.as_array()) {
                for item in arr {
                    if let Some(nm) = item.as_str().and_then(normalize_mac) {
                        if !mac_list.contains(&nm) {
                            mac_list.push(nm);
                        }
                    }
                }
            }
            if mac_list.is_empty() && !primary_mac.is_empty() {
                mac_list.push(primary_mac.clone());
            }
            let name = entry
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(key)
                .to_string();
            let platform = entry
                .get("platform")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Unknown")
                .to_string();
            let updated_at = entry
                .get("updated_at")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            parsed.insert(
                key.to_string(),
                DeviceProfile {
                    id: key.to_string(),
                    name,
                    mac: primary_mac,
                    macs: mac_list,
                    platform,
                    updated_at,
                    projects: clean_str_map(entry.get("projects"), false),
                    tools: clean_str_map(entry.get("tools"), true),
                    project_dirs: clean_str_map(entry.get("project_dirs"), true),
                    is_current: false,
                },
            );
        }
        Ok(parsed)
    }

    fn find_device_entry(
        &self,
        devices_map: &BTreeMap<String, DeviceProfile>,
        detected: &DetectedDevice,
    ) -> Option<(String, DeviceProfile)> {
        let mut my_macs = BTreeSet::new();
        for raw in std::iter::once(&detected.id)
            .chain(std::iter::once(&detected.mac))
            .chain(detected.macs.iter())
        {
            if let Some(nm) = normalize_mac(raw) {
                my_macs.insert(nm);
            }
        }
        if let Some(found) = devices_map.get(&detected.id) {
            return Some((detected.id.clone(), found.clone()));
        }
        for (dev_id, entry) in devices_map {
            let mut entry_macs = BTreeSet::new();
            for raw in std::iter::once(dev_id)
                .chain(std::iter::once(&entry.mac))
                .chain(entry.macs.iter())
            {
                if let Some(nm) = normalize_mac(raw) {
                    entry_macs.insert(nm);
                }
            }
            if !entry_macs.is_disjoint(&my_macs) {
                return Some((dev_id.clone(), entry.clone()));
            }
        }
        None
    }

    fn legacy_local_machine(
        &self,
    ) -> Result<
        (
            BTreeMap<String, String>,
            BTreeMap<String, String>,
            BTreeMap<String, String>,
        ),
        String,
    > {
        let raw = read_toml_table(&self.device_file, true)?;
        Ok((
            clean_str_map(raw.get("projects"), false),
            clean_str_map(raw.get("tools"), true),
            clean_str_map(raw.get("project_dirs"), true),
        ))
    }

    fn build_current_profile(
        &self,
        devices_map: &BTreeMap<String, DeviceProfile>,
        detected: &DetectedDevice,
    ) -> Result<(String, DeviceProfile), String> {
        if let Some((matched_key, synced)) = self.find_device_entry(devices_map, detected) {
            let mut merged_macs = synced.macs.clone();
            for m in &detected.macs {
                if !merged_macs.contains(m) {
                    merged_macs.push(m.clone());
                }
            }
            let primary_mac = if synced.mac.is_empty() {
                detected.mac.clone()
            } else {
                synced.mac.clone()
            };
            if let Some(nm) = normalize_mac(&primary_mac) {
                if !merged_macs.contains(&nm) {
                    merged_macs.insert(0, nm);
                }
            }
            return Ok((
                matched_key.clone(),
                DeviceProfile {
                    id: matched_key,
                    name: if synced.name.is_empty() {
                        detected.name.clone()
                    } else {
                        synced.name
                    },
                    mac: primary_mac,
                    macs: if merged_macs.is_empty() {
                        detected.macs.clone()
                    } else {
                        merged_macs
                    },
                    platform: detected.platform.clone(),
                    projects: synced.projects,
                    tools: synced.tools,
                    project_dirs: synced.project_dirs,
                    updated_at: synced.updated_at,
                    is_current: true,
                },
            ));
        }
        let (projects, tools, project_dirs) = self.legacy_local_machine()?;
        Ok((
            detected.id.clone(),
            DeviceProfile {
                id: detected.id.clone(),
                name: detected.name.clone(),
                mac: detected.mac.clone(),
                macs: detected.macs.clone(),
                platform: detected.platform.clone(),
                projects,
                tools,
                project_dirs,
                updated_at: String::new(),
                is_current: true,
            },
        ))
    }

    pub fn devices(&self) -> Result<Vec<DeviceProfile>, String> {
        let devices_map = self.read_devices_map()?;
        let detected = self.detect();
        let (current_key, current) = self.build_current_profile(&devices_map, &detected)?;
        let mut out = vec![current];
        for (dev_id, entry) in devices_map {
            if dev_id != current_key {
                out.push(DeviceProfile {
                    is_current: false,
                    ..entry
                });
            }
        }
        Ok(out)
    }

    fn machine(
        &self,
    ) -> Result<
        (
            BTreeMap<String, String>,
            BTreeMap<String, String>,
            BTreeMap<String, String>,
        ),
        String,
    > {
        self.ensure_safe()?;
        let devices_map = self.read_devices_map()?;
        let detected = self.detect();
        if let Some((_, synced)) = self.find_device_entry(&devices_map, &detected) {
            return Ok((synced.projects, synced.tools, synced.project_dirs));
        }
        self.legacy_local_machine()
    }

    fn write_devices_and_local(
        &self,
        devices_map: &BTreeMap<String, DeviceProfile>,
        current_profile: Option<&DeviceProfile>,
    ) -> Result<(), String> {
        let mut devices_tbl = toml::map::Map::new();
        for (dev_id, entry) in devices_map {
            let mut rec = toml::map::Map::new();
            rec.insert("name".into(), toml::Value::String(entry.name.clone()));
            rec.insert("mac".into(), toml::Value::String(entry.mac.clone()));
            rec.insert(
                "macs".into(),
                toml::Value::Array(
                    entry
                        .macs
                        .iter()
                        .cloned()
                        .map(toml::Value::String)
                        .collect(),
                ),
            );
            rec.insert(
                "platform".into(),
                toml::Value::String(entry.platform.clone()),
            );
            rec.insert(
                "updated_at".into(),
                toml::Value::String(if entry.updated_at.is_empty() {
                    now_iso()
                } else {
                    entry.updated_at.clone()
                }),
            );
            rec.insert("projects".into(), str_map_to_toml(&entry.projects));
            if !entry.tools.is_empty() {
                rec.insert("tools".into(), str_map_to_toml(&entry.tools));
            }
            if !entry.project_dirs.is_empty() {
                rec.insert("project_dirs".into(), str_map_to_toml(&entry.project_dirs));
            }
            devices_tbl.insert(dev_id.clone(), toml::Value::Table(rec));
        }
        let mut root_tbl = toml::map::Map::new();
        root_tbl.insert("devices".into(), toml::Value::Table(devices_tbl));
        write_toml_table(&self.devices_file, &root_tbl)?;

        if let Some(cur) = current_profile {
            let mut local_tbl = toml::map::Map::new();
            local_tbl.insert("projects".into(), str_map_to_toml(&cur.projects));
            if !cur.tools.is_empty() {
                local_tbl.insert("tools".into(), str_map_to_toml(&cur.tools));
            }
            if !cur.project_dirs.is_empty() {
                local_tbl.insert("project_dirs".into(), str_map_to_toml(&cur.project_dirs));
            }
            write_toml_table(&self.device_file, &local_tbl)?;
        }
        Ok(())
    }

    pub fn homes(&self) -> Result<BTreeMap<String, PathBuf>, String> {
        let (_, tool_overrides, _) = self.machine()?;
        let mut map = BTreeMap::new();
        for (tool, path) in &self.defaults {
            if path.is_absolute()
                && !catalog::has_parent_dir_component(path)
                && path.parent().is_some()
            {
                map.insert(tool.clone(), path.clone());
            }
        }
        for (key, val) in tool_overrides {
            if !is_valid_tool(&key) {
                continue;
            }
            if let Ok(candidate) = local_path(&val, &self.home, false) {
                let resolved = dunce::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone());
                if resolved.parent().is_none()
                    || ["library", ".git", ".local"]
                        .iter()
                        .any(|n| resolved.starts_with(self.root.join(n)))
                {
                    continue;
                }
                map.insert(key, candidate);
            }
        }
        Ok(map)
    }

    pub fn project_dirs(&self) -> Result<BTreeMap<String, String>, String> {
        let (_, _, overrides) = self.machine()?;
        let mut out = BTreeMap::new();
        for key in TOOLS {
            if let Some(ov) = overrides.get(key) {
                if let Ok(valid) = project_skill_dir(ov) {
                    out.insert(key.to_string(), valid);
                    continue;
                }
            }
            out.insert(
                key.to_string(),
                project_skill_dir(default_project_dir(key))?,
            );
        }
        Ok(out)
    }

    pub fn set_homes(
        &self,
        values: &BTreeMap<String, String>,
        project_dirs: Option<&BTreeMap<String, String>>,
    ) -> Result<(), String> {
        if values.keys().any(|k| !is_valid_tool(k))
            || project_dirs
                .map(|m| m.keys().any(|k| !is_valid_tool(k)))
                .unwrap_or(false)
        {
            return Err("本机设置包含未知工具".into());
        }
        let mut devices_map = self.read_devices_map()?;
        let detected = self.detect();
        let (current_key, mut current) = self.build_current_profile(&devices_map, &detected)?;

        let mut paths = current.tools.clone();
        for (tool, value) in values {
            let trimmed = value.trim();
            if !trimmed.is_empty()
                && Some(expand_tilde(trimmed, &self.home)) != self.defaults.get(tool).cloned()
            {
                let p = local_path(value, &self.home, false)?;
                paths.insert(tool.clone(), p.to_string_lossy().to_string());
            } else {
                paths.remove(tool);
            }
        }
        for val in paths.values() {
            let p = local_path(val, &self.home, false)?;
            let resolved = dunce::canonicalize(&p).unwrap_or(p);
            if resolved.parent().is_none()
                || ["library", ".git", ".local"]
                    .iter()
                    .any(|n| resolved.starts_with(self.root.join(n)))
            {
                return Err("不能将文件系统根目录、资源库或敏感目录作为工具配置目录".into());
            }
        }

        let mut dirs = current.project_dirs.clone();
        if let Some(pd_map) = project_dirs {
            for (tool, value) in pd_map {
                let p = project_skill_dir(value)?;
                if !p.is_empty() {
                    dirs.insert(tool.clone(), p);
                } else {
                    dirs.remove(tool);
                }
            }
        }

        current.tools = paths;
        current.project_dirs = dirs;
        current.updated_at = now_iso();
        devices_map.insert(current_key, current.clone());
        self.write_devices_and_local(&devices_map, Some(&current))
    }

    pub fn filename(&self, key: &str) -> Result<PathBuf, String> {
        self.ensure_safe()?;
        if key == "global" {
            Ok(self.shared.join("global.toml"))
        } else {
            Ok(self.projects_dir.join(format!("{}.toml", check_project_id(key)?)))
        }
    }

    pub fn targets(
        &self,
        shared_only: bool,
        assets: Option<&[Asset]>,
    ) -> Result<Vec<TargetInfo>, String> {
        self.ensure_safe()?;
        let paths = if shared_only {
            BTreeMap::new()
        } else {
            self.machine()?.0
        };
        let mut files = vec![self.filename("global")?];
        if self.projects_dir.is_dir() {
            let mut proj_files: Vec<PathBuf> = fs::read_dir(&self.projects_dir)
                .map_err(|e| e.to_string())?
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("toml"))
                .collect();
            proj_files.sort();
            files.extend(proj_files);
        }
        let mut seen = BTreeSet::new();
        seen.insert("global".to_string());
        let mut result = Vec::with_capacity(files.len());
        for path in files {
            let key = path
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            if path.parent() == Some(self.projects_dir.as_path()) {
                check_project_id(&key)?;
                let lower = key.to_lowercase();
                if !seen.insert(lower) {
                    return Err(format!("同名项目已存在：{key}"));
                }
            }
            let data = read_toml_table(&path, key == "global")?;
            let name = if key == "global" {
                "全局".to_string()
            } else {
                data.get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&key)
                    .to_string()
            };
            if name.trim().is_empty() {
                return Err(format!(
                    "{} 缺少有效名称",
                    path.file_name().unwrap_or_default().to_string_lossy()
                ));
            }
            let raw_assign = parse_string_list_table(
                data.get("assignments"),
                "分配清单应为资源 ID 列表",
            )?;
            let direct = validate_assignment_map(&raw_assign)?;
            let raw_groups = if data.contains_key("group_assignments") {
                Some(parse_string_list_table(
                    data.get("group_assignments"),
                    "分组订阅清单应为分组标识列表",
                )?)
            } else {
                None
            };
            let groups = validate_group_assignment_map(raw_groups.as_ref())?;
            let effective = match assets {
                Some(a) => resolve_assignments(&direct, &groups, a),
                None => direct.clone(),
            };
            result.push(TargetInfo {
                path: if key == "global" {
                    None
                } else {
                    paths.get(&key).cloned()
                },
                id: key,
                name,
                assignments: effective,
                direct_assignments: direct,
                group_assignments: groups,
            });
        }
        Ok(result)
    }

    pub fn set_project(
        &self,
        key: &str,
        name: &str,
        path: Option<&str>,
        create: bool,
    ) -> Result<(), String> {
        let file = self.filename(&check_project_id(key)?)?;
        if name.trim().is_empty() {
            return Err("项目名称不能为空".into());
        }
        let projects = self.targets(false, None)?;
        if create && projects.iter().any(|t| t.id.eq_ignore_ascii_case(key)) {
            return Err("项目 ID 已存在".into());
        }
        if !create && !projects.iter().any(|t| t.id == key) {
            return Err("项目不存在".into());
        }

        let mut devices_map = self.read_devices_map()?;
        let detected = self.detect();
        let (current_key, mut current) = self.build_current_profile(&devices_map, &detected)?;
        let mut mapping = current.projects.clone();

        if let Some(p_str) = path.filter(|s| !s.trim().is_empty()) {
            let folder = dunce::canonicalize(local_path(p_str, &self.home, true)?)
                .map_err(|e| e.to_string())?;
            if folder.parent().is_none() || folder.starts_with(self.root.join("library")) {
                return Err("项目目录不能是文件系统根目录或资源库".into());
            }
            for t in &projects {
                if t.id != key {
                    if let Some(ref existing) = t.path {
                        if dunce::canonicalize(expand_tilde(existing, &self.home)).ok().as_ref()
                            == Some(&folder)
                        {
                            return Err("此路径已绑定其他项目".into());
                        }
                    }
                }
            }
            mapping.insert(key.to_string(), folder.to_string_lossy().to_string());
        } else {
            mapping.remove(key);
        }

        let data = if create {
            let mut tbl = toml::map::Map::new();
            tbl.insert("assignments".into(), stored_assignments_toml(&empty_tool_lists()));
            tbl
        } else {
            read_toml_table(&file, false)?
        };
        if data.get("name").and_then(|v| v.as_str()) != Some(name.trim()) {
            let mut ordered = toml::map::Map::new();
            ordered.insert("name".into(), toml::Value::String(name.trim().to_string()));
            for (k, v) in data {
                if k != "name" {
                    ordered.insert(k, v);
                }
            }
            write_toml_table(&file, &ordered)?;
        }

        current.projects = mapping;
        current.updated_at = now_iso();
        devices_map.insert(current_key, current.clone());
        self.write_devices_and_local(&devices_map, Some(&current))
    }

    pub fn delete_project(&self, key: &str) -> Result<(), String> {
        let file = self.filename(&check_project_id(key)?)?;
        let data = read_toml_table(&file, false)?;
        let raw_assign =
            parse_string_list_table(data.get("assignments"), "分配清单应为资源 ID 列表")?;
        let direct = validate_assignment_map(&raw_assign)?;
        let raw_groups = if data.contains_key("group_assignments") {
            Some(parse_string_list_table(
                data.get("group_assignments"),
                "分组订阅清单应为分组标识列表",
            )?)
        } else {
            None
        };
        let groups = validate_group_assignment_map(raw_groups.as_ref())?;
        if direct.values().any(|v| !v.is_empty()) || groups.values().any(|v| !v.is_empty()) {
            return Err("请先取消项目的所有资源分配".into());
        }

        let now = now_iso();
        let mut devices_map = self.read_devices_map()?;
        let detected = self.detect();
        let (current_key, mut current) = self.build_current_profile(&devices_map, &detected)?;
        current.projects.remove(key);
        current.updated_at = now.clone();
        for entry in devices_map.values_mut() {
            if entry.projects.remove(key).is_some() {
                entry.updated_at = now.clone();
            }
        }
        devices_map.insert(current_key, current.clone());
        self.write_devices_and_local(&devices_map, Some(&current))?;
        fs::remove_file(&file).map_err(|e| e.to_string())
    }

    pub fn save_device(
        &self,
        device_id: Option<&str>,
        name: Option<&str>,
        projects: Option<&BTreeMap<String, String>>,
    ) -> Result<(DeviceProfile, bool), String> {
        let mut devices_map = self.read_devices_map()?;
        let detected = self.detect();
        let (current_key, mut current) = self.build_current_profile(&devices_map, &detected)?;
        let mut current_macs = BTreeSet::new();
        for raw in std::iter::once(&current_key)
            .chain(std::iter::once(&current.mac))
            .chain(current.macs.iter())
        {
            if let Some(nm) = normalize_mac(raw) {
                current_macs.insert(nm);
            }
        }

        let requested_id = device_id.unwrap_or("").trim();
        let requested_mac = if requested_id.is_empty() {
            None
        } else {
            normalize_mac(requested_id)
        };
        let is_current = requested_id.is_empty()
            || requested_id == current_key
            || requested_mac
                .as_ref()
                .is_some_and(|m| current_macs.contains(m));

        let (target_key, mut entry) = if is_current {
            (current_key.clone(), current.clone())
        } else {
            let mut matched_other = if devices_map.contains_key(requested_id) {
                Some(requested_id.to_string())
            } else {
                None
            };
            if matched_other.is_none() {
                if let Some(ref rmac) = requested_mac {
                    for (dev_id, cand) in &devices_map {
                        if dev_id == &current_key {
                            continue;
                        }
                        let has = std::iter::once(dev_id)
                            .chain(std::iter::once(&cand.mac))
                            .chain(cand.macs.iter())
                            .filter_map(|s| normalize_mac(s))
                            .any(|nm| &nm == rmac);
                        if has {
                            matched_other = Some(dev_id.clone());
                            break;
                        }
                    }
                }
            }
            if let Some(other_key) = matched_other {
                let mut e = devices_map.get(&other_key).unwrap().clone();
                e.is_current = false;
                (other_key, e)
            } else if let Some(rmac) = requested_mac {
                (
                    rmac.clone(),
                    DeviceProfile {
                        id: rmac.clone(),
                        name: rmac.clone(),
                        mac: rmac.clone(),
                        macs: vec![rmac],
                        platform: "Unknown".into(),
                        projects: BTreeMap::new(),
                        tools: BTreeMap::new(),
                        project_dirs: BTreeMap::new(),
                        updated_at: String::new(),
                        is_current: false,
                    },
                )
            } else {
                return Err(format!("未找到设备记录：{requested_id}"));
            }
        };

        if let Some(raw_name) = name {
            let clean = raw_name.trim();
            let count = clean.chars().count();
            if !(1..=64).contains(&count) || clean.chars().any(|c| (c as u32) < 32) {
                return Err("设备名称长度需为 1–64 个字符".into());
            }
            entry.name = clean.to_string();
        }

        let known_projects: BTreeSet<String> = self
            .targets(true, None)?
            .into_iter()
            .filter(|t| t.id != "global")
            .map(|t| t.id)
            .collect();
        let mut next_projects: BTreeMap<String, String> = entry
            .projects
            .iter()
            .filter(|(k, _)| known_projects.contains(*k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();

        if let Some(proj_updates) = projects {
            for (pid, raw_path) in proj_updates {
                if !known_projects.contains(pid) {
                    return Err(format!("项目不存在：{pid}"));
                }
                if raw_path.contains('\0') {
                    return Err("项目路径格式无效".into());
                }
                let stripped = raw_path.trim();
                if stripped.is_empty() {
                    next_projects.remove(pid);
                    continue;
                }
                if stripped.chars().any(|c| (c as u32) < 32) {
                    return Err("项目路径包含无效字符".into());
                }
                if is_current {
                    let folder = dunce::canonicalize(local_path(stripped, &self.home, true)?)
                        .map_err(|e| e.to_string())?;
                    if folder.parent().is_none() || folder.starts_with(self.root.join("library")) {
                        return Err("项目目录不能是文件系统根目录或资源库".into());
                    }
                    next_projects.insert(pid.clone(), folder.to_string_lossy().to_string());
                } else {
                    next_projects.insert(pid.clone(), stripped.to_string());
                }
            }

            if is_current {
                let mut seen_folders = BTreeSet::new();
                for bound in next_projects.values() {
                    if let Ok(resolved) = dunce::canonicalize(expand_tilde(bound, &self.home)) {
                        if !seen_folders.insert(resolved) {
                            return Err("此路径已绑定其他项目".into());
                        }
                    }
                }
            } else {
                let mut seen_raw = BTreeSet::new();
                for bound in next_projects.values() {
                    let trimmed = bound.trim_end_matches(['/', '\\']);
                    let norm = if trimmed.is_empty() {
                        bound.as_str()
                    } else {
                        trimmed
                    };
                    if !seen_raw.insert(norm.to_string()) {
                        return Err("此路径已绑定其他项目".into());
                    }
                }
            }
        }

        let now = now_iso();
        entry.projects = next_projects;
        entry.updated_at = now.clone();
        entry.is_current = is_current;

        if is_current {
            devices_map.insert(target_key, entry.clone());
            self.write_devices_and_local(&devices_map, Some(&entry))?;
        } else {
            if !devices_map.contains_key(&current_key) {
                current.updated_at = now;
                devices_map.insert(current_key, current.clone());
            }
            devices_map.insert(target_key, entry.clone());
            self.write_devices_and_local(&devices_map, Some(&current))?;
        }
        Ok((entry, is_current))
    }

    pub fn remove_device(&self, device_id: &str) -> Result<String, String> {
        let target_id = device_id.trim();
        if target_id.is_empty() {
            return Err("请指定要移除的设备 ID".into());
        }
        let mut devices_map = self.read_devices_map()?;
        let detected = self.detect();
        let (current_key, mut current) = self.build_current_profile(&devices_map, &detected)?;
        let current_macs: BTreeSet<String> = std::iter::once(&current_key)
            .chain(std::iter::once(&current.mac))
            .chain(current.macs.iter())
            .filter_map(|s| normalize_mac(s))
            .collect();
        let target_mac = normalize_mac(target_id);
        if target_id == current_key
            || target_mac
                .as_ref()
                .is_some_and(|m| current_macs.contains(m))
        {
            return Err("不能移除当前正在使用的本机设备记录".into());
        }
        if devices_map.remove(target_id).is_none() {
            return Err(format!("未找到设备记录：{target_id}"));
        }
        if !devices_map.contains_key(&current_key) {
            current.updated_at = now_iso();
        }
        devices_map.insert(current_key, current.clone());
        self.write_devices_and_local(&devices_map, Some(&current))?;
        Ok(target_id.to_string())
    }

    pub fn scan_device_projects(&self, parent_dir: &str) -> Result<BTreeMap<String, String>, String> {
        let parent = dunce::canonicalize(local_path(parent_dir, &self.home, true)?)
            .map_err(|e| e.to_string())?;
        let library_root =
            dunce::canonicalize(self.root.join("library")).unwrap_or_else(|_| self.root.join("library"));
        if parent.parent().is_none() || parent.starts_with(&library_root) {
            return Err("扫描父目录不能是文件系统根目录或资源库".into());
        }

        let mut devices_map = self.read_devices_map()?;
        let detected = self.detect();
        let (current_key, mut current) = self.build_current_profile(&devices_map, &detected)?;
        let defined: Vec<TargetInfo> = self
            .targets(true, None)?
            .into_iter()
            .filter(|t| t.id != "global")
            .collect();

        let valid_scan_dir = |entry: &Path| -> Option<PathBuf> {
            let fname = entry.file_name()?.to_string_lossy().to_string();
            if fname.starts_with('.')
                || SKIP_SCAN_DIRS.contains(&fname.to_lowercase().as_str())
                || is_link(entry)
                || !entry.is_dir()
            {
                return None;
            }
            let resolved = dunce::canonicalize(entry).ok()?;
            if resolved == self.root || resolved.starts_with(&library_root) {
                return None;
            }
            Some(resolved)
        };

        let mut level1: Vec<PathBuf> = fs::read_dir(&parent)
            .map_err(|_| format!("无法读取目录：{}", parent.display()))?
            .flatten()
            .map(|e| e.path())
            .collect();
        level1.sort_by_key(|p| {
            p.file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase()
        });

        let mut candidates: Vec<(u8, String, String, PathBuf)> = Vec::new();
        for child in level1 {
            let Some(resolved1) = valid_scan_dir(&child) else {
                continue;
            };
            let base1 = child
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase();
            candidates.push((1, base1.clone(), base1.clone(), resolved1));
            if let Ok(rd2) = fs::read_dir(&child) {
                let mut level2: Vec<PathBuf> = rd2.flatten().map(|e| e.path()).collect();
                level2.sort_by_key(|p| {
                    p.file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_lowercase()
                });
                for sub in level2 {
                    let Some(resolved2) = valid_scan_dir(&sub) else {
                        continue;
                    };
                    let base2 = sub
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_lowercase();
                    let rel2 = format!("{base1}/{base2}");
                    candidates.push((2, base2, rel2, resolved2));
                }
            }
        }

        let known_ids: BTreeSet<String> = defined.iter().map(|t| t.id.clone()).collect();
        let mut next_projects: BTreeMap<String, String> = current
            .projects
            .iter()
            .filter(|(pid, _)| known_ids.contains(*pid))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let mut used_folders = BTreeSet::new();
        let mut unbound_targets = Vec::new();

        for target in defined {
            if let Some(existing) = next_projects.get(&target.id) {
                if let Ok(p) = local_path(existing, &self.home, true) {
                    if let Ok(valid_existing) = dunce::canonicalize(p) {
                        if valid_existing.parent().is_some()
                            && !valid_existing.starts_with(&library_root)
                        {
                            used_folders.insert(valid_existing);
                            continue;
                        }
                    }
                }
            }
            unbound_targets.push(target);
        }

        let mut other_bases: HashMap<String, BTreeSet<String>> = unbound_targets
            .iter()
            .map(|t| (t.id.clone(), BTreeSet::new()))
            .collect();
        let mut other_rel2s: HashMap<String, BTreeSet<String>> = unbound_targets
            .iter()
            .map(|t| (t.id.clone(), BTreeSet::new()))
            .collect();
        for (dev_id, entry) in &devices_map {
            if dev_id == &current_key {
                continue;
            }
            for (pid, other_path) in &entry.projects {
                if other_bases.contains_key(pid) {
                    let (b, r2) = remote_path_hints(other_path);
                    if let Some(bh) = b {
                        other_bases.get_mut(pid).unwrap().insert(bh);
                    }
                    if let Some(rh) = r2 {
                        other_rel2s.get_mut(pid).unwrap().insert(rh);
                    }
                }
            }
        }

        let mut proposed: BTreeMap<String, PathBuf> = BTreeMap::new();
        let mut folder_claims: HashMap<PathBuf, Vec<String>> = HashMap::new();

        for target in &unbound_targets {
            let pid = &target.id;
            let mut names = other_bases.get(pid).cloned().unwrap_or_default();
            names.insert(pid.to_lowercase());
            names.insert(target.name.trim().to_lowercase());
            let rel2_hints = other_rel2s.get(pid).cloned().unwrap_or_default();

            let available: Vec<&(u8, String, String, PathBuf)> = candidates
                .iter()
                .filter(|c| !used_folders.contains(&c.3))
                .collect();
            let tier1: Vec<PathBuf> = if !rel2_hints.is_empty() {
                available
                    .iter()
                    .filter(|c| c.0 == 2 && rel2_hints.contains(&c.2))
                    .map(|c| c.3.clone())
                    .collect()
            } else {
                Vec::new()
            };
            let tier2: Vec<PathBuf> = available
                .iter()
                .filter(|c| c.0 == 1 && names.contains(&c.1))
                .map(|c| c.3.clone())
                .collect();
            let tier3: Vec<PathBuf> = available
                .iter()
                .filter(|c| c.0 == 2 && names.contains(&c.1))
                .map(|c| c.3.clone())
                .collect();

            let mut winner = None;
            for tier in [tier1, tier2, tier3] {
                let mut unique = Vec::new();
                for p in tier {
                    if !unique.contains(&p) {
                        unique.push(p);
                    }
                }
                if unique.len() == 1 {
                    winner = Some(unique.remove(0));
                    break;
                }
                if unique.len() > 1 {
                    break;
                }
            }
            if let Some(w) = winner {
                folder_claims.entry(w.clone()).or_default().push(pid.clone());
                proposed.insert(pid.clone(), w);
            }
        }

        let mut matched = BTreeMap::new();
        for (pid, folder) in proposed {
            if folder_claims.get(&folder).map(Vec::len) == Some(1) {
                let s = folder.to_string_lossy().to_string();
                next_projects.insert(pid.clone(), s.clone());
                matched.insert(pid, s);
            }
        }

        current.projects = next_projects;
        current.updated_at = now_iso();
        devices_map.insert(current_key, current.clone());
        self.write_devices_and_local(&devices_map, Some(&current))?;
        Ok(matched)
    }

    pub fn assign(
        &self,
        key: &str,
        assignments: &BTreeMap<String, Vec<String>>,
        assets: &[Asset],
        group_assignments: Option<&BTreeMap<String, Vec<String>>>,
    ) -> Result<(), String> {
        let file = self.filename(key)?;
        if !self.targets(false, None)?.iter().any(|t| t.id == key) {
            return Err("作用域不存在".into());
        }
        let items: HashMap<&str, &Asset> = assets.iter().map(|a| (a.id.as_str(), a)).collect();
        let data = read_toml_table(&file, key == "global")?;
        let raw_existing_groups = if data.contains_key("group_assignments") {
            Some(parse_string_list_table(
                data.get("group_assignments"),
                "分组订阅清单应为分组标识列表",
            )?)
        } else {
            None
        };
        let mut next_groups = validate_group_assignment_map(raw_existing_groups.as_ref())?;
        if let Some(ga) = group_assignments {
            let validated_ga = validate_group_assignment_map(Some(ga))?;
            for tool in ga.keys() {
                if let Some(v) = validated_ga.get(tool) {
                    next_groups.insert(tool.clone(), v.clone());
                }
            }
        }

        let raw_existing_assign =
            parse_string_list_table(data.get("assignments"), "分配清单应为资源 ID 列表")?;
        let mut checked = validate_assignment_map(&raw_existing_assign)?;
        let validated_incoming = validate_assignment_map(assignments)?;
        for tool in assignments.keys() {
            if let Some(v) = validated_incoming.get(tool) {
                checked.insert(tool.clone(), v.clone());
            }
        }

        for (tool, ids) in &checked {
            for aid in ids {
                let Some(asset) = items.get(aid.as_str()) else {
                    return Err(format!("未知资源：{aid}"));
                };
                if tool == "claude"
                    && matches!(
                        asset.name.to_ascii_lowercase().as_str(),
                        "synced" | "anthropic-skills"
                    )
                {
                    return Err("这个名称是 Claude Code 的保留名称".into());
                }
            }
        }

        let group_covered = resolve_assignments(&empty_tool_lists(), &next_groups, assets);
        let mut cleaned_direct = BTreeMap::new();
        for (tool, ids) in checked {
            let covered: BTreeSet<&String> = group_covered
                .get(&tool)
                .map(|v| v.iter().collect())
                .unwrap_or_default();
            cleaned_direct.insert(
                tool,
                ids.into_iter().filter(|id| !covered.contains(id)).collect(),
            );
        }

        let mut updated = toml::map::Map::new();
        for (k, v) in data {
            if k != "assignments" && k != "group_assignments" {
                updated.insert(k, v);
            }
        }
        updated.insert("assignments".into(), stored_assignments_toml(&cleaned_direct));
        let stored_groups: BTreeMap<String, Vec<String>> = next_groups
            .into_iter()
            .filter(|(_, v)| !v.is_empty())
            .collect();
        if !stored_groups.is_empty() {
            let mut g_tbl = toml::map::Map::new();
            for (t, keys) in stored_groups {
                g_tbl.insert(
                    t,
                    toml::Value::Array(keys.into_iter().map(toml::Value::String).collect()),
                );
            }
            updated.insert("group_assignments".into(), toml::Value::Table(g_tbl));
        }
        write_toml_table(&file, &updated)
    }
}

fn str_map_to_toml(map: &BTreeMap<String, String>) -> toml::Value {
    let mut tbl = toml::map::Map::new();
    for (k, v) in map {
        tbl.insert(k.clone(), toml::Value::String(v.clone()));
    }
    toml::Value::Table(tbl)
}

fn stored_assignments_toml(assignments: &BTreeMap<String, Vec<String>>) -> toml::Value {
    let mut tbl = toml::map::Map::new();
    for tool in TOOLS {
        if let Some(ids) = assignments.get(tool) {
            if !ids.is_empty() || matches!(tool, "codex" | "claude") {
                tbl.insert(
                    tool.to_string(),
                    toml::Value::Array(ids.iter().cloned().map(toml::Value::String).collect()),
                );
            }
        } else if matches!(tool, "codex" | "claude") {
            tbl.insert(tool.to_string(), toml::Value::Array(Vec::new()));
        }
    }
    toml::Value::Table(tbl)
}
