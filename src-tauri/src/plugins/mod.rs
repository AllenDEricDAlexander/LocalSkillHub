use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use uuid::Uuid;

use crate::catalog::{
    self, check_portable_name, check_slug, is_blocked_name, is_ignored_name, is_link,
    is_symlink_meta, walk_payload,
};
use crate::config::tool_profiles::{is_valid_tool, label, TOOLS};
use crate::config::{check_project_id, write_toml_table, TargetInfo};
use crate::ops::Hub;

const PLUGIN_STATE_FILE: &str = "plugin-state.json";
const PLUGIN_BACKUPS_DIR: &str = "plugin-backups";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginMeta {
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// "dir" | "file"
    #[serde(default = "default_payload_dir")]
    pub payload_kind: String,
    /// "agy" | "claude" | "gemini" | "opencode" | "openclaw" | "hermes" | "pi" | "generic"
    #[serde(default = "default_format_generic")]
    pub format: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub source_tool: Option<String>,
}

fn default_payload_dir() -> String {
    "dir".into()
}

fn default_format_generic() -> String {
    "generic".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginItem {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub payload_kind: String,
    pub format: String,
    pub tags: Vec<String>,
    pub source_tool: Option<String>,
    pub files: usize,
    pub tree: Vec<String>,
    pub source: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginCandidate {
    pub source_tool: Option<String>,
    pub source_tool_name: String,
    pub path: String,
    pub name: String,
    pub suggested_slug: String,
    pub payload_kind: String,
    pub format: String,
    pub description: String,
    pub files: usize,
    pub already_managed: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PluginManagedState {
    /// target_id -> tool -> list of destination paths managed by LocalSkillHub
    #[serde(default)]
    links: BTreeMap<String, BTreeMap<String, Vec<String>>>,
}

fn slugify(raw: &str) -> String {
    let stem = raw
        .strip_suffix(".ts")
        .or_else(|| raw.strip_suffix(".js"))
        .or_else(|| raw.strip_suffix(".mjs"))
        .unwrap_or(raw);
    let mut out = String::new();
    for ch in stem.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches(|c: char| c == '-' || c == '.').to_string();
    if trimmed.is_empty() {
        "plugin".into()
    } else if trimmed.len() > 64 {
        trimmed[..64].trim_end_matches('.').to_string()
    } else {
        trimmed
    }
}

fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if is_link(path) {
        return Err(format!("拒绝写入符号链接：{}", path.display()));
    }
    let parent = path
        .parent()
        .ok_or_else(|| format!("无效路径：{}", path.display()))?;
    for anc in parent.ancestors() {
        if let Ok(meta) = fs::symlink_metadata(anc) {
            if is_symlink_meta(&meta) {
                return Err(format!("拒绝通过软链接父目录写入：{}", anc.display()));
            }
        }
    }
    if !parent.exists() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = parent.join(format!(
        ".{}.tmp-{}",
        path.file_name().unwrap_or_default().to_string_lossy(),
        Uuid::new_v4().simple()
    ));
    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}

fn load_state(local_dir: &Path) -> PluginManagedState {
    let p = local_dir.join(PLUGIN_STATE_FILE);
    if is_link(&p) || !p.is_file() {
        return PluginManagedState::default();
    }
    fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str::<PluginManagedState>(&s).ok())
        .unwrap_or_default()
}

fn save_state(local_dir: &Path, state: &PluginManagedState) -> Result<(), String> {
    let text = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    atomic_write_bytes(&local_dir.join(PLUGIN_STATE_FILE), format!("{text}\n").as_bytes())
}

fn tool_plugin_folder_name(tool: &str) -> &'static str {
    match tool {
        "gemini" | "openclaw" | "pi" | "omp" => "extensions",
        _ => "plugins",
    }
}

fn project_plugin_rel(tool: &str) -> &'static str {
    match tool {
        "codex" => ".codex/plugins",
        "claude" => ".claude/plugins",
        "gemini" => ".gemini/extensions",
        "agy" => ".agents/plugins",
        "opencode" => ".opencode/plugins",
        "openclaw" => ".openclaw/extensions",
        "hermes" => ".hermes/plugins",
        "pi" => ".pi/extensions",
        "omp" => ".omp/extensions",
        "grok" => ".grok/plugins",
        "minimax" => ".minimax/plugins",
        "kimi" => ".kimi/plugins",
        "deepseek" => ".dsh/plugins",
        "copilot" => ".copilot/plugins",
        "workbuddy" => ".codebuddy/plugins",
        _ => ".agents/plugins",
    }
}

fn tool_plugin_dir(
    target: &TargetInfo,
    tool: &str,
    homes: &BTreeMap<String, PathBuf>,
) -> (Option<PathBuf>, String) {
    if target.id == "global" {
        let sub = tool_plugin_folder_name(tool);
        if let Some(th) = homes.get(tool) {
            let full = th.join(sub);
            let disp = full.to_string_lossy().to_string();
            return (Some(full), disp);
        }
        return (None, format!("<未配置 {tool} 全局目录>/{sub}"));
    }

    let rel = project_plugin_rel(tool);
    if let Some(ref raw_proj) = target.path {
        let trimmed = raw_proj.trim();
        if !trimmed.is_empty() {
            let full = rel
                .split('/')
                .fold(PathBuf::from(trimmed), |acc, part| acc.join(part));
            let disp = full.to_string_lossy().to_string();
            return (Some(full), disp);
        }
    }
    (None, format!("<项目未绑定本机目录>/{rel}"))
}

fn detect_plugin_manifest(path: &Path) -> (String, String) {
    if path.is_file() {
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let fmt = if ext == "ts" { "pi" } else { "opencode" };
        let desc = fs::read_to_string(path)
            .ok()
            .and_then(|text| {
                text.lines()
                    .map(str::trim)
                    .find(|l| l.starts_with("//") || l.starts_with('*'))
                    .map(|l| {
                        l.trim_start_matches('/')
                            .trim_start_matches('*')
                            .trim()
                            .to_string()
                    })
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "单文件脚本扩展插件".into());
        return (fmt.into(), desc);
    }

    let json_candidates = [
        (path.join(".claude-plugin").join("plugin.json"), "claude"),
        (path.join("gemini-extension.json"), "gemini"),
        (path.join("openclaw.plugin.json"), "openclaw"),
        (path.join("plugin.json"), "agy"),
        (path.join("package.json"), "generic"),
    ];
    for (manifest, fmt) in json_candidates {
        if manifest.is_file() && !is_link(&manifest) {
            if let Ok(raw) = fs::read_to_string(&manifest) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    let desc = val
                        .get("description")
                        .and_then(Value::as_str)
                        .or_else(|| val.get("displayName").and_then(Value::as_str))
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    return (
                        fmt.into(),
                        if desc.is_empty() {
                            format!("{fmt} 插件包")
                        } else {
                            desc
                        },
                    );
                }
            }
        }
    }

    let yaml_manifest = path.join("plugin.yaml");
    if yaml_manifest.is_file() && !is_link(&yaml_manifest) {
        if let Ok(raw) = fs::read_to_string(&yaml_manifest) {
            if let Ok(val) = serde_yaml::from_str::<serde_yaml::Value>(&raw) {
                let desc = val
                    .as_mapping()
                    .and_then(|m| m.get(serde_yaml::Value::String("description".into())))
                    .and_then(serde_yaml::Value::as_str)
                    .unwrap_or("Hermes 插件包")
                    .trim()
                    .to_string();
                return ("hermes".into(), desc);
            }
        }
    }

    ("generic".into(), "本地插件目录".into())
}

fn format_mtime(path: &Path) -> String {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .filter(|t| *t != UNIX_EPOCH)
        .map(|t| {
            let dt: DateTime<Utc> = t.into();
            dt.to_rfc3339()
        })
        .unwrap_or_default()
}

pub fn list_plugins(root: &Path) -> Result<Vec<PluginItem>, String> {
    let base = catalog::repo_path(root, &["library", "plugin"])?;
    if !base.exists() {
        return Ok(Vec::new());
    }
    catalog::require_directory(&base)?;
    let mut slugs = Vec::new();
    for entry in fs::read_dir(&base).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        slugs.push(check_slug(&name)?);
    }
    slugs.sort();

    let mut out = Vec::with_capacity(slugs.len());
    for slug in slugs {
        let dir = catalog::repo_path(root, &["library", "plugin", &slug])?;
        let meta_path = dir.join("meta.toml");
        catalog::require_file(&meta_path)?;
        let raw = fs::read_to_string(&meta_path).map_err(|e| e.to_string())?;
        let meta: PluginMeta =
            toml::from_str(&raw).map_err(|e| format!("plugin/{slug}/meta.toml: {e}"))?;
        let payload = dir.join("payload").join(&meta.name);
        if !payload.exists() || is_link(&payload) {
            return Err(format!("plugin/{slug} 缺少有效的 payload/{}", meta.name));
        }
        let (files_count, tree) = if meta.payload_kind == "file" {
            catalog::require_file(&payload)?;
            (1, vec![meta.name.clone()])
        } else {
            let (files, _) = walk_payload(&payload)?;
            let mut rels: Vec<String> = files
                .iter()
                .filter_map(|f| f.strip_prefix(&payload).ok())
                .map(catalog::to_posix_rel)
                .collect();
            rels.sort();
            (files.len(), rels)
        };
        let rel_src = payload
            .strip_prefix(root)
            .map(catalog::to_posix_rel)
            .unwrap_or_else(|_| format!("library/plugin/{slug}/payload/{}", meta.name));
        out.push(PluginItem {
            slug,
            name: meta.name,
            description: meta.description,
            payload_kind: meta.payload_kind,
            format: meta.format,
            tags: meta.tags,
            source_tool: meta.source_tool,
            files: files_count,
            tree,
            source: rel_src,
            updated_at: format_mtime(&meta_path),
        });
    }
    if let Ok(ord) = crate::config::order::read_order(root) {
        ord.sort_by_slug(&mut out, &ord.plugins, |p| p.slug.as_str());
    }
    Ok(out)
}

pub fn count_plugins(root: &Path) -> usize {
    list_plugins(root).map(|v| v.len()).unwrap_or(0)
}

fn assignments_file(root: &Path) -> Result<PathBuf, String> {
    catalog::repo_path(root, &["targets", "plugins.toml"])
}

pub fn read_all_assignments(
    root: &Path,
) -> Result<(BTreeMap<String, Vec<String>>, BTreeMap<String, BTreeMap<String, Vec<String>>>), String>
{
    let file = assignments_file(root)?;
    let empty_global: BTreeMap<String, Vec<String>> = TOOLS
        .iter()
        .map(|t| ((*t).to_string(), Vec::new()))
        .collect();
    if !file.exists() {
        return Ok((empty_global, BTreeMap::new()));
    }
    catalog::require_file(&file)?;
    let raw = fs::read_to_string(&file).map_err(|e| e.to_string())?;
    let val: toml::Value =
        toml::from_str(&raw).map_err(|e| format!("targets/plugins.toml: {e}"))?;
    let tbl = val
        .as_table()
        .ok_or_else(|| "targets/plugins.toml 格式无效".to_string())?;

    let parse_tool_table = |v: Option<&toml::Value>| -> BTreeMap<String, Vec<String>> {
        let mut map: BTreeMap<String, Vec<String>> = TOOLS
            .iter()
            .map(|t| ((*t).to_string(), Vec::new()))
            .collect();
        let Some(sub) = v.and_then(|x| x.as_table()) else {
            return map;
        };
        for (tool, arr_val) in sub {
            if !is_valid_tool(tool) {
                continue;
            }
            if let Some(arr) = arr_val.as_array() {
                let mut set = BTreeSet::new();
                for item in arr {
                    if let Some(s) = item.as_str().and_then(|s| check_slug(s).ok()) {
                        set.insert(s);
                    }
                }
                map.insert(tool.clone(), set.into_iter().collect());
            }
        }
        map
    };

    let global = parse_tool_table(tbl.get("global"));
    let mut projects = BTreeMap::new();
    if let Some(proj_tbl) = tbl.get("projects").and_then(|x| x.as_table()) {
        for (pid, pval) in proj_tbl {
            if check_project_id(pid).is_ok() {
                projects.insert(pid.clone(), parse_tool_table(Some(pval)));
            }
        }
    }
    Ok((global, projects))
}

pub fn write_all_assignments(
    root: &Path,
    global: &BTreeMap<String, Vec<String>>,
    projects: &BTreeMap<String, BTreeMap<String, Vec<String>>>,
) -> Result<(), String> {
    let file = assignments_file(root)?;
    let to_toml_tool_tbl = |m: &BTreeMap<String, Vec<String>>| -> toml::map::Map<String, toml::Value> {
        let mut t = toml::map::Map::new();
        for tool in TOOLS {
            if let Some(list) = m.get(tool) {
                if !list.is_empty() {
                    t.insert(
                        tool.to_string(),
                        toml::Value::Array(list.iter().cloned().map(toml::Value::String).collect()),
                    );
                }
            }
        }
        t
    };

    let mut root_tbl = toml::map::Map::new();
    let g_tbl = to_toml_tool_tbl(global);
    if !g_tbl.is_empty() {
        root_tbl.insert("global".into(), toml::Value::Table(g_tbl));
    }
    let mut p_outer = toml::map::Map::new();
    for (pid, pmap) in projects {
        let pt = to_toml_tool_tbl(pmap);
        if !pt.is_empty() {
            p_outer.insert(pid.clone(), toml::Value::Table(pt));
        }
    }
    if !p_outer.is_empty() {
        root_tbl.insert("projects".into(), toml::Value::Table(p_outer));
    }
    write_toml_table(&file, &root_tbl)
}

fn create_plugin_symlink(dest: &Path, src: &Path, is_dir: bool) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        for anc in parent.ancestors() {
            if let Ok(meta) = fs::symlink_metadata(anc) {
                if is_symlink_meta(&meta) {
                    return Err(format!("拒绝在软链接父目录内创建链接：{}", anc.display()));
                }
            }
        }
        if !parent.exists() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    #[cfg(unix)]
    {
        let _ = is_dir;
        std::os::unix::fs::symlink(src, dest).map_err(|e| e.to_string())
    }
    #[cfg(windows)]
    {
        if is_dir {
            std::os::windows::fs::symlink_dir(src, dest).map_err(|e| e.to_string())
        } else {
            std::os::windows::fs::symlink_file(src, dest).map_err(|e| e.to_string())
        }
    }
}

fn remove_symlink_only(path: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !is_symlink_meta(&meta) {
        return Err(format!("目标不是符号链接，拒绝删除：{}", path.display()));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // On Windows, `symlink_metadata().is_dir()` returns false for directory symlinks.
        // Check `FILE_ATTRIBUTE_DIRECTORY` (0x10) so directory symlinks and junctions use `remove_dir`.
        if meta.is_dir() || (meta.file_attributes() & 0x10) != 0 {
            return fs::remove_dir(path).map_err(|e| e.to_string());
        }
    }
    fs::remove_file(path).map_err(|e| e.to_string())
}

fn symlink_points_to(link_path: &Path, expected_src: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(link_path) else {
        return false;
    };
    if !is_symlink_meta(&meta) {
        return false;
    }
    let Ok(raw) = fs::read_link(link_path) else {
        return false;
    };
    let resolved = if raw.is_absolute() {
        raw
    } else {
        link_path
            .parent()
            .unwrap_or_else(|| Path::new("/"))
            .join(raw)
    };
    dunce::canonicalize(&resolved).ok() == dunce::canonicalize(expected_src).ok()
}

pub fn status(hub: &Hub, target_id: &str) -> Result<Value, String> {
    let tid = if target_id.trim().is_empty() {
        "global"
    } else {
        target_id.trim()
    };
    let targets = hub.config.targets(false, None)?;
    let summaries: Vec<Value> = targets
        .iter()
        .map(|t| {
            json!({
                "id": t.id,
                "name": t.name,
                "path": t.path,
                "bound": t.id == "global" || t.path.as_deref().is_some_and(|p| !p.trim().is_empty()),
            })
        })
        .collect();
    let target = targets
        .into_iter()
        .find(|t| t.id == tid)
        .ok_or_else(|| format!("找不到目标作用域：{tid}"))?;

    let bound =
        target.id == "global" || target.path.as_deref().is_some_and(|p| !p.trim().is_empty());
    let plugins = list_plugins(&hub.root)?;
    let by_slug: BTreeMap<&str, &PluginItem> =
        plugins.iter().map(|p| (p.slug.as_str(), p)).collect();

    let (global_assign, project_assign) = read_all_assignments(&hub.root)?;
    let cur_assign = if target.id == "global" {
        global_assign
    } else {
        project_assign.get(&target.id).cloned().unwrap_or_else(|| {
            TOOLS
                .iter()
                .map(|t| ((*t).to_string(), Vec::new()))
                .collect()
        })
    };

    let state = load_state(&hub.config.local);
    let homes = hub.config.homes()?;
    let ordered_tools = hub
        .config
        .order()
        .map(|o| o.tools)
        .unwrap_or_else(|_| TOOLS.iter().map(|t| (*t).to_string()).collect());
    let mut tool_rows = Vec::with_capacity(TOOLS.len());
    let mut plan_rows = Vec::new();
    let mut pending_count = 0usize;

    for tool_str in &ordered_tools {
        let tool = tool_str.as_str();
        let (dir_opt, dir_disp) = tool_plugin_dir(&target, tool, &homes);
        let assigned_slugs = cur_assign.get(tool).cloned().unwrap_or_default();
        let prev_dests: Vec<String> = state
            .links
            .get(&target.id)
            .and_then(|m| m.get(tool))
            .cloned()
            .unwrap_or_default();

        let mut desired_dests = BTreeSet::new();
        let mut tool_pending = 0usize;
        let mut tool_conflicts = 0usize;

        for slug in &assigned_slugs {
            let Some(plg) = by_slug.get(slug.as_str()) else {
                continue;
            };
            let src = hub.root.join(&plg.source);
            let Some(ref base_dir) = dir_opt else {
                plan_rows.push(json!({
                    "tool": tool,
                    "tool_name": label(tool),
                    "slug": slug,
                    "name": plg.name,
                    "destination": format!("{dir_disp}/{}", plg.name),
                    "action": "unbound",
                    "reason": "尚未绑定本机目录",
                }));
                continue;
            };
            let dest = base_dir.join(&plg.name);
            let dest_str = dest.to_string_lossy().to_string();
            desired_dests.insert(dest_str.clone());

            let (action, reason) = match fs::symlink_metadata(&dest) {
                Err(_) => {
                    tool_pending += 1;
                    ("create", "目标尚无软链接")
                }
                Ok(meta) if is_symlink_meta(&meta) => {
                    if symlink_points_to(&dest, &src) {
                        ("keep", "已链接到资源库")
                    } else if prev_dests.contains(&dest_str) {
                        tool_pending += 1;
                        ("relink", "受管链接路径需更新")
                    } else {
                        tool_conflicts += 1;
                        ("adopt", "存在指向其他位置的链接，可备份接管")
                    }
                }
                Ok(_) => {
                    tool_conflicts += 1;
                    ("adopt", "目标已存在本机真实文件/目录，可自动备份后替换为软链接")
                }
            };
            plan_rows.push(json!({
                "tool": tool,
                "tool_name": label(tool),
                "slug": slug,
                "name": plg.name,
                "destination": dest_str,
                "action": action,
                "reason": reason,
            }));
        }

        if dir_opt.is_some() {
            for old_dest in &prev_dests {
                if !desired_dests.contains(old_dest) {
                    let p = Path::new(old_dest);
                    if let Ok(meta) = fs::symlink_metadata(p) {
                        if is_symlink_meta(&meta) {
                            tool_pending += 1;
                            plan_rows.push(json!({
                                "tool": tool,
                                "tool_name": label(tool),
                                "slug": "",
                                "name": p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
                                "destination": old_dest,
                                "action": "remove",
                                "reason": "已取消分配，待清理受管链接",
                            }));
                        }
                    }
                }
            }
        }

        pending_count += tool_pending + tool_conflicts;
        let tool_state = if !bound || dir_opt.is_none() {
            if !assigned_slugs.is_empty() {
                "unbound"
            } else {
                "idle"
            }
        } else if tool_conflicts > 0 {
            "adopt"
        } else if tool_pending > 0 {
            "pending"
        } else if !assigned_slugs.is_empty() {
            "synced"
        } else {
            "idle"
        };

        tool_rows.push(json!({
            "tool": tool,
            "name": label(tool),
            "plugin_dir": dir_disp,
            "assigned": assigned_slugs,
            "state": tool_state,
        }));
    }

    Ok(json!({
        "target_id": target.id,
        "target_name": target.name,
        "target_path": target.path,
        "bound": bound,
        "targets": summaries,
        "plugins": plugins,
        "assignments": cur_assign,
        "pending_count": pending_count,
        "tools": tool_rows,
        "plan": plan_rows,
    }))
}

pub fn scan_local(hub: &Hub, target_id: &str, custom_path: Option<&str>) -> Result<Value, String> {
    let existing = list_plugins(&hub.root)?;
    let existing_keys: BTreeSet<String> = existing
        .iter()
        .flat_map(|p| [p.slug.to_lowercase(), p.name.to_lowercase()])
        .collect();
    let plugin_root = hub.root.join("library").join("plugin");

    let mut candidates = Vec::new();

    let mut scan_dir = |dir: &Path, src_tool: Option<&str>| {
        if !dir.is_dir() || is_link(dir) {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            let fname = entry.file_name().to_string_lossy().to_string();
            if fname.starts_with('.')
                || fname.starts_with("localskillhub-usage")
                || is_ignored_name(&p)
                || is_blocked_name(&p)
            {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if is_symlink_meta(&meta) {
                if let Ok(resolved) = dunce::canonicalize(&p) {
                    if resolved.starts_with(&plugin_root) {
                        continue;
                    }
                }
                continue;
            }
            let payload_kind = if meta.is_dir() {
                // Skip Claude internal marketplace cache metadata files/dirs if empty
                if fname == "cache" || fname == "marketplaces" {
                    continue;
                }
                "dir"
            } else if meta.is_file() {
                let ext = p
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if !matches!(ext.as_str(), "js" | "ts" | "mjs") {
                    continue;
                }
                "file"
            } else {
                continue;
            };

            let files = if payload_kind == "dir" {
                match walk_payload(&p) {
                    Ok((f, _)) if !f.is_empty() => f.len(),
                    _ => continue,
                }
            } else {
                1
            };
            let (fmt, desc) = detect_plugin_manifest(&p);
            let suggested = slugify(&fname);
            let already = existing_keys.contains(&fname.to_lowercase())
                || existing_keys.contains(&suggested);
            candidates.push(PluginCandidate {
                source_tool: src_tool.map(String::from),
                source_tool_name: src_tool.map(label).unwrap_or("自定义目录").to_string(),
                path: p.to_string_lossy().to_string(),
                name: fname,
                suggested_slug: suggested,
                payload_kind: payload_kind.into(),
                format: fmt,
                description: desc,
                files,
                already_managed: already,
            });
        }
    };

    if let Some(raw_custom) = custom_path.map(str::trim).filter(|s| !s.is_empty()) {
        let ext_path = catalog::external_path(Path::new(raw_custom))?;
        if ext_path.is_file() {
            let fname = ext_path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            let (fmt, desc) = detect_plugin_manifest(&ext_path);
            let suggested = slugify(&fname);
            let already = existing_keys.contains(&fname.to_lowercase())
                || existing_keys.contains(&suggested);
            candidates.push(PluginCandidate {
                source_tool: None,
                source_tool_name: "本地文件".into(),
                path: ext_path.to_string_lossy().to_string(),
                name: fname,
                suggested_slug: suggested,
                payload_kind: "file".into(),
                format: fmt,
                description: desc,
                files: 1,
                already_managed: already,
            });
        } else if ext_path.join("plugin.json").is_file()
            || ext_path.join(".claude-plugin/plugin.json").is_file()
            || ext_path.join("gemini-extension.json").is_file()
            || ext_path.join("openclaw.plugin.json").is_file()
            || ext_path.join("plugin.yaml").is_file()
        {
            let fname = ext_path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            let (files, _) = walk_payload(&ext_path)?;
            let (fmt, desc) = detect_plugin_manifest(&ext_path);
            let suggested = slugify(&fname);
            let already = existing_keys.contains(&fname.to_lowercase())
                || existing_keys.contains(&suggested);
            candidates.push(PluginCandidate {
                source_tool: None,
                source_tool_name: "本地插件目录".into(),
                path: ext_path.to_string_lossy().to_string(),
                name: fname,
                suggested_slug: suggested,
                payload_kind: "dir".into(),
                format: fmt,
                description: desc,
                files: files.len(),
                already_managed: already,
            });
        } else {
            scan_dir(&ext_path, None);
        }
    } else {
        let tid = if target_id.trim().is_empty() {
            "global"
        } else {
            target_id.trim()
        };
        let targets = hub.config.targets(false, None)?;
        let target = targets
            .into_iter()
            .find(|t| t.id == tid)
            .ok_or_else(|| format!("找不到目标作用域：{tid}"))?;
        let homes = hub.config.homes()?;
        for tool in TOOLS {
            if let (Some(dir), _) = tool_plugin_dir(&target, tool, &homes) {
                scan_dir(&dir, Some(tool));
            }
        }
    }

    Ok(json!({ "items": candidates }))
}

fn copy_dir_filtered(src: &Path, dst: &Path) -> Result<(), String> {
    let (files, dirs) = walk_payload(src)?;
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for d in dirs {
        if let Ok(rel) = d.strip_prefix(src) {
            fs::create_dir_all(dst.join(rel)).map_err(|e| e.to_string())?;
        }
    }
    for f in files {
        let rel = f.strip_prefix(src).map_err(|e| e.to_string())?;
        let out = dst.join(rel);
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let bytes = fs::read(&f).map_err(|e| e.to_string())?;
        atomic_write_bytes(&out, &bytes)?;
    }
    Ok(())
}

pub fn import_plugin(
    hub: &Hub,
    raw_path: &str,
    slug_opt: Option<&str>,
    description_opt: Option<&str>,
    tags: &[String],
    source_tool: Option<&str>,
    assign_target: Option<&str>,
) -> Result<Value, String> {
    let src = catalog::external_path(Path::new(raw_path.trim()))?;
    let meta_stat = catalog::check_stat(&src)?;
    let raw_name = src
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .ok_or_else(|| "无效的插件路径".to_string())?;
    let install_name = check_portable_name(&raw_name)?;
    let slug = match slug_opt.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => check_slug(s)?,
        None => check_slug(&slugify(&install_name))?,
    };

    let dest_dir = catalog::repo_path(&hub.root, &["library", "plugin", &slug])?;
    if dest_dir.exists() {
        return Err(format!("Plugin 标识已存在：{slug}"));
    }

    let (detected_fmt, detected_desc) = detect_plugin_manifest(&src);
    let payload_kind = if meta_stat.is_dir() { "dir" } else { "file" };
    let clean_tags = catalog::check_tags(tags)?;
    let src_tool_clean = source_tool
        .map(str::trim)
        .filter(|t| is_valid_tool(t))
        .map(String::from);

    let staging = tempfile::Builder::new()
        .prefix(".plugin-import-")
        .tempdir_in(hub.root.join("library"))
        .map_err(|e| e.to_string())?;
    let staged_payload = staging.path().join("payload").join(&install_name);
    if payload_kind == "dir" {
        copy_dir_filtered(&src, &staged_payload)?;
    } else {
        let bytes = fs::read(&src).map_err(|e| e.to_string())?;
        atomic_write_bytes(&staged_payload, &bytes)?;
    }

    let plugin_meta = PluginMeta {
        name: install_name,
        description: description_opt
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or(detected_desc),
        payload_kind: payload_kind.into(),
        format: detected_fmt,
        tags: clean_tags,
        source_tool: src_tool_clean.clone(),
    };
    let meta_toml = toml::to_string_pretty(&plugin_meta).map_err(|e| e.to_string())?;
    atomic_write_bytes(&staging.path().join("meta.toml"), meta_toml.as_bytes())?;

    if let Some(parent) = dest_dir.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let staged_path = staging.keep();
    if let Err(e) = fs::rename(&staged_path, &dest_dir) {
        let _ = fs::remove_dir_all(&staged_path);
        return Err(e.to_string());
    }

    if let (Some(tid), Some(ref tool)) = (
        assign_target.map(str::trim).filter(|s| !s.is_empty()),
        src_tool_clean,
    ) {
        let (mut global, mut projects) = read_all_assignments(&hub.root)?;
        let list = if tid == "global" {
            global.entry(tool.clone()).or_default()
        } else {
            projects
                .entry(tid.to_string())
                .or_default()
                .entry(tool.clone())
                .or_default()
        };
        if !list.contains(&slug) {
            list.push(slug.clone());
            list.sort();
            write_all_assignments(&hub.root, &global, &projects)?;
        }
    }

    let items = list_plugins(&hub.root)?;
    let created = items
        .into_iter()
        .find(|i| i.slug == slug)
        .ok_or_else(|| "导入后读取插件失败".to_string())?;
    serde_json::to_value(created).map_err(|e| e.to_string())
}

pub fn create_plugin(
    hub: &Hub,
    raw_slug: &str,
    raw_name: &str,
    description: &str,
    format: &str,
    tags: &[String],
) -> Result<Value, String> {
    let slug = check_slug(raw_slug.trim())?;
    let fmt = match format.trim() {
        "agy" | "claude" | "gemini" | "opencode" | "openclaw" | "hermes" | "pi" | "generic" => {
            format.trim()
        }
        "" => "agy",
        other => return Err(format!("不支持的插件模板类型：{other}")),
    };
    let clean_tags = catalog::check_tags(tags)?;
    let desc = if description.trim().is_empty() {
        format!("{slug} 本地插件")
    } else {
        description.trim().to_string()
    };

    let is_single_file = matches!(fmt, "opencode" | "pi");
    let default_name = if fmt == "opencode" {
        format!("{slug}.js")
    } else if fmt == "pi" {
        format!("{slug}.ts")
    } else {
        slug.clone()
    };
    let install_name = check_portable_name(if raw_name.trim().is_empty() {
        &default_name
    } else {
        raw_name.trim()
    })?;

    let dest_dir = catalog::repo_path(&hub.root, &["library", "plugin", &slug])?;
    if dest_dir.exists() {
        return Err(format!("Plugin 标识已存在：{slug}"));
    }

    let payload_path = dest_dir.join("payload").join(&install_name);
    if is_single_file {
        let body = format!(
            "// {desc}\nexport default function register() {{\n  // 在此编写插件逻辑\n}}\n"
        );
        atomic_write_bytes(&payload_path, body.as_bytes())?;
    } else {
        fs::create_dir_all(&payload_path).map_err(|e| e.to_string())?;
        match fmt {
            "claude" => {
                let manifest = json!({
                    "name": slug,
                    "version": "1.0.0",
                    "description": desc,
                });
                atomic_write_bytes(
                    &payload_path.join(".claude-plugin").join("plugin.json"),
                    (serde_json::to_string_pretty(&manifest).unwrap() + "\n").as_bytes(),
                )?;
            }
            "gemini" => {
                let manifest = json!({
                    "name": slug,
                    "version": "1.0.0",
                    "description": desc,
                });
                atomic_write_bytes(
                    &payload_path.join("gemini-extension.json"),
                    (serde_json::to_string_pretty(&manifest).unwrap() + "\n").as_bytes(),
                )?;
            }
            "openclaw" => {
                let manifest = json!({
                    "id": slug,
                    "name": slug,
                    "version": "1.0.0",
                    "description": desc,
                });
                atomic_write_bytes(
                    &payload_path.join("openclaw.plugin.json"),
                    (serde_json::to_string_pretty(&manifest).unwrap() + "\n").as_bytes(),
                )?;
            }
            "hermes" => {
                let yaml = format!("name: {slug}\nversion: 1.0.0\ndescription: {desc}\n");
                atomic_write_bytes(&payload_path.join("plugin.yaml"), yaml.as_bytes())?;
            }
            _ => {
                let manifest = json!({
                    "name": slug,
                    "displayName": slug,
                    "version": "1.0.0",
                    "description": desc,
                });
                atomic_write_bytes(
                    &payload_path.join("plugin.json"),
                    (serde_json::to_string_pretty(&manifest).unwrap() + "\n").as_bytes(),
                )?;
            }
        }
        let readme = format!("# {slug}\n\n{desc}\n");
        atomic_write_bytes(&payload_path.join("README.md"), readme.as_bytes())?;
    }

    let meta = PluginMeta {
        name: install_name,
        description: desc,
        payload_kind: if is_single_file {
            "file".into()
        } else {
            "dir".into()
        },
        format: fmt.into(),
        tags: clean_tags,
        source_tool: None,
    };
    let meta_toml = toml::to_string_pretty(&meta).map_err(|e| e.to_string())?;
    atomic_write_bytes(&dest_dir.join("meta.toml"), meta_toml.as_bytes())?;

    let items = list_plugins(&hub.root)?;
    let created = items
        .into_iter()
        .find(|i| i.slug == slug)
        .ok_or_else(|| "创建插件失败".to_string())?;
    serde_json::to_value(created).map_err(|e| e.to_string())
}

pub fn remove_plugin(hub: &Hub, raw_slug: &str) -> Result<Value, String> {
    let slug = check_slug(raw_slug.trim())?;
    let plugin_dir = catalog::repo_path(&hub.root, &["library", "plugin", &slug])?;
    if !plugin_dir.exists() {
        return Err(format!("Plugin 不存在：{slug}"));
    }

    // Clean assignments and any active managed symlinks pointing to this plugin
    let (mut global, mut projects) = read_all_assignments(&hub.root)?;
    let mut assign_changed = false;
    for list in global.values_mut() {
        let before = list.len();
        list.retain(|s| s != &slug);
        if list.len() != before {
            assign_changed = true;
        }
    }
    for pmap in projects.values_mut() {
        for list in pmap.values_mut() {
            let before = list.len();
            list.retain(|s| s != &slug);
            if list.len() != before {
                assign_changed = true;
            }
        }
    }
    if assign_changed {
        write_all_assignments(&hub.root, &global, &projects)?;
    }

    let mut state = load_state(&hub.config.local);
    let mut state_changed = false;
    for tmap in state.links.values_mut() {
        for dests in tmap.values_mut() {
            dests.retain(|d| {
                let p = Path::new(d);
                if let Ok(raw_link) = fs::read_link(p) {
                    let resolved = if raw_link.is_absolute() {
                        raw_link
                    } else {
                        p.parent().unwrap_or_else(|| Path::new("/")).join(raw_link)
                    };
                    if resolved.starts_with(&plugin_dir) {
                        let _ = remove_symlink_only(p);
                        state_changed = true;
                        return false;
                    }
                }
                true
            });
        }
    }
    if state_changed {
        save_state(&hub.config.local, &state)?;
    }

    fs::remove_dir_all(&plugin_dir).map_err(|e| e.to_string())?;
    Ok(json!({ "removed": slug }))
}

pub fn assign(
    hub: &Hub,
    target_id: &str,
    tool: &str,
    slugs: &[String],
) -> Result<Value, String> {
    let tid = if target_id.trim().is_empty() {
        "global"
    } else {
        target_id.trim()
    };
    if !is_valid_tool(tool) {
        return Err(format!("未知工具：{tool}"));
    }
    let targets = hub.config.targets(false, None)?;
    if !targets.iter().any(|t| t.id == tid) {
        return Err(format!("找不到目标作用域：{tid}"));
    }
    let known: BTreeSet<String> = list_plugins(&hub.root)?
        .into_iter()
        .map(|p| p.slug)
        .collect();
    let mut clean = BTreeSet::new();
    for raw in slugs {
        let s = check_slug(raw.trim())?;
        if !known.contains(&s) {
            return Err(format!("Plugin 不存在：{s}"));
        }
        clean.insert(s);
    }

    let (mut global, mut projects) = read_all_assignments(&hub.root)?;
    if tid == "global" {
        global.insert(tool.to_string(), clean.into_iter().collect());
    } else {
        projects
            .entry(tid.to_string())
            .or_default()
            .insert(tool.to_string(), clean.into_iter().collect());
    }
    write_all_assignments(&hub.root, &global, &projects)?;
    status(hub, tid)
}

pub fn sync(
    hub: &Hub,
    target_id: &str,
    tool: Option<&str>,
    allow_adopt: bool,
) -> Result<Value, String> {
    let tid = if target_id.trim().is_empty() {
        "global"
    } else {
        target_id.trim()
    };
    let targets = hub.config.targets(false, None)?;
    let target = targets
        .into_iter()
        .find(|t| t.id == tid)
        .ok_or_else(|| format!("找不到目标作用域：{tid}"))?;

    if target.id != "global" && !target.path.as_deref().is_some_and(|p| !p.trim().is_empty()) {
        return Err("该项目尚未在本机绑定目录，无法同步项目级 Plugin 软链接".into());
    }

    let selected: Vec<&str> = match tool.map(str::trim).filter(|s| !s.is_empty()) {
        Some(t) => {
            if !is_valid_tool(t) {
                return Err(format!("未知工具：{t}"));
            }
            vec![t]
        }
        None => TOOLS.to_vec(),
    };

    let plugins = list_plugins(&hub.root)?;
    let by_slug: BTreeMap<&str, &PluginItem> =
        plugins.iter().map(|p| (p.slug.as_str(), p)).collect();
    let (global_assign, project_assign) = read_all_assignments(&hub.root)?;
    let empty_map = BTreeMap::new();
    let assign_for_target = if target.id == "global" {
        &global_assign
    } else {
        project_assign.get(&target.id).unwrap_or(&empty_map)
    };

    let mut state = load_state(&hub.config.local);
    let homes = hub.config.homes()?;
    let mut applied = 0usize;
    let mut errors = Vec::new();

    for t in &selected {
        let (Some(base_dir), _) = tool_plugin_dir(&target, t, &homes) else {
            continue;
        };
        let slugs = assign_for_target.get(*t).cloned().unwrap_or_default();
        let prev_dests = state
            .links
            .get(&target.id)
            .and_then(|m| m.get(*t))
            .cloned()
            .unwrap_or_default();

        let mut active_dests: Vec<String> = Vec::new();

        for slug in &slugs {
            let Some(plg) = by_slug.get(slug.as_str()) else {
                continue;
            };
            let src = hub.root.join(&plg.source);
            let dest = base_dir.join(&plg.name);
            let dest_str = dest.to_string_lossy().to_string();

            if symlink_points_to(&dest, &src) {
                active_dests.push(dest_str);
                continue;
            }

            if let Ok(meta) = fs::symlink_metadata(&dest) {
                if is_symlink_meta(&meta) && prev_dests.contains(&dest_str) {
                    if let Err(e) = remove_symlink_only(&dest) {
                        errors.push(format!("{} ({}): {e}", label(t), plg.name));
                        continue;
                    }
                } else if allow_adopt {
                    let backup_dir = hub
                        .config
                        .local
                        .join(PLUGIN_BACKUPS_DIR)
                        .join(&target.id)
                        .join(*t)
                        .join(format!(
                            "{}-{}",
                            Utc::now().format("%Y%m%dT%H%M%SZ"),
                            Uuid::new_v4().simple()
                        ));
                    if let Err(e) = fs::create_dir_all(&backup_dir) {
                        errors.push(format!("{} ({}): {e}", label(t), plg.name));
                        continue;
                    }
                    let backup_target = backup_dir.join(&plg.name);
                    if let Err(e) = fs::rename(&dest, &backup_target) {
                        errors.push(format!("{} ({}) 备份失败: {e}", label(t), plg.name));
                        continue;
                    }
                } else {
                    errors.push(format!(
                        "{} 已存在同名插件 {}，请开启「备份并接管现有插件」后重试",
                        label(t),
                        plg.name
                    ));
                    continue;
                }
            }

            match create_plugin_symlink(&dest, &src, plg.payload_kind == "dir") {
                Ok(()) => {
                    active_dests.push(dest_str);
                    applied += 1;
                }
                Err(e) => errors.push(format!("{} ({}): {e}", label(t), plg.name)),
            }
        }

        for old_dest in prev_dests {
            if !active_dests.contains(&old_dest) {
                let p = Path::new(&old_dest);
                if let Ok(meta) = fs::symlink_metadata(p) {
                    if is_symlink_meta(&meta) {
                        match remove_symlink_only(p) {
                            Ok(()) => applied += 1,
                            Err(e) => {
                                active_dests.push(old_dest);
                                errors.push(format!("{}: {e}", label(t)));
                            }
                        }
                    } else {
                        active_dests.push(old_dest);
                    }
                }
            }
        }

        state
            .links
            .entry(target.id.clone())
            .or_default()
            .insert((*t).to_string(), active_dests);
    }

    save_state(&hub.config.local, &state)?;
    if !errors.is_empty() && selected.len() == 1 {
        return Err(errors.join("；"));
    }
    let mut st = status(hub, &target.id)?;
    st["applied"] = json!(applied);
    st["sync_errors"] = json!(errors);
    Ok(st)
}
