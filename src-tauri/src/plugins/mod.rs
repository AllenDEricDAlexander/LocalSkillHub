use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use crate::catalog::{
    self, check_portable_name, check_slug, is_blocked_name, is_ignored_name, is_link,
    is_symlink_meta, walk_payload,
};
use crate::config::tool_profiles::{expand_tilde, is_valid_tool, label, TOOLS};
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
    /// "agy" | "claude" | "codex" | "gemini" | "opencode" | "openclaw" | "hermes" | "pi" | "generic"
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

fn is_internal_wrapper_name(fname: &str) -> bool {
    fname == "localskillhub-agents"
        || fname.starts_with("localskillhub-agents-")
        || fname.starts_with("localskillhub-usage")
}

fn is_portable_entry_name(name: &str) -> bool {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.ends_with('.')
        || name.ends_with(' ')
    {
        return false;
    }
    let stem = name.split('.').next().unwrap_or("").to_uppercase();
    if catalog::is_reserved_windows_name(&stem) {
        return false;
    }
    !name.chars().any(|c| {
        (c as u32) < 32
            || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
    })
}

fn walk_external_dfs(
    real_dir: &Path,
    rel_prefix: &Path,
    canon_hub: &Path,
    active_ancestors: &mut BTreeSet<PathBuf>,
    files: &mut Vec<(PathBuf, PathBuf)>,
    dirs: &mut Vec<PathBuf>,
) {
    if !active_ancestors.insert(real_dir.to_path_buf()) {
        return;
    }
    let parent_has_cargo_toml =
        fs::metadata(real_dir.join("Cargo.toml")).is_ok_and(|m| m.is_file());

    if let Ok(rd) = fs::read_dir(real_dir) {
        let mut entries: Vec<(String, PathBuf)> = rd
            .flatten()
            .map(|e| (e.file_name().to_string_lossy().to_string(), e.path()))
            .collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));

        let mut seen_folded = BTreeSet::new();
        for (name, raw_child) in entries {
            if matches!(
                name.as_str(),
                ".git" | ".svn" | ".hg" | ".agy-leader-dev-link.json"
            ) {
                continue;
            }
            if !is_portable_entry_name(&name)
                || is_ignored_name(&raw_child)
                || is_blocked_name(&raw_child)
            {
                continue;
            }
            let Ok(canon_child) = dunce::canonicalize(&raw_child) else {
                continue;
            };
            if canon_child.starts_with(canon_hub)
                || canon_hub.starts_with(&canon_child)
                || is_blocked_name(&canon_child)
            {
                continue;
            }
            let Ok(meta) = fs::metadata(&canon_child) else {
                continue;
            };
            if !meta.is_dir() && !meta.is_file() {
                continue;
            }
            if meta.is_dir() {
                if name == "target" && parent_has_cargo_toml {
                    continue;
                }
                if active_ancestors.contains(&canon_child) {
                    continue;
                }
            }
            let folded: String = name.nfc().collect::<String>().to_lowercase();
            if !seen_folded.insert(folded) {
                continue;
            }
            let rel = if rel_prefix.as_os_str().is_empty() {
                PathBuf::from(&name)
            } else {
                rel_prefix.join(&name)
            };
            if meta.is_dir() {
                dirs.push(rel.clone());
                walk_external_dfs(&canon_child, &rel, canon_hub, active_ancestors, files, dirs);
            } else {
                files.push((rel, canon_child));
            }
        }
    }

    active_ancestors.remove(real_dir);
}

pub(crate) fn walk_external_plugin_dir(
    src_dir: &Path,
    hub_root: &Path,
) -> Result<(Vec<(PathBuf, PathBuf)>, Vec<PathBuf>), String> {
    let canon_hub = dunce::canonicalize(hub_root).unwrap_or_else(|_| hub_root.to_path_buf());
    let canon_src = dunce::canonicalize(src_dir)
        .map_err(|_| format!("找不到插件目录：{}", src_dir.display()))?;
    if !canon_src.is_dir() {
        return Err(format!("插件路径不是目录：{}", src_dir.display()));
    }
    if canon_src.starts_with(&canon_hub) || canon_hub.starts_with(&canon_src) {
        return Err("拒绝扫描或导入资源库内部或包含资源库的路径".into());
    }
    let mut active_ancestors = BTreeSet::new();
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    walk_external_dfs(
        &canon_src,
        Path::new(""),
        &canon_hub,
        &mut active_ancestors,
        &mut files,
        &mut dirs,
    );
    files.sort_by(|a, b| a.0.cmp(&b.0));
    dirs.sort();
    Ok((files, dirs))
}

fn strip_jsonc(raw: &str) -> String {
    let src = raw.trim_start_matches('\u{feff}');
    let mut pass1 = String::with_capacity(src.len());
    let mut chars = src.chars().peekable();
    let mut in_str = false;
    while let Some(ch) = chars.next() {
        if in_str {
            pass1.push(ch);
            if ch == '\\' {
                if let Some(escaped) = chars.next() {
                    pass1.push(escaped);
                }
            } else if ch == '"' {
                in_str = false;
            }
        } else if ch == '"' {
            in_str = true;
            pass1.push(ch);
        } else if ch == '/' {
            match chars.peek().copied() {
                Some('/') => {
                    chars.next();
                    for c in chars.by_ref() {
                        if c == '\n' {
                            pass1.push('\n');
                            break;
                        }
                    }
                }
                Some('*') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '*' && chars.peek() == Some(&'/') {
                            chars.next();
                            break;
                        }
                        if c == '\n' {
                            pass1.push('\n');
                        }
                    }
                }
                _ => pass1.push(ch),
            }
        } else {
            pass1.push(ch);
        }
    }

    let p1_chars: Vec<char> = pass1.chars().collect();
    let mut out = String::with_capacity(pass1.len());
    let mut i = 0;
    let mut in_str2 = false;
    while i < p1_chars.len() {
        let ch = p1_chars[i];
        if in_str2 {
            out.push(ch);
            if ch == '\\' && i + 1 < p1_chars.len() {
                i += 1;
                out.push(p1_chars[i]);
            } else if ch == '"' {
                in_str2 = false;
            }
        } else if ch == '"' {
            in_str2 = true;
            out.push(ch);
        } else if ch == ',' {
            let mut j = i + 1;
            while j < p1_chars.len() && p1_chars[j].is_whitespace() {
                j += 1;
            }
            if j < p1_chars.len() && matches!(p1_chars[j], '}' | ']') {
                // Omit trailing comma before `}` or `]`
            } else {
                out.push(ch);
            }
        } else {
            out.push(ch);
        }
        i += 1;
    }
    out
}

fn parse_jsonc_value(raw: &str) -> Result<Value, String> {
    let trimmed = raw.trim_start_matches('\u{feff}');
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Ok(v);
    }
    let cleaned = strip_jsonc(trimmed);
    serde_json::from_str::<Value>(&cleaned).map_err(|e| e.to_string())
}

/// Dedicated plugin manifests: `(relative_path, format, is_json, owner_tool)`.
/// Plain `package.json` is intentionally excluded so generic Node repositories are not misclassified.
const DEDICATED_MANIFESTS: &[(&str, &str, bool, &str)] = &[
    (".claude-plugin/plugin.json", "claude", true, "claude"),
    (".codex-plugin/plugin.json", "codex", true, "codex"),
    ("gemini-extension.json", "gemini", true, "gemini"),
    ("openclaw.plugin.json", "openclaw", true, "openclaw"),
    (".antigravity-plugin/plugin.json", "agy", true, "agy"),
    (".gemini-plugin/plugin.json", "agy", true, "agy"),
    (".hermes-plugin/plugin.yaml", "hermes", false, "hermes"),
    ("kimi.plugin.json", "generic", true, "kimi"),
    (".kimi-plugin/plugin.json", "generic", true, "kimi"),
    (".codebuddy-plugin/plugin.json", "generic", true, "workbuddy"),
    (".workbuddy-plugin/plugin.json", "generic", true, "workbuddy"),
    ("plugin.json", "agy", true, "agy"),
    ("plugin.yaml", "hermes", false, "hermes"),
];

fn clean_lexical_path(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn extract_leading_script_comment(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    text.lines().map(str::trim).find_map(|l| {
        if l.starts_with("//") || l.starts_with('*') {
            let cleaned = l
                .trim_start_matches('/')
                .trim_start_matches('*')
                .trim_end_matches("*/")
                .trim();
            if !cleaned.is_empty() {
                return Some(cleaned.to_string());
            }
        } else if l.starts_with("/*") {
            let cleaned = l
                .trim_start_matches('/')
                .trim_start_matches('*')
                .trim_end_matches("*/")
                .trim_end_matches('*')
                .trim();
            if !cleaned.is_empty() {
                return Some(cleaned.to_string());
            }
        }
        None
    })
}

fn inspect_plugin_manifest(path: &Path, hint_tool: Option<&str>) -> (String, String, Option<String>) {
    if fs::metadata(path).is_ok_and(|m| m.is_file()) {
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let fmt = if ext == "ts" { "pi" } else { "opencode" };
        let desc = extract_leading_script_comment(path)
            .unwrap_or_else(|| "单文件脚本扩展插件".into());
        return (fmt.into(), desc, None);
    }

    let ht = hint_tool.map(str::trim).filter(|s| !s.is_empty());
    let mut ordered: Vec<(&str, &str, bool)> = Vec::with_capacity(DEDICATED_MANIFESTS.len());
    if let Some(hint) = ht {
        for &(rel, fmt, is_json, owner) in DEDICATED_MANIFESTS {
            if owner == hint {
                ordered.push((rel, fmt, is_json));
            }
        }
        for &(rel, fmt, is_json, owner) in DEDICATED_MANIFESTS {
            if owner != hint {
                ordered.push((rel, fmt, is_json));
            }
        }
    } else {
        for &(rel, fmt, is_json, _) in DEDICATED_MANIFESTS {
            ordered.push((rel, fmt, is_json));
        }
    }

    for (rel, fmt, is_json) in ordered {
        let manifest = rel
            .split('/')
            .fold(path.to_path_buf(), |acc, seg| acc.join(seg));
        if !fs::metadata(&manifest).is_ok_and(|m| m.is_file()) {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&manifest) else {
            continue;
        };
        if is_json {
            if let Ok(val) = parse_jsonc_value(&raw) {
                if !val.is_object() {
                    continue;
                }
                let m_name = val
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                let desc = [
                    val.get("description").and_then(Value::as_str),
                    val.pointer("/interface/shortDescription")
                        .and_then(Value::as_str),
                    val.get("displayName").and_then(Value::as_str),
                    val.pointer("/interface/displayName")
                        .and_then(Value::as_str),
                ]
                .into_iter()
                .flatten()
                .map(str::trim)
                .find(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("{fmt} 插件包"));
                return (fmt.into(), desc, m_name);
            }
        } else if let Ok(val) = serde_yaml::from_str::<serde_yaml::Value>(&raw) {
            if let Some(map) = val.as_mapping() {
                let yaml_str = |k: &str| -> Option<&str> {
                    map.get(serde_yaml::Value::String(k.into()))
                        .and_then(serde_yaml::Value::as_str)
                };
                let iface_str = |k: &str| -> Option<&str> {
                    map.get(serde_yaml::Value::String("interface".into()))
                        .and_then(serde_yaml::Value::as_mapping)
                        .and_then(|im| im.get(serde_yaml::Value::String(k.into())))
                        .and_then(serde_yaml::Value::as_str)
                };
                let m_name = yaml_str("name")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                let desc = [
                    yaml_str("description"),
                    iface_str("shortDescription"),
                    yaml_str("displayName"),
                    iface_str("displayName"),
                ]
                .into_iter()
                .flatten()
                .map(str::trim)
                .find(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| "Hermes 插件包".into());
                return (fmt.into(), desc, m_name);
            }
        }
    }

    let mut pkg_found = false;
    let mut pkg_name: Option<String> = None;
    let mut pkg_desc: Option<String> = None;
    let pkg_manifest = path.join("package.json");
    if fs::metadata(&pkg_manifest).is_ok_and(|m| m.is_file()) {
        if let Ok(raw) = fs::read_to_string(&pkg_manifest) {
            if let Ok(val) = parse_jsonc_value(&raw) {
                if val.is_object() {
                    pkg_found = true;
                    pkg_name = val
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from);
                    pkg_desc = [
                        val.get("description").and_then(Value::as_str),
                        val.pointer("/interface/shortDescription")
                            .and_then(Value::as_str),
                        val.get("displayName").and_then(Value::as_str),
                        val.pointer("/interface/displayName")
                            .and_then(Value::as_str),
                    ]
                    .into_iter()
                    .flatten()
                    .map(str::trim)
                    .find(|s| !s.is_empty())
                    .map(String::from);
                }
            }
        }
    }

    if matches!(ht, Some("pi" | "omp")) {
        let idx = path.join("index.ts");
        if fs::metadata(&idx).is_ok_and(|m| m.is_file()) {
            let desc = pkg_desc
                .or_else(|| extract_leading_script_comment(&idx))
                .unwrap_or_else(|| "pi 插件包".into());
            return ("pi".into(), desc, pkg_name);
        }
    } else if ht == Some("opencode") {
        for entry_file in ["index.js", "index.ts", "index.mjs"] {
            let idx = path.join(entry_file);
            if fs::metadata(&idx).is_ok_and(|m| m.is_file()) {
                let desc = pkg_desc
                    .or_else(|| extract_leading_script_comment(&idx))
                    .unwrap_or_else(|| "opencode 插件包".into());
                return ("opencode".into(), desc, pkg_name);
            }
        }
    }

    if pkg_found {
        return (
            "generic".into(),
            pkg_desc.unwrap_or_else(|| "generic 插件包".into()),
            pkg_name,
        );
    }

    ("generic".into(), "本地插件目录".into(), None)
}

pub(crate) fn detect_plugin_manifest_with_hint(
    path: &Path,
    hint_tool: Option<&str>,
) -> (String, String) {
    let (fmt, desc, _) = inspect_plugin_manifest(path, hint_tool);
    (fmt, desc)
}

fn has_recognized_plugin_manifest(dir: &Path) -> bool {
    DEDICATED_MANIFESTS.iter().any(|(rel, _, _, _)| {
        let p = rel
            .split('/')
            .fold(dir.to_path_buf(), |acc, seg| acc.join(seg));
        fs::metadata(&p).is_ok_and(|m| m.is_file())
    })
}

fn detect_primary_manifest_tool(dir: &Path) -> Option<&'static str> {
    let mut first_existing_owner: Option<&'static str> = None;
    for &(rel, _, is_json, owner) in DEDICATED_MANIFESTS {
        let p = rel
            .split('/')
            .fold(dir.to_path_buf(), |acc, seg| acc.join(seg));
        if !fs::metadata(&p).is_ok_and(|m| m.is_file()) {
            continue;
        }
        if first_existing_owner.is_none() {
            first_existing_owner = Some(owner);
        }
        if let Ok(raw) = fs::read_to_string(&p) {
            let valid = if is_json {
                parse_jsonc_value(&raw).is_ok_and(|v| v.is_object())
            } else {
                serde_yaml::from_str::<serde_yaml::Value>(&raw).is_ok_and(|v| v.is_mapping())
            };
            if valid {
                return Some(owner);
            }
        }
    }
    first_existing_owner
}

fn parse_semver_prefix(s: &str) -> Option<(u64, u64, u64)> {
    let body = s
        .strip_prefix('v')
        .or_else(|| s.strip_prefix('V'))
        .unwrap_or(s);
    if !body.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        return None;
    }
    let parts: Vec<&str> = body.split('.').collect();
    if parts.len() < 2 {
        return None;
    }
    if parts[0].is_empty() || !parts[0].chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let major: u64 = parts[0].parse().ok()?;

    let parse_last_num = |seg: &str| -> Option<u64> {
        let digits_len = seg.chars().take_while(|c| c.is_ascii_digit()).count();
        if digits_len == 0 {
            return None;
        }
        let rest = &seg[digits_len..];
        if !rest.is_empty() && !rest.starts_with('-') && !rest.starts_with('+') {
            return None;
        }
        seg[..digits_len].parse().ok()
    };

    if parts.len() == 2 {
        let minor = parse_last_num(parts[1])?;
        return Some((major, minor, 0));
    }
    if parts[1].is_empty() || !parts[1].chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let minor: u64 = parts[1].parse().ok()?;
    let patch = if parts[2].chars().all(|c| c.is_ascii_digit()) && !parts[2].is_empty() {
        parts[2].parse().ok()?
    } else {
        parse_last_num(parts[2])?
    };
    Some((major, minor, patch))
}

fn dir_mtime(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).and_then(|m| m.modified()).ok()
}

fn compare_version_dirs(
    a_name: &str,
    a_path: &Path,
    b_name: &str,
    b_path: &Path,
) -> std::cmp::Ordering {
    match (parse_semver_prefix(a_name), parse_semver_prefix(b_name)) {
        (Some(sa), Some(sb)) => sa
            .cmp(&sb)
            .then_with(|| dir_mtime(a_path).cmp(&dir_mtime(b_path)))
            .then_with(|| a_name.cmp(b_name)),
        _ => dir_mtime(a_path)
            .cmp(&dir_mtime(b_path))
            .then_with(|| a_name.cmp(b_name)),
    }
}

fn pick_latest_version_subdir(plugin_dir: &Path, canon_hub: &Path) -> Option<(String, PathBuf)> {
    let rd = fs::read_dir(plugin_dir).ok()?;
    let mut best: Option<(String, PathBuf)> = None;
    for entry in rd.flatten() {
        let ver_name = entry.file_name().to_string_lossy().to_string();
        if ver_name.starts_with('.') {
            continue;
        }
        let ver_path = entry.path();
        let Ok(canon_ver) = dunce::canonicalize(&ver_path) else {
            continue;
        };
        if !canon_ver.is_dir()
            || canon_ver.starts_with(canon_hub)
            || canon_hub.starts_with(&canon_ver)
        {
            continue;
        }
        match &best {
            None => best = Some((ver_name, ver_path)),
            Some((cur_name, cur_path)) => {
                if compare_version_dirs(&ver_name, &ver_path, cur_name, cur_path)
                    == std::cmp::Ordering::Greater
                {
                    best = Some((ver_name, ver_path));
                }
            }
        }
    }
    best
}

fn cache_parent_plugin_name(path: &Path) -> Option<String> {
    let plugin_dir = path.parent()?;
    let plugin_seg = plugin_dir.file_name()?.to_string_lossy();
    if plugin_seg.is_empty() {
        return None;
    }

    let parent2 = plugin_dir.parent()?;
    let parent2_seg = parent2.file_name()?.to_string_lossy();

    if let Some(parent3) = parent2.parent() {
        let parent3_seg = parent3.file_name()?.to_string_lossy();
        // `.../cache/<marketplace>/<plugin>/<version>`
        if parent3_seg == "cache" && !parent2_seg.is_empty() {
            return check_portable_name(&plugin_seg).ok();
        }
        // `.../installed-plugins/<marketplace>/<plugin>/<version>` (`<marketplace> != "_direct"`)
        if parent3_seg == "installed-plugins" && !parent2_seg.is_empty() && parent2_seg != "_direct"
        {
            return check_portable_name(&plugin_seg).ok();
        }
        // `.../marketplaces/<publisher>/plugins/<plugin>/<version>`
        if parent2_seg == "plugins" && !parent3_seg.is_empty() {
            if let Some(parent4) = parent3.parent() {
                if parent4.file_name()?.to_string_lossy() == "marketplaces" {
                    return check_portable_name(&plugin_seg).ok();
                }
            }
        }
    }
    None
}

fn is_agy_marketplace_version_path(path: &Path) -> bool {
    let Some(plugin_dir) = path.parent() else {
        return false;
    };
    let Some(plugins_dir) = plugin_dir.parent() else {
        return false;
    };
    let Some(pub_dir) = plugins_dir.parent() else {
        return false;
    };
    let Some(mkt_dir) = pub_dir.parent() else {
        return false;
    };
    plugins_dir.file_name().is_some_and(|s| s == "plugins")
        && mkt_dir.file_name().is_some_and(|s| s == "marketplaces")
}

fn is_copilot_direct_plugin_path(path: &Path) -> bool {
    let Some(direct_dir) = path.parent() else {
        return false;
    };
    let Some(inst_dir) = direct_dir.parent() else {
        return false;
    };
    direct_dir.file_name().is_some_and(|s| s == "_direct")
        && inst_dir.file_name().is_some_and(|s| s == "installed-plugins")
}

fn looks_like_version_or_hash(name: &str) -> bool {
    if parse_semver_prefix(name).is_some() {
        return true;
    }
    let body = name
        .strip_prefix('v')
        .or_else(|| name.strip_prefix('V'))
        .unwrap_or(name);
    if !body.is_empty() && body.chars().all(|c| c.is_ascii_digit()) {
        return true;
    }
    (7..=64).contains(&name.len())
        && name.chars().all(|c| c.is_ascii_hexdigit())
        && name.chars().any(|c| c.is_ascii_digit())
}

fn infer_plugin_install_name(
    logical_src: &Path,
    canon_src: &Path,
    manifest_name: Option<&str>,
) -> Result<String, String> {
    if is_copilot_direct_plugin_path(logical_src) || is_copilot_direct_plugin_path(canon_src) {
        if let Some(m_name) = manifest_name.and_then(|n| check_portable_name(n).ok()) {
            return Ok(m_name);
        }
    }
    if let Some(cache_name) =
        cache_parent_plugin_name(logical_src).or_else(|| cache_parent_plugin_name(canon_src))
    {
        return Ok(cache_name);
    }
    if is_agy_marketplace_version_path(logical_src) || is_agy_marketplace_version_path(canon_src) {
        if let Some(m_name) = manifest_name.and_then(|n| check_portable_name(n).ok()) {
            return Ok(m_name);
        }
    }
    let raw_leaf = logical_src
        .file_name()
        .or_else(|| canon_src.file_name())
        .map(|s| s.to_string_lossy().to_string())
        .ok_or_else(|| "无效的插件路径".to_string())?;
    if looks_like_version_or_hash(&raw_leaf) {
        if let Some(m_name) = manifest_name.and_then(|n| check_portable_name(n).ok()) {
            return Ok(m_name);
        }
        if let Some(parent_name) = logical_src
            .parent()
            .and_then(|p| p.file_name())
            .map(|s| s.to_string_lossy().to_string())
            .filter(|n| {
                !matches!(
                    n.as_str(),
                    "plugins"
                        | "plugin"
                        | "extensions"
                        | "cache"
                        | "marketplaces"
                        | "data"
                        | "plugin-data"
                        | "managed"
                        | "installed-plugins"
                        | "_direct"
                )
            })
            .and_then(|n| check_portable_name(&n).ok())
        {
            return Ok(parent_name);
        }
    }
    check_portable_name(&raw_leaf).or_else(|e| {
        manifest_name
            .and_then(|n| check_portable_name(n).ok())
            .ok_or(e)
    })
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

fn scan_marketplace_cache_dir(
    cache_dir: &Path,
    src_tool: &str,
    excluded_marketplaces: &[&str],
    hub_root: &Path,
    canon_hub: &Path,
    existing_keys: &BTreeSet<String>,
) -> Vec<PluginCandidate> {
    let Ok(canon_cache) = dunce::canonicalize(cache_dir) else {
        return Vec::new();
    };
    if !canon_cache.is_dir()
        || canon_cache.starts_with(canon_hub)
        || canon_hub.starts_with(&canon_cache)
    {
        return Vec::new();
    }
    let Ok(mkt_rd) = fs::read_dir(cache_dir) else {
        return Vec::new();
    };
    let mut mkt_entries: Vec<(String, PathBuf)> = mkt_rd
        .flatten()
        .map(|e| (e.file_name().to_string_lossy().to_string(), e.path()))
        .collect();
    mkt_entries.sort_by(|a, b| a.0.cmp(&b.0));

    let mut by_key: BTreeMap<String, (Option<SystemTime>, String, PathBuf, PluginCandidate)> =
        BTreeMap::new();

    for (mkt_name, mkt_path) in mkt_entries {
        if mkt_name.starts_with('.') || excluded_marketplaces.contains(&mkt_name.as_str()) {
            continue;
        }
        let Ok(canon_mkt) = dunce::canonicalize(&mkt_path) else {
            continue;
        };
        if !canon_mkt.is_dir()
            || canon_mkt.starts_with(canon_hub)
            || canon_hub.starts_with(&canon_mkt)
        {
            continue;
        }
        let Ok(plg_rd) = fs::read_dir(&mkt_path) else {
            continue;
        };
        let mut plg_entries: Vec<(String, PathBuf)> = plg_rd
            .flatten()
            .map(|e| (e.file_name().to_string_lossy().to_string(), e.path()))
            .collect();
        plg_entries.sort_by(|a, b| a.0.cmp(&b.0));

        for (plugin_dir_name, plugin_dir_path) in plg_entries {
            if plugin_dir_name.starts_with('.') || is_internal_wrapper_name(&plugin_dir_name) {
                continue;
            }
            let Ok(canon_plg) = dunce::canonicalize(&plugin_dir_path) else {
                continue;
            };
            if !canon_plg.is_dir()
                || canon_plg.starts_with(canon_hub)
                || canon_hub.starts_with(&canon_plg)
            {
                continue;
            }
            let Some((ver_name, ver_path)) =
                pick_latest_version_subdir(&plugin_dir_path, canon_hub)
            else {
                continue;
            };
            let Ok((files, _)) = walk_external_plugin_dir(&ver_path, hub_root) else {
                continue;
            };
            if files.is_empty() {
                continue;
            }
            let (fmt, desc, manifest_name) = inspect_plugin_manifest(&ver_path, Some(src_tool));
            let Some(cand_name) = check_portable_name(&plugin_dir_name)
                .ok()
                .or_else(|| manifest_name.as_deref().and_then(|n| check_portable_name(n).ok()))
            else {
                continue;
            };
            if is_internal_wrapper_name(&cand_name) {
                continue;
            }
            let suggested = slugify(&cand_name);
            let already = existing_keys.contains(&cand_name.to_lowercase())
                || existing_keys.contains(&suggested);
            let cand = PluginCandidate {
                source_tool: Some(src_tool.into()),
                source_tool_name: label(src_tool).to_string(),
                path: ver_path.to_string_lossy().to_string(),
                name: cand_name,
                suggested_slug: suggested.clone(),
                payload_kind: "dir".into(),
                format: fmt,
                description: desc,
                files: files.len(),
                already_managed: already,
            };
            let mtime = dir_mtime(&ver_path);
            let should_replace = match by_key.get(&suggested) {
                None => true,
                Some((prev_mtime, prev_ver_name, prev_ver_path, _)) => {
                    match mtime.cmp(prev_mtime) {
                        std::cmp::Ordering::Greater => true,
                        std::cmp::Ordering::Less => false,
                        std::cmp::Ordering::Equal => {
                            compare_version_dirs(&ver_name, &ver_path, prev_ver_name, prev_ver_path)
                                == std::cmp::Ordering::Greater
                        }
                    }
                }
            };
            if should_replace {
                by_key.insert(suggested, (mtime, ver_name, ver_path, cand));
            }
        }
    }

    by_key.into_values().map(|(_, _, _, c)| c).collect()
}

fn ordered_scan_tools(hub: &Hub) -> Vec<&'static str> {
    let mut out = Vec::with_capacity(TOOLS.len());
    let mut seen = BTreeSet::new();
    if let Ok(ord) = hub.config.order() {
        for raw in &ord.tools {
            let trimmed = raw.trim();
            if let Some(&static_tool) = TOOLS.iter().find(|&&t| t == trimmed) {
                if seen.insert(static_tool) {
                    out.push(static_tool);
                }
            }
        }
    }
    for &t in &TOOLS {
        if seen.insert(t) {
            out.push(t);
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn build_plugin_candidate_at_path(
    path: &Path,
    src_tool: Option<&str>,
    preferred_name: Option<&str>,
    prefer_manifest_name: bool,
    hub_root: &Path,
    canon_hub: &Path,
    existing_keys: &BTreeSet<String>,
) -> Option<PluginCandidate> {
    let raw_fname = path.file_name()?.to_string_lossy().to_string();
    if is_internal_wrapper_name(&raw_fname) || is_ignored_name(path) || is_blocked_name(path) {
        return None;
    }
    let canon = dunce::canonicalize(path).ok()?;
    if canon.starts_with(canon_hub) || canon_hub.starts_with(&canon) || is_blocked_name(&canon) {
        return None;
    }
    let meta = fs::metadata(&canon).ok()?;
    let (payload_kind, files_count) = if meta.is_dir() {
        let (files, _) = walk_external_plugin_dir(path, hub_root).ok()?;
        if files.is_empty() {
            return None;
        }
        ("dir", files.len())
    } else if meta.is_file() {
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "js" | "ts" | "mjs") {
            return None;
        }
        ("file", 1)
    } else {
        return None;
    };

    let (fmt, desc, manifest_name) = inspect_plugin_manifest(path, src_tool);
    let cand_name = if let Some(pref) = preferred_name.and_then(|n| check_portable_name(n).ok()) {
        pref
    } else if payload_kind == "dir" {
        if prefer_manifest_name {
            manifest_name
                .as_deref()
                .and_then(|n| check_portable_name(n).ok())
                .or_else(|| infer_plugin_install_name(path, &canon, manifest_name.as_deref()).ok())
                .or_else(|| check_portable_name(&slugify(&raw_fname)).ok())?
        } else {
            infer_plugin_install_name(path, &canon, manifest_name.as_deref()).ok()?
        }
    } else {
        check_portable_name(&raw_fname).ok()?
    };

    if is_internal_wrapper_name(&cand_name) {
        return None;
    }
    let suggested = slugify(&cand_name);
    let already =
        existing_keys.contains(&cand_name.to_lowercase()) || existing_keys.contains(&suggested);

    Some(PluginCandidate {
        source_tool: src_tool.map(String::from),
        source_tool_name: src_tool.map(label).unwrap_or("本地插件目录").to_string(),
        path: path.to_string_lossy().to_string(),
        name: cand_name,
        suggested_slug: suggested,
        payload_kind: payload_kind.into(),
        format: fmt,
        description: desc,
        files: files_count,
        already_managed: already,
    })
}

#[allow(clippy::too_many_arguments)]
fn scan_installed_plugins_json(
    json_path: &Path,
    src_tool: &str,
    is_global_file: bool,
    target_is_global: bool,
    target_project_canon: Option<&Path>,
    home_dir: &Path,
    hub_root: &Path,
    canon_hub: &Path,
    existing_keys: &BTreeSet<String>,
) -> Vec<PluginCandidate> {
    if !fs::metadata(json_path).is_ok_and(|m| m.is_file()) {
        return Vec::new();
    }
    let Ok(raw) = fs::read_to_string(json_path) else {
        return Vec::new();
    };
    let Ok(val) = parse_jsonc_value(&raw) else {
        return Vec::new();
    };
    let Some(plugins_obj) = val
        .get("plugins")
        .and_then(Value::as_object)
        .or_else(|| val.as_object())
    else {
        return Vec::new();
    };
    let base_dir = json_path.parent().unwrap_or_else(|| Path::new("/"));
    let mut out = Vec::new();

    let matches_project_path = |raw_proj: &str, expected_canon: &Path| -> bool {
        let expanded = expand_tilde(raw_proj.trim(), home_dir);
        if let Ok(c) = dunce::canonicalize(&expanded) {
            return c == expected_canon;
        }
        catalog::absolute_path(&expanded) == expected_canon
    };

    for (plugin_key, entry_val) in plugins_obj {
        let records: Vec<&serde_json::Map<String, Value>> = match entry_val {
            Value::Array(arr) => arr.iter().filter_map(Value::as_object).collect(),
            Value::Object(obj) if obj.contains_key("installPath") => vec![obj],
            _ => continue,
        };

        for inst in records {
            let scope = inst
                .get("scope")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let raw_proj = inst
                .get("projectPath")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());

            if target_is_global {
                if !matches!(scope, None | Some("user")) {
                    continue;
                }
            } else {
                let Some(proj_canon) = target_project_canon else {
                    continue;
                };
                if is_global_file {
                    if !matches!(scope, Some("project" | "local")) {
                        continue;
                    }
                    let Some(rp) = raw_proj else {
                        continue;
                    };
                    if !matches_project_path(rp, proj_canon) {
                        continue;
                    }
                } else if let Some(rp) = raw_proj {
                    if !matches_project_path(rp, proj_canon) {
                        continue;
                    }
                } else if scope == Some("user") {
                    continue;
                }
            }

            let Some(raw_install) = inst
                .get("installPath")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let expanded_install = expand_tilde(raw_install, home_dir);
            let install_path = clean_lexical_path(&if expanded_install.is_absolute() {
                expanded_install
            } else {
                base_dir.join(expanded_install)
            });
            let Ok(canon_install) = dunce::canonicalize(&install_path) else {
                continue;
            };
            if canon_install.starts_with(canon_hub) || canon_hub.starts_with(&canon_install) {
                continue;
            }
            let Ok(eff_meta) = fs::metadata(&canon_install) else {
                continue;
            };
            let (payload_kind, files_count) = if eff_meta.is_dir() {
                let Ok((files, _)) = walk_external_plugin_dir(&install_path, hub_root) else {
                    continue;
                };
                if files.is_empty() {
                    continue;
                }
                ("dir", files.len())
            } else if eff_meta.is_file() {
                let ext = install_path
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if !matches!(ext.as_str(), "js" | "ts" | "mjs") {
                    continue;
                }
                ("file", 1)
            } else {
                continue;
            };

            let (fmt, desc, manifest_name) =
                inspect_plugin_manifest(&install_path, Some(src_tool));
            let key_prefix = plugin_key
                .split('@')
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .and_then(|s| check_portable_name(s).ok());
            let Some(cand_name) = key_prefix
                .or_else(|| manifest_name.as_deref().and_then(|n| check_portable_name(n).ok()))
                .or_else(|| {
                    cache_parent_plugin_name(&install_path)
                        .or_else(|| cache_parent_plugin_name(&canon_install))
                })
                .or_else(|| {
                    install_path
                        .parent()
                        .and_then(|p| p.file_name())
                        .map(|s| s.to_string_lossy().to_string())
                        .filter(|n| {
                            !matches!(
                                n.as_str(),
                                "plugins"
                                    | "plugin"
                                    | "extensions"
                                    | "cache"
                                    | "marketplaces"
                                    | "data"
                                    | "plugin-data"
                                    | "managed"
                                    | "installed-plugins"
                                    | "_direct"
                            )
                        })
                        .and_then(|n| check_portable_name(&n).ok())
                })
                .or_else(|| {
                    install_path
                        .file_name()
                        .map(|s| s.to_string_lossy().to_string())
                        .filter(|n| !looks_like_version_or_hash(n))
                        .and_then(|n| check_portable_name(&n).ok())
                })
            else {
                continue;
            };
            if is_internal_wrapper_name(&cand_name) {
                continue;
            }
            let suggested = slugify(&cand_name);
            let already = existing_keys.contains(&cand_name.to_lowercase())
                || existing_keys.contains(&suggested);
            out.push(PluginCandidate {
                source_tool: Some(src_tool.into()),
                source_tool_name: label(src_tool).to_string(),
                path: install_path.to_string_lossy().to_string(),
                name: cand_name,
                suggested_slug: suggested,
                payload_kind: payload_kind.into(),
                format: fmt,
                description: desc,
                files: files_count,
                already_managed: already,
            });
        }
    }

    out
}

#[allow(clippy::too_many_arguments)]
fn scan_claude_style_dir_extras(
    plugins_dir: &Path,
    src_tool: &str,
    is_global_file: bool,
    target_is_global: bool,
    target_project_canon: Option<&Path>,
    home_dir: &Path,
    hub_root: &Path,
    canon_hub: &Path,
    existing_keys: &BTreeSet<String>,
    push: &mut dyn FnMut(PluginCandidate),
) {
    let installed_json = plugins_dir.join("installed_plugins.json");
    if fs::metadata(&installed_json).is_ok_and(|m| m.is_file()) {
        for cand in scan_installed_plugins_json(
            &installed_json,
            src_tool,
            is_global_file,
            target_is_global,
            target_project_canon,
            home_dir,
            hub_root,
            canon_hub,
            existing_keys,
        ) {
            push(cand);
        }
    } else if (!is_global_file || target_is_global) && plugins_dir.join("cache").exists() {
        for cand in scan_marketplace_cache_dir(
            &plugins_dir.join("cache"),
            src_tool,
            &[],
            hub_root,
            canon_hub,
            existing_keys,
        ) {
            push(cand);
        }
    }
}

fn read_agy_deleted_plugins(sync_state_files: &[PathBuf]) -> BTreeSet<String> {
    let mut deleted = BTreeSet::new();
    for state_path in sync_state_files {
        if !fs::metadata(state_path).is_ok_and(|m| m.is_file()) {
            continue;
        }
        let Ok(raw) = fs::read_to_string(state_path) else {
            continue;
        };
        let Ok(val) = parse_jsonc_value(&raw) else {
            continue;
        };
        let Some(plugins_obj) = val.get("plugins").and_then(Value::as_object) else {
            continue;
        };
        for (key, entry) in plugins_obj {
            if entry.get("deleted").and_then(Value::as_bool) == Some(true) {
                let k = key.trim().to_lowercase();
                if !k.is_empty() {
                    deleted.insert(k);
                }
            }
        }
    }
    deleted
}

fn is_agy_plugin_deleted(
    deleted_plugins: &BTreeSet<String>,
    publisher: &str,
    plugin: &str,
) -> bool {
    if deleted_plugins.is_empty() {
        return false;
    }
    let plg = plugin.trim().to_lowercase();
    let pub_low = publisher.trim().to_lowercase();
    deleted_plugins.contains(&plg)
        || deleted_plugins.contains(&format!("{plg}@{pub_low}"))
        || deleted_plugins.contains(&format!("{pub_low}/{plg}"))
        || deleted_plugins.contains(&format!("{pub_low}:{plg}"))
}

fn scan_agy_marketplace_caches(
    gemini_roots: &[PathBuf],
    deleted_plugins: &BTreeSet<String>,
    hub_root: &Path,
    canon_hub: &Path,
    existing_keys: &BTreeSet<String>,
) -> Vec<PluginCandidate> {
    let mut visited_mkt_dirs = BTreeSet::new();
    let mut by_lower_name: BTreeMap<String, (Option<SystemTime>, String, PathBuf, PluginCandidate)> =
        BTreeMap::new();

    for gemini_root in gemini_roots {
        for variant in ["antigravity", "antigravity-cli", "antigravity-ide"] {
            let mkt_root = gemini_root.join(variant).join("cache").join("marketplaces");
            let Ok(canon_mkt_root) = dunce::canonicalize(&mkt_root) else {
                continue;
            };
            if !canon_mkt_root.is_dir()
                || canon_mkt_root.starts_with(canon_hub)
                || canon_hub.starts_with(&canon_mkt_root)
                || !visited_mkt_dirs.insert(canon_mkt_root)
            {
                continue;
            }
            let Ok(pub_rd) = fs::read_dir(&mkt_root) else {
                continue;
            };
            let mut pub_entries: Vec<(String, PathBuf)> = pub_rd
                .flatten()
                .map(|e| (e.file_name().to_string_lossy().to_string(), e.path()))
                .collect();
            pub_entries.sort_by(|a, b| a.0.cmp(&b.0));

            for (pub_name, pub_path) in pub_entries {
                if pub_name.starts_with('.') {
                    continue;
                }
                let Ok(canon_pub) = dunce::canonicalize(&pub_path) else {
                    continue;
                };
                if !canon_pub.is_dir()
                    || canon_pub.starts_with(canon_hub)
                    || canon_hub.starts_with(&canon_pub)
                {
                    continue;
                }
                let plugins_container = pub_path.join("plugins");
                let Ok(canon_container) = dunce::canonicalize(&plugins_container) else {
                    continue;
                };
                if !canon_container.is_dir()
                    || canon_container.starts_with(canon_hub)
                    || canon_hub.starts_with(&canon_container)
                {
                    continue;
                }
                let Ok(plg_rd) = fs::read_dir(&plugins_container) else {
                    continue;
                };
                let mut plg_entries: Vec<(String, PathBuf)> = plg_rd
                    .flatten()
                    .map(|e| (e.file_name().to_string_lossy().to_string(), e.path()))
                    .collect();
                plg_entries.sort_by(|a, b| a.0.cmp(&b.0));

                for (plugin_name, plugin_path) in plg_entries {
                    if plugin_name.starts_with('.')
                        || is_internal_wrapper_name(&plugin_name)
                        || is_agy_plugin_deleted(deleted_plugins, &pub_name, &plugin_name)
                    {
                        continue;
                    }
                    let Ok(canon_plg) = dunce::canonicalize(&plugin_path) else {
                        continue;
                    };
                    if !canon_plg.is_dir()
                        || canon_plg.starts_with(canon_hub)
                        || canon_hub.starts_with(&canon_plg)
                    {
                        continue;
                    }
                    let Some((ver_name, ver_path)) =
                        pick_latest_version_subdir(&plugin_path, canon_hub)
                    else {
                        continue;
                    };
                    let Ok((files, _)) = walk_external_plugin_dir(&ver_path, hub_root) else {
                        continue;
                    };
                    if files.is_empty() {
                        continue;
                    }
                    let (fmt, desc, manifest_name) =
                        inspect_plugin_manifest(&ver_path, Some("agy"));
                    let Some(cand_name) = check_portable_name(&plugin_name)
                        .ok()
                        .or_else(|| {
                            manifest_name
                                .as_deref()
                                .and_then(|n| check_portable_name(n).ok())
                        })
                    else {
                        continue;
                    };
                    if is_internal_wrapper_name(&cand_name)
                        || is_agy_plugin_deleted(deleted_plugins, &pub_name, &cand_name)
                    {
                        continue;
                    }
                    let lower_key = cand_name.to_lowercase();
                    let suggested = slugify(&cand_name);
                    let already = existing_keys.contains(&lower_key)
                        || existing_keys.contains(&suggested);
                    let cand = PluginCandidate {
                        source_tool: Some("agy".into()),
                        source_tool_name: label("agy").to_string(),
                        path: ver_path.to_string_lossy().to_string(),
                        name: cand_name,
                        suggested_slug: suggested,
                        payload_kind: "dir".into(),
                        format: fmt,
                        description: desc,
                        files: files.len(),
                        already_managed: already,
                    };
                    let mtime = dir_mtime(&ver_path);
                    let should_replace = match by_lower_name.get(&lower_key) {
                        None => true,
                        Some((prev_mtime, prev_ver_name, prev_ver_path, _)) => {
                            match mtime.cmp(prev_mtime) {
                                std::cmp::Ordering::Greater => true,
                                std::cmp::Ordering::Less => false,
                                std::cmp::Ordering::Equal => {
                                    compare_version_dirs(
                                        &ver_name,
                                        &ver_path,
                                        prev_ver_name,
                                        prev_ver_path,
                                    ) == std::cmp::Ordering::Greater
                                }
                            }
                        }
                    };
                    if should_replace {
                        by_lower_name.insert(lower_key, (mtime, ver_name, ver_path, cand));
                    }
                }
            }
        }
    }

    by_lower_name.into_values().map(|(_, _, _, c)| c).collect()
}

struct AgyConfigDirective {
    raw_path: String,
    include_only: Vec<String>,
    exclude: Vec<String>,
}

fn parse_agy_string_list(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}

fn parse_agy_directives(val: Option<&Value>) -> Vec<AgyConfigDirective> {
    let Some(arr) = val.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        match item {
            Value::String(s) if !s.trim().is_empty() => {
                out.push(AgyConfigDirective {
                    raw_path: s.trim().to_string(),
                    include_only: Vec::new(),
                    exclude: Vec::new(),
                });
            }
            Value::Object(obj) => {
                let Some(p) = obj
                    .get("path")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let include_only =
                    parse_agy_string_list(obj.get("include_only").or_else(|| obj.get("includeOnly")));
                let exclude = parse_agy_string_list(obj.get("exclude"));
                out.push(AgyConfigDirective {
                    raw_path: p.to_string(),
                    include_only,
                    exclude,
                });
            }
            _ => {}
        }
    }
    out
}

fn agy_config_base_dir(config_path: &Path, root_base_override: Option<&Path>) -> PathBuf {
    if let Some(ov) = root_base_override {
        return ov.to_path_buf();
    }
    if let Some(cfg_dir) = config_path.parent() {
        if let Some(dir_name) = cfg_dir.file_name().and_then(|s| s.to_str()) {
            if matches!(dir_name, ".agents" | "_agents" | ".agent" | "_agent") {
                if let Some(proj_root) = cfg_dir.parent() {
                    return proj_root.to_path_buf();
                }
            }
        }
        return cfg_dir.to_path_buf();
    }
    PathBuf::from("/")
}

fn resolve_agy_config_path(raw: &str, base_dir: &Path, home_dir: &Path) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let resolved = if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        expand_tilde(trimmed, home_dir)
    } else {
        let p = Path::new(trimmed);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            base_dir.join(p)
        }
    };
    Some(clean_lexical_path(&resolved))
}

fn normalize_agy_filter_pat(raw: &str) -> String {
    let s = raw.trim().replace('\\', "/");
    let s = s.strip_prefix("./").unwrap_or(&s);
    s.trim_matches('/').to_string()
}

fn path_to_posix(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

fn matches_agy_exclude(
    exclude: &[String],
    names: &[&str],
    rel_subpaths: &[String],
    full_paths: &[&Path],
) -> bool {
    for raw_pat in exclude {
        let pat = normalize_agy_filter_pat(raw_pat);
        if pat.is_empty() {
            continue;
        }
        if names.iter().any(|n| *n == pat) {
            return true;
        }
        let suffix = format!("/{pat}");
        if rel_subpaths
            .iter()
            .any(|r| r == &pat || r.ends_with(&suffix))
        {
            return true;
        }
        if full_paths.iter().any(|fp| {
            let pos = path_to_posix(fp).trim_end_matches('/').to_string();
            pos == pat || pos.ends_with(&suffix)
        }) {
            return true;
        }
    }
    false
}

fn matches_agy_include_only(
    include_only: &[String],
    names: &[&str],
    rel_subpaths: &[String],
) -> bool {
    if include_only.is_empty() {
        return true;
    }
    for raw_pat in include_only {
        let pat = normalize_agy_filter_pat(raw_pat);
        if pat.is_empty() {
            continue;
        }
        if names.iter().any(|n| *n == pat) {
            return true;
        }
        if rel_subpaths.iter().any(|r| r == &pat) {
            return true;
        }
    }
    false
}

#[allow(clippy::too_many_arguments)]
fn collect_agy_config_candidates(
    config_path: &Path,
    root_base_override: Option<&Path>,
    depth: usize,
    visited_configs: &mut BTreeSet<PathBuf>,
    home_dir: &Path,
    hub_root: &Path,
    canon_hub: &Path,
    existing_keys: &BTreeSet<String>,
) -> Vec<(PluginCandidate, Vec<String>)> {
    if depth > 8 || !fs::metadata(config_path).is_ok_and(|m| m.is_file()) {
        return Vec::new();
    }
    let Ok(canon_cfg) = dunce::canonicalize(config_path) else {
        return Vec::new();
    };
    if canon_cfg.starts_with(canon_hub)
        || canon_hub.starts_with(&canon_cfg)
        || !visited_configs.insert(canon_cfg.clone())
    {
        return Vec::new();
    }

    let result = (|| -> Vec<(PluginCandidate, Vec<String>)> {
        let Ok(raw) = fs::read_to_string(config_path) else {
            return Vec::new();
        };
        let Ok(val) = parse_jsonc_value(&raw) else {
            return Vec::new();
        };
        let Some(obj) = val.as_object() else {
            return Vec::new();
        };

        let base_dir = agy_config_base_dir(config_path, root_base_override);
        let mut collected: Vec<(PluginCandidate, Vec<String>)> = Vec::new();

        // 1. Process `inherits` recursively (depth <= 8, guarded by `visited_configs`)
        for inh in parse_agy_directives(obj.get("inherits")) {
            let Some(mut inh_path) = resolve_agy_config_path(&inh.raw_path, &base_dir, home_dir)
            else {
                continue;
            };
            if fs::metadata(&inh_path).is_ok_and(|m| m.is_dir()) {
                inh_path = inh_path.join("plugins.json");
            }
            let inherited_items = collect_agy_config_candidates(
                &inh_path,
                None,
                depth + 1,
                visited_configs,
                home_dir,
                hub_root,
                canon_hub,
                existing_keys,
            );
            for (cand, mut rels) in inherited_items {
                let cand_path = PathBuf::from(&cand.path);
                let canon_cand =
                    dunce::canonicalize(&cand_path).unwrap_or_else(|_| cand_path.clone());
                if let Ok(rel_cur) = cand_path.strip_prefix(&base_dir) {
                    let s = normalize_agy_filter_pat(&path_to_posix(rel_cur));
                    if !s.is_empty() && !rels.contains(&s) {
                        rels.push(s);
                    }
                }
                let leaf = cand_path
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default();
                let names = [cand.name.as_str(), leaf.as_str()];
                if matches_agy_exclude(
                    &inh.exclude,
                    &names,
                    &rels,
                    &[cand_path.as_path(), canon_cand.as_path()],
                ) {
                    continue;
                }
                if !matches_agy_include_only(&inh.include_only, &names, &rels) {
                    continue;
                }
                collected.push((cand, rels));
            }
        }

        // 2. Process `entries`
        for ent in parse_agy_directives(obj.get("entries")) {
            let Some(entry_path) = resolve_agy_config_path(&ent.raw_path, &base_dir, home_dir)
            else {
                continue;
            };
            let Ok(canon_entry) = dunce::canonicalize(&entry_path) else {
                continue;
            };
            if canon_entry.starts_with(canon_hub) || canon_hub.starts_with(&canon_entry) {
                continue;
            }
            let Ok(entry_meta) = fs::metadata(&canon_entry) else {
                continue;
            };

            let mut entry_rels = Vec::new();
            let raw_rel_norm = normalize_agy_filter_pat(&ent.raw_path);
            if !raw_rel_norm.is_empty() && !Path::new(&ent.raw_path).is_absolute() && !ent.raw_path.starts_with('~') {
                entry_rels.push(raw_rel_norm);
            }
            if let Ok(stripped) = entry_path.strip_prefix(&base_dir) {
                let s = normalize_agy_filter_pat(&path_to_posix(stripped));
                if !s.is_empty() && !entry_rels.contains(&s) {
                    entry_rels.push(s);
                }
            }

            if entry_meta.is_file()
                || (entry_meta.is_dir() && has_recognized_plugin_manifest(&entry_path))
            {
                let Some(cand) = build_plugin_candidate_at_path(
                    &entry_path,
                    Some("agy"),
                    None,
                    true,
                    hub_root,
                    canon_hub,
                    existing_keys,
                ) else {
                    continue;
                };
                let leaf = entry_path
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default();
                let names = [cand.name.as_str(), leaf.as_str()];
                if matches_agy_exclude(
                    &ent.exclude,
                    &names,
                    &entry_rels,
                    &[entry_path.as_path(), canon_entry.as_path()],
                ) {
                    continue;
                }
                if !ent.include_only.is_empty()
                    && !matches_agy_include_only(&ent.include_only, &names, &entry_rels)
                {
                    continue;
                }
                collected.push((cand, entry_rels));
            } else if entry_meta.is_dir() {
                let mut seen_sub_canons = BTreeSet::new();
                if let Ok(rd) = fs::read_dir(&entry_path) {
                    let mut children: Vec<(String, PathBuf)> = rd
                        .flatten()
                        .map(|e| (e.file_name().to_string_lossy().to_string(), e.path()))
                        .collect();
                    children.sort_by(|a, b| a.0.cmp(&b.0));

                    for (child_name, child_raw_path) in children {
                        if child_name.starts_with('.')
                            || matches!(
                                child_name.as_str(),
                                "cache" | "marketplaces" | "data" | "plugin-data" | "managed"
                            )
                            || is_internal_wrapper_name(&child_name)
                            || is_ignored_name(&child_raw_path)
                            || is_blocked_name(&child_raw_path)
                        {
                            continue;
                        }
                        let child_path = clean_lexical_path(&child_raw_path);
                        let Ok(canon_child) = dunce::canonicalize(&child_path) else {
                            continue;
                        };
                        if canon_child.starts_with(canon_hub)
                            || canon_hub.starts_with(&canon_child)
                            || is_blocked_name(&canon_child)
                        {
                            continue;
                        }

                        let mut child_rels = vec![child_name.clone()];
                        for er in &entry_rels {
                            let joined = format!("{er}/{child_name}");
                            if !child_rels.contains(&joined) {
                                child_rels.push(joined);
                            }
                        }
                        if let Ok(stripped) = child_path.strip_prefix(&base_dir) {
                            let s = normalize_agy_filter_pat(&path_to_posix(stripped));
                            if !s.is_empty() && !child_rels.contains(&s) {
                                child_rels.push(s);
                            }
                        }

                        let Some(cand) = build_plugin_candidate_at_path(
                            &child_path,
                            Some("agy"),
                            Some(&child_name),
                            false,
                            hub_root,
                            canon_hub,
                            existing_keys,
                        ) else {
                            continue;
                        };
                        let names = [child_name.as_str(), cand.name.as_str()];
                        if !matches_agy_include_only(&ent.include_only, &names, &child_rels) {
                            continue;
                        }
                        if matches_agy_exclude(
                            &ent.exclude,
                            &names,
                            &child_rels,
                            &[child_path.as_path(), canon_child.as_path()],
                        ) {
                            continue;
                        }
                        seen_sub_canons.insert(canon_child);
                        collected.push((cand, child_rels));
                    }
                }

                // Support multi-segment relative subpaths in `include_only` (e.g. `"sub/plugin-a"`)
                for raw_inc in &ent.include_only {
                    let pat = normalize_agy_filter_pat(raw_inc);
                    if !pat.contains('/') || pat.split('/').any(|seg| seg.is_empty() || seg == "." || seg == "..") {
                        continue;
                    }
                    let sub_path = clean_lexical_path(
                        &pat.split('/')
                            .fold(entry_path.clone(), |acc, seg| acc.join(seg)),
                    );
                    let Ok(canon_sub) = dunce::canonicalize(&sub_path) else {
                        continue;
                    };
                    if seen_sub_canons.contains(&canon_sub)
                        || canon_sub.starts_with(canon_hub)
                        || canon_hub.starts_with(&canon_sub)
                    {
                        continue;
                    }
                    let mut sub_rels = vec![pat.clone()];
                    for er in &entry_rels {
                        let joined = format!("{er}/{pat}");
                        if !sub_rels.contains(&joined) {
                            sub_rels.push(joined);
                        }
                    }
                    if let Ok(stripped) = sub_path.strip_prefix(&base_dir) {
                        let s = normalize_agy_filter_pat(&path_to_posix(stripped));
                        if !s.is_empty() && !sub_rels.contains(&s) {
                            sub_rels.push(s);
                        }
                    }
                    let Some(cand) = build_plugin_candidate_at_path(
                        &sub_path,
                        Some("agy"),
                        None,
                        false,
                        hub_root,
                        canon_hub,
                        existing_keys,
                    ) else {
                        continue;
                    };
                    let leaf = sub_path
                        .file_name()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_default();
                    let names = [leaf.as_str(), cand.name.as_str()];
                    if matches_agy_exclude(
                        &ent.exclude,
                        &names,
                        &sub_rels,
                        &[sub_path.as_path(), canon_sub.as_path()],
                    ) {
                        continue;
                    }
                    seen_sub_canons.insert(canon_sub);
                    collected.push((cand, sub_rels));
                }
            }
        }

        collected
    })();

    visited_configs.remove(&canon_cfg);
    result
}

fn scan_agy_plugins_json(
    config_path: &Path,
    root_base_override: Option<&Path>,
    home_dir: &Path,
    hub_root: &Path,
    canon_hub: &Path,
    existing_keys: &BTreeSet<String>,
) -> Vec<PluginCandidate> {
    let mut visited_configs = BTreeSet::new();
    collect_agy_config_candidates(
        config_path,
        root_base_override,
        0,
        &mut visited_configs,
        home_dir,
        hub_root,
        canon_hub,
        existing_keys,
    )
    .into_iter()
    .map(|(c, _)| c)
    .collect()
}

fn scan_copilot_installed_plugins(
    installed_dir: &Path,
    hub_root: &Path,
    canon_hub: &Path,
    existing_keys: &BTreeSet<String>,
) -> Vec<PluginCandidate> {
    let Ok(canon_inst) = dunce::canonicalize(installed_dir) else {
        return Vec::new();
    };
    if !canon_inst.is_dir()
        || canon_inst.starts_with(canon_hub)
        || canon_hub.starts_with(&canon_inst)
    {
        return Vec::new();
    }
    let Ok(bucket_rd) = fs::read_dir(installed_dir) else {
        return Vec::new();
    };
    let mut buckets: Vec<(String, PathBuf)> = bucket_rd
        .flatten()
        .map(|e| (e.file_name().to_string_lossy().to_string(), e.path()))
        .collect();
    buckets.sort_by(|a, b| a.0.cmp(&b.0));

    let mut out = Vec::new();

    for (bucket_name, bucket_path) in buckets {
        // Skip hidden `.*` directories while keeping `"_direct"` (which starts with `_`).
        if bucket_name.starts_with('.') {
            continue;
        }
        let Ok(canon_bucket) = dunce::canonicalize(&bucket_path) else {
            continue;
        };
        if !canon_bucket.is_dir()
            || canon_bucket.starts_with(canon_hub)
            || canon_hub.starts_with(&canon_bucket)
        {
            continue;
        }
        let Ok(entry_rd) = fs::read_dir(&bucket_path) else {
            continue;
        };
        let mut entries: Vec<(String, PathBuf)> = entry_rd
            .flatten()
            .map(|e| (e.file_name().to_string_lossy().to_string(), e.path()))
            .collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));

        for (entry_name, entry_path) in entries {
            if entry_name.starts_with('.') || is_internal_wrapper_name(&entry_name) {
                continue;
            }
            let Ok(canon_entry) = dunce::canonicalize(&entry_path) else {
                continue;
            };
            if !canon_entry.is_dir()
                || canon_entry.starts_with(canon_hub)
                || canon_hub.starts_with(&canon_entry)
            {
                continue;
            }

            if bucket_name == "_direct" {
                if let Some(cand) = build_plugin_candidate_at_path(
                    &entry_path,
                    Some("copilot"),
                    None,
                    true,
                    hub_root,
                    canon_hub,
                    existing_keys,
                ) {
                    out.push(cand);
                }
            } else {
                let target_path = if has_recognized_plugin_manifest(&entry_path) {
                    entry_path.clone()
                } else {
                    // Check if `<entry>` contains version subdirectories with recognized manifests
                    let mut best_ver: Option<(String, PathBuf)> = None;
                    if let Ok(sub_rd) = fs::read_dir(&entry_path) {
                        for sub in sub_rd.flatten() {
                            let sub_name = sub.file_name().to_string_lossy().to_string();
                            if sub_name.starts_with('.') {
                                continue;
                            }
                            let sub_path = sub.path();
                            let Ok(canon_sub) = dunce::canonicalize(&sub_path) else {
                                continue;
                            };
                            if !canon_sub.is_dir()
                                || canon_sub.starts_with(canon_hub)
                                || canon_hub.starts_with(&canon_sub)
                                || !has_recognized_plugin_manifest(&sub_path)
                            {
                                continue;
                            }
                            match &best_ver {
                                None => best_ver = Some((sub_name, sub_path)),
                                Some((cur_name, cur_path)) => {
                                    if compare_version_dirs(
                                        &sub_name, &sub_path, cur_name, cur_path,
                                    ) == std::cmp::Ordering::Greater
                                    {
                                        best_ver = Some((sub_name, sub_path));
                                    }
                                }
                            }
                        }
                    }
                    best_ver.map(|(_, p)| p).unwrap_or(entry_path)
                };

                if let Some(cand) = build_plugin_candidate_at_path(
                    &target_path,
                    Some("copilot"),
                    Some(&entry_name),
                    true,
                    hub_root,
                    canon_hub,
                    existing_keys,
                ) {
                    out.push(cand);
                }
            }
        }
    }

    out
}

fn scan_kimi_installed_json(
    plugins_dir: &Path,
    home_dir: &Path,
    hub_root: &Path,
    canon_hub: &Path,
    existing_keys: &BTreeSet<String>,
) -> Vec<PluginCandidate> {
    let installed_path = plugins_dir.join("installed.json");
    if !fs::metadata(&installed_path).is_ok_and(|m| m.is_file()) {
        return Vec::new();
    }
    let Ok(raw) = fs::read_to_string(&installed_path) else {
        return Vec::new();
    };
    let Ok(val) = parse_jsonc_value(&raw) else {
        return Vec::new();
    };

    let managed_canon = dunce::canonicalize(plugins_dir.join("managed")).ok();
    let mut records: Vec<(Option<&str>, &serde_json::Map<String, Value>)> = Vec::new();

    fn push_kimi_container<'a>(
        v: &'a Value,
        out: &mut Vec<(Option<&'a str>, &'a serde_json::Map<String, Value>)>,
    ) {
        match v {
            Value::Array(arr) => {
                for item in arr {
                    if let Some(obj) = item.as_object() {
                        out.push((None, obj));
                    }
                }
            }
            Value::Object(map) => {
                for (k, entry) in map {
                    match entry {
                        Value::Object(obj) => out.push((Some(k.as_str()), obj)),
                        Value::Array(arr) => {
                            for item in arr {
                                if let Some(obj) = item.as_object() {
                                    out.push((Some(k.as_str()), obj));
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    match &val {
        Value::Array(_) => push_kimi_container(&val, &mut records),
        Value::Object(root_obj) => {
            if let Some(plgs) = root_obj.get("plugins") {
                push_kimi_container(plgs, &mut records);
            }
            if let Some(inst) = root_obj.get("installed") {
                push_kimi_container(inst, &mut records);
            }
            if let Some(items) = root_obj.get("items") {
                push_kimi_container(items, &mut records);
            }
            for (k, v) in root_obj {
                if matches!(k.as_str(), "plugins" | "installed" | "items") {
                    continue;
                }
                if let Some(obj) = v.as_object() {
                    if obj.contains_key("path")
                        || obj.contains_key("installPath")
                        || obj.contains_key("dir")
                    {
                        records.push((Some(k.as_str()), obj));
                    }
                }
            }
        }
        _ => {}
    }

    let mut out = Vec::new();
    for (key_opt, obj) in records {
        let Some(raw_p) = ["path", "installPath", "dir"]
            .into_iter()
            .find_map(|field| obj.get(field).and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let expanded = expand_tilde(raw_p, home_dir);
        let resolved = clean_lexical_path(&if expanded.is_absolute() {
            expanded
        } else {
            plugins_dir.join(expanded)
        });
        let Ok(canon_p) = dunce::canonicalize(&resolved) else {
            continue;
        };
        if !canon_p.is_dir()
            || canon_p.starts_with(canon_hub)
            || canon_hub.starts_with(&canon_p)
        {
            continue;
        }
        if managed_canon
            .as_ref()
            .is_some_and(|cm| canon_p.starts_with(cm))
        {
            continue;
        }
        let pref_name = obj
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|s| check_portable_name(s).ok())
            .or_else(|| {
                key_opt
                    .and_then(|k| k.split('@').next())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .and_then(|s| check_portable_name(s).ok())
            });
        if let Some(cand) = build_plugin_candidate_at_path(
            &resolved,
            Some("kimi"),
            pref_name.as_deref(),
            true,
            hub_root,
            canon_hub,
            existing_keys,
        ) {
            out.push(cand);
        }
    }
    out
}

enum GrokConfigTarget {
    Direct(PluginCandidate),
    ScanDir(PathBuf),
}

fn collect_grok_config_toml_targets(
    grok_home: &Path,
    home_dir: &Path,
    hub_root: &Path,
    canon_hub: &Path,
    existing_keys: &BTreeSet<String>,
) -> Vec<GrokConfigTarget> {
    let cfg_path = grok_home.join("config.toml");
    if !fs::metadata(&cfg_path).is_ok_and(|m| m.is_file()) {
        return Vec::new();
    }
    let Ok(raw) = fs::read_to_string(&cfg_path) else {
        return Vec::new();
    };
    let Ok(val) = toml::from_str::<toml::Value>(&raw) else {
        return Vec::new();
    };
    let Some(plugins_tbl) = val.get("plugins").and_then(toml::Value::as_table) else {
        return Vec::new();
    };

    let mut raw_paths: Vec<&str> = Vec::new();
    for key in ["paths", "dirs"] {
        if let Some(arr) = plugins_tbl.get(key).and_then(toml::Value::as_array) {
            for item in arr {
                if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    raw_paths.push(s);
                }
            }
        }
    }

    let mut out = Vec::new();
    for raw_p in raw_paths {
        let expanded = expand_tilde(raw_p, home_dir);
        let resolved = clean_lexical_path(&if expanded.is_absolute() {
            expanded
        } else {
            grok_home.join(expanded)
        });
        let Ok(canon_p) = dunce::canonicalize(&resolved) else {
            continue;
        };
        if canon_p.starts_with(canon_hub) || canon_hub.starts_with(&canon_p) {
            continue;
        }
        let Ok(meta) = fs::metadata(&canon_p) else {
            continue;
        };
        if meta.is_file() || (meta.is_dir() && has_recognized_plugin_manifest(&resolved)) {
            if let Some(cand) = build_plugin_candidate_at_path(
                &resolved,
                Some("grok"),
                None,
                true,
                hub_root,
                canon_hub,
                existing_keys,
            ) {
                out.push(GrokConfigTarget::Direct(cand));
            }
        } else if meta.is_dir() {
            out.push(GrokConfigTarget::ScanDir(resolved));
        }
    }
    out
}

pub fn scan_local(hub: &Hub, target_id: &str, custom_path: Option<&str>) -> Result<Value, String> {
    let existing = list_plugins(&hub.root)?;
    let existing_keys: BTreeSet<String> = existing
        .iter()
        .flat_map(|p| [p.slug.to_lowercase(), p.name.to_lowercase()])
        .collect();
    let canon_hub = dunce::canonicalize(&hub.root).unwrap_or_else(|_| hub.root.clone());

    let mut candidates = Vec::new();
    let mut seen_candidates: BTreeSet<(Option<String>, PathBuf)> = BTreeSet::new();
    let mut seen_canon_paths: BTreeSet<PathBuf> = BTreeSet::new();

    let mut push_candidate = |cand: PluginCandidate| {
        let key_path =
            dunce::canonicalize(Path::new(&cand.path)).unwrap_or_else(|_| PathBuf::from(&cand.path));
        if seen_candidates.insert((cand.source_tool.clone(), key_path.clone())) {
            seen_canon_paths.insert(key_path);
            candidates.push(cand);
        }
    };

    let scan_dir = |dir: &Path, src_tool: Option<&str>, push: &mut dyn FnMut(PluginCandidate)| {
        let Ok(canon_dir) = dunce::canonicalize(dir) else {
            return;
        };
        if !canon_dir.is_dir()
            || canon_dir.starts_with(&canon_hub)
            || canon_hub.starts_with(&canon_dir)
        {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        let mut sorted_entries: Vec<(String, PathBuf)> = entries
            .flatten()
            .map(|e| (e.file_name().to_string_lossy().to_string(), e.path()))
            .collect();
        sorted_entries.sort_by(|a, b| a.0.cmp(&b.0));

        for (fname, p) in sorted_entries {
            if fname.starts_with('.')
                || is_internal_wrapper_name(&fname)
                || is_ignored_name(&p)
                || is_blocked_name(&p)
            {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            let eff_meta = if is_symlink_meta(&meta) {
                let Ok(resolved) = dunce::canonicalize(&p) else {
                    continue;
                };
                if resolved.starts_with(&canon_hub)
                    || canon_hub.starts_with(&resolved)
                    || is_blocked_name(&resolved)
                {
                    continue;
                }
                let Ok(target_meta) = fs::metadata(&resolved) else {
                    continue;
                };
                target_meta
            } else {
                meta
            };

            let payload_kind = if eff_meta.is_dir() {
                if matches!(
                    fname.as_str(),
                    "cache" | "marketplaces" | "data" | "plugin-data" | "managed"
                ) {
                    continue;
                }
                "dir"
            } else if eff_meta.is_file() {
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
                match walk_external_plugin_dir(&p, &hub.root) {
                    Ok((f, _)) if !f.is_empty() => f.len(),
                    _ => continue,
                }
            } else {
                1
            };
            let (fmt, desc) = detect_plugin_manifest_with_hint(&p, src_tool);
            let suggested = slugify(&fname);
            let already = existing_keys.contains(&fname.to_lowercase())
                || existing_keys.contains(&suggested);
            push(PluginCandidate {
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
        let ext_path = catalog::absolute_path(Path::new(raw_custom));
        if !ext_path.is_absolute()
            || catalog::has_parent_dir_component(&ext_path)
            || ext_path.parent().is_none()
        {
            return Err("请指定完整的资源路径".into());
        }
        let canon_ext = dunce::canonicalize(&ext_path)
            .map_err(|_| format!("路径不存在：{}", ext_path.display()))?;
        if canon_ext.starts_with(&canon_hub) || canon_hub.starts_with(&canon_ext) {
            return Err("拒绝扫描资源库内部或包含资源库的路径".into());
        }
        let ext_meta = fs::metadata(&canon_ext).map_err(|e| e.to_string())?;
        if ext_meta.is_file() {
            if is_blocked_name(&ext_path)
                || is_blocked_name(&canon_ext)
                || is_ignored_name(&ext_path)
                || is_ignored_name(&canon_ext)
            {
                return Err(format!("不能导入此文件：{}", ext_path.display()));
            }
            let fname = ext_path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            let (fmt, desc) = detect_plugin_manifest_with_hint(&ext_path, None);
            let suggested = slugify(&fname);
            let already = existing_keys.contains(&fname.to_lowercase())
                || existing_keys.contains(&suggested);
            push_candidate(PluginCandidate {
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
        } else if has_recognized_plugin_manifest(&ext_path) {
            let (files, _) = walk_external_plugin_dir(&ext_path, &hub.root)?;
            if files.is_empty() {
                return Err("插件目录为空或无可导入的安全文件".into());
            }
            let (fmt, desc, manifest_name) = inspect_plugin_manifest(&ext_path, None);
            let fname = infer_plugin_install_name(&ext_path, &canon_ext, manifest_name.as_deref())
                .unwrap_or_else(|_| {
                    ext_path
                        .file_name()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_default()
                });
            let suggested = slugify(&fname);
            let already = existing_keys.contains(&fname.to_lowercase())
                || existing_keys.contains(&suggested);
            push_candidate(PluginCandidate {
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
            scan_dir(&ext_path, None, &mut push_candidate);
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

        let project_root_opt: Option<PathBuf> = if target.id != "global" {
            target
                .path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        } else {
            None
        };
        let project_canon_opt: Option<PathBuf> = project_root_opt.as_ref().map(|p| {
            dunce::canonicalize(p).unwrap_or_else(|_| catalog::absolute_path(p))
        });

        let ordered_tools = ordered_scan_tools(hub);
        for tool in ordered_tools {
            let (primary_dir, _) = tool_plugin_dir(&target, tool, &homes);
            if let Some(ref dir) = primary_dir {
                scan_dir(dir, Some(tool), &mut push_candidate);
            }

            match tool {
                "agy" => {
                    if target.id == "global" {
                        let agy_home = homes
                            .get("agy")
                            .cloned()
                            .unwrap_or_else(|| hub.config.home.join(".gemini").join("config"));
                        let mut gemini_roots = Vec::new();
                        if let Some(parent) = homes.get("agy").and_then(|p| p.parent()) {
                            gemini_roots.push(parent.to_path_buf());
                        }
                        let default_gemini = hub.config.home.join(".gemini");
                        if !gemini_roots.iter().any(|r| r == &default_gemini) {
                            gemini_roots.push(default_gemini);
                        }

                        // Extra global Antigravity plugin directories
                        let mut extra_dirs = Vec::new();
                        for gr in &gemini_roots {
                            extra_dirs.push(gr.join("antigravity-cli").join("plugins"));
                            extra_dirs.push(gr.join("plugins"));
                        }
                        extra_dirs.push(hub.config.home.join(".agents").join("plugins"));
                        for extra in extra_dirs {
                            if primary_dir.as_ref() != Some(&extra) {
                                scan_dir(&extra, Some("agy"), &mut push_candidate);
                            }
                        }

                        // Marketplace caches filtered by `remote_plugin_sync_state.json`
                        let mut sync_state_files = vec![agy_home.join("remote_plugin_sync_state.json")];
                        let fallback_agy_home = hub.config.home.join(".gemini").join("config");
                        if fallback_agy_home != agy_home {
                            sync_state_files
                                .push(fallback_agy_home.join("remote_plugin_sync_state.json"));
                        }
                        let deleted_plugins = read_agy_deleted_plugins(&sync_state_files);
                        for cand in scan_agy_marketplace_caches(
                            &gemini_roots,
                            &deleted_plugins,
                            &hub.root,
                            &canon_hub,
                            &existing_keys,
                        ) {
                            push_candidate(cand);
                        }

                        // Declared global `<agy_home>/plugins.json`
                        let global_cfg = agy_home.join("plugins.json");
                        for cand in scan_agy_plugins_json(
                            &global_cfg,
                            Some(&agy_home),
                            &hub.config.home,
                            &hub.root,
                            &canon_hub,
                            &existing_keys,
                        ) {
                            push_candidate(cand);
                        }
                    } else if let Some(ref proj) = project_root_opt {
                        for rel in ["_agents/plugins", ".agent/plugins", "_agent/plugins"] {
                            let extra = rel
                                .split('/')
                                .fold(proj.clone(), |acc, part| acc.join(part));
                            scan_dir(&extra, Some("agy"), &mut push_candidate);
                        }
                        for cfg_rel in [
                            ".agents/plugins.json",
                            "_agents/plugins.json",
                            ".agent/plugins.json",
                            "_agent/plugins.json",
                        ] {
                            let cfg_file = cfg_rel
                                .split('/')
                                .fold(proj.clone(), |acc, part| acc.join(part));
                            for cand in scan_agy_plugins_json(
                                &cfg_file,
                                Some(proj),
                                &hub.config.home,
                                &hub.root,
                                &canon_hub,
                                &existing_keys,
                            ) {
                                push_candidate(cand);
                            }
                        }
                    }
                }
                "opencode" => {
                    if target.id == "global" {
                        if let Some(oh) = homes.get("opencode") {
                            scan_dir(&oh.join("plugin"), Some("opencode"), &mut push_candidate);
                        }
                    } else if let Some(ref proj) = project_root_opt {
                        scan_dir(
                            &proj.join(".opencode").join("plugin"),
                            Some("opencode"),
                            &mut push_candidate,
                        );
                    }
                }
                "pi" => {
                    if target.id == "global" {
                        let extra = hub.config.home.join(".pi").join("extensions");
                        if primary_dir.as_ref() != Some(&extra) {
                            scan_dir(&extra, Some("pi"), &mut push_candidate);
                        }
                    }
                }
                "omp" => {
                    if target.id != "global" {
                        if let Some(ref proj) = project_root_opt {
                            let extra = proj.join(".omp").join("agent").join("extensions");
                            if primary_dir.as_ref() != Some(&extra) {
                                scan_dir(&extra, Some("omp"), &mut push_candidate);
                            }
                        }
                    }
                }
                "copilot" => {
                    if target.id == "global" {
                        if let Some(ch) = homes.get("copilot") {
                            for cand in scan_copilot_installed_plugins(
                                &ch.join("installed-plugins"),
                                &hub.root,
                                &canon_hub,
                                &existing_keys,
                            ) {
                                push_candidate(cand);
                            }
                        }
                    }
                }
                "kimi" => {
                    let mut kimi_dirs = Vec::new();
                    if let Some(ref dir) = primary_dir {
                        kimi_dirs.push(dir.clone());
                    }
                    if target.id == "global" {
                        let extra = hub.config.home.join(".kimi-code").join("plugins");
                        if !kimi_dirs.contains(&extra) {
                            scan_dir(&extra, Some("kimi"), &mut push_candidate);
                            kimi_dirs.push(extra);
                        }
                    } else if let Some(ref proj) = project_root_opt {
                        let extra = proj.join(".kimi-code").join("plugins");
                        if !kimi_dirs.contains(&extra) {
                            scan_dir(&extra, Some("kimi"), &mut push_candidate);
                            kimi_dirs.push(extra);
                        }
                    }
                    for kdir in &kimi_dirs {
                        scan_dir(&kdir.join("managed"), Some("kimi"), &mut push_candidate);
                        for cand in scan_kimi_installed_json(
                            kdir,
                            &hub.config.home,
                            &hub.root,
                            &canon_hub,
                            &existing_keys,
                        ) {
                            push_candidate(cand);
                        }
                    }
                }
                "workbuddy" => {
                    if target.id == "global" {
                        let mut wb_dirs = Vec::new();
                        if let Some(ref dir) = primary_dir {
                            wb_dirs.push(dir.clone());
                        }
                        let cb_dir = hub.config.home.join(".codebuddy").join("plugins");
                        if !wb_dirs.contains(&cb_dir) {
                            scan_dir(&cb_dir, Some("workbuddy"), &mut push_candidate);
                            wb_dirs.push(cb_dir);
                        }
                        for dir in &wb_dirs {
                            scan_claude_style_dir_extras(
                                dir,
                                "workbuddy",
                                true,
                                true,
                                None,
                                &hub.config.home,
                                &hub.root,
                                &canon_hub,
                                &existing_keys,
                                &mut push_candidate,
                            );
                        }
                    } else if let (Some(ref proj), Some(ref proj_canon)) =
                        (&project_root_opt, &project_canon_opt)
                    {
                        let mut global_wb_dirs = Vec::new();
                        if let Some(wh) = homes.get("workbuddy") {
                            global_wb_dirs.push(wh.join("plugins"));
                        }
                        let global_cb = hub.config.home.join(".codebuddy").join("plugins");
                        if !global_wb_dirs.contains(&global_cb) {
                            global_wb_dirs.push(global_cb);
                        }
                        for gdir in &global_wb_dirs {
                            scan_claude_style_dir_extras(
                                gdir,
                                "workbuddy",
                                true,
                                false,
                                Some(proj_canon),
                                &hub.config.home,
                                &hub.root,
                                &canon_hub,
                                &existing_keys,
                                &mut push_candidate,
                            );
                        }

                        let mut proj_wb_dirs = Vec::new();
                        if let Some(ref dir) = primary_dir {
                            proj_wb_dirs.push(dir.clone());
                        }
                        let extra_wb = proj.join(".workbuddy").join("plugins");
                        if !proj_wb_dirs.contains(&extra_wb) {
                            scan_dir(&extra_wb, Some("workbuddy"), &mut push_candidate);
                            proj_wb_dirs.push(extra_wb);
                        }
                        for pdir in &proj_wb_dirs {
                            scan_claude_style_dir_extras(
                                pdir,
                                "workbuddy",
                                false,
                                false,
                                Some(proj_canon),
                                &hub.config.home,
                                &hub.root,
                                &canon_hub,
                                &existing_keys,
                                &mut push_candidate,
                            );
                        }
                    }
                }
                "grok" => {
                    if target.id == "global" {
                        if let Some(ref grok_plugins_dir) = primary_dir {
                            scan_claude_style_dir_extras(
                                grok_plugins_dir,
                                "grok",
                                true,
                                true,
                                None,
                                &hub.config.home,
                                &hub.root,
                                &canon_hub,
                                &existing_keys,
                                &mut push_candidate,
                            );
                        }
                        if let Some(gh) = homes.get("grok") {
                            for target_item in collect_grok_config_toml_targets(
                                gh,
                                &hub.config.home,
                                &hub.root,
                                &canon_hub,
                                &existing_keys,
                            ) {
                                match target_item {
                                    GrokConfigTarget::Direct(cand) => push_candidate(cand),
                                    GrokConfigTarget::ScanDir(dir) => {
                                        scan_dir(&dir, Some("grok"), &mut push_candidate);
                                    }
                                }
                            }
                        }
                    } else if let Some(ref proj_canon) = project_canon_opt {
                        if let Some(gh) = homes.get("grok") {
                            scan_claude_style_dir_extras(
                                &gh.join("plugins"),
                                "grok",
                                true,
                                false,
                                Some(proj_canon),
                                &hub.config.home,
                                &hub.root,
                                &canon_hub,
                                &existing_keys,
                                &mut push_candidate,
                            );
                        }
                        if let Some(ref proj_grok_plugins) = primary_dir {
                            scan_claude_style_dir_extras(
                                proj_grok_plugins,
                                "grok",
                                false,
                                false,
                                Some(proj_canon),
                                &hub.config.home,
                                &hub.root,
                                &canon_hub,
                                &existing_keys,
                                &mut push_candidate,
                            );
                        }
                    }
                }
                "codex" => {
                    if let Some(ref dir) = primary_dir {
                        for cand in scan_marketplace_cache_dir(
                            &dir.join("cache"),
                            "codex",
                            &["openai-bundled", "openai-primary-runtime"],
                            &hub.root,
                            &canon_hub,
                            &existing_keys,
                        ) {
                            push_candidate(cand);
                        }
                    }
                }
                "claude" => {
                    if target.id == "global" {
                        if let Some(ref claude_plugins_dir) = primary_dir {
                            scan_claude_style_dir_extras(
                                claude_plugins_dir,
                                "claude",
                                true,
                                true,
                                None,
                                &hub.config.home,
                                &hub.root,
                                &canon_hub,
                                &existing_keys,
                                &mut push_candidate,
                            );
                        }
                    } else if let Some(ref proj_canon) = project_canon_opt {
                        if let Some(ch) = homes.get("claude") {
                            scan_claude_style_dir_extras(
                                &ch.join("plugins"),
                                "claude",
                                true,
                                false,
                                Some(proj_canon),
                                &hub.config.home,
                                &hub.root,
                                &canon_hub,
                                &existing_keys,
                                &mut push_candidate,
                            );
                        }
                        if let Some(ref proj_claude_plugins) = primary_dir {
                            scan_claude_style_dir_extras(
                                proj_claude_plugins,
                                "claude",
                                false,
                                false,
                                Some(proj_canon),
                                &hub.config.home,
                                &hub.root,
                                &canon_hub,
                                &existing_keys,
                                &mut push_candidate,
                            );
                        }
                    }
                }
                _ => {}
            }
        }

        // Bound project root plugin self-discovery (`target.id != "global"`)
        drop(push_candidate);
        if let Some(ref proj_dir) = project_root_opt {
            if let Ok(canon_proj) = dunce::canonicalize(proj_dir) {
                if canon_proj.is_dir()
                    && !canon_proj.starts_with(&canon_hub)
                    && !canon_hub.starts_with(&canon_proj)
                    && !seen_canon_paths.contains(&canon_proj)
                    && has_recognized_plugin_manifest(proj_dir)
                {
                    let inferred_tool = detect_primary_manifest_tool(proj_dir);
                    if let Some(cand) = build_plugin_candidate_at_path(
                        proj_dir,
                        inferred_tool,
                        None,
                        true,
                        &hub.root,
                        &canon_hub,
                        &existing_keys,
                    ) {
                        if seen_candidates.insert((cand.source_tool.clone(), canon_proj.clone())) {
                            seen_canon_paths.insert(canon_proj);
                            candidates.push(cand);
                        }
                    }
                }
            }
        }
    }

    Ok(json!({ "items": candidates }))
}

fn copy_external_plugin_dir(src: &Path, dst: &Path, hub_root: &Path) -> Result<(), String> {
    let (files, dirs) = walk_external_plugin_dir(src, hub_root)?;
    if files.is_empty() {
        return Err("插件目录为空或无可导入的安全文件".into());
    }
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for rel_dir in dirs {
        fs::create_dir_all(dst.join(rel_dir)).map_err(|e| e.to_string())?;
    }
    for (rel_file, real_src_file) in files {
        let out = dst.join(rel_file);
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let bytes = fs::read(&real_src_file).map_err(|e| e.to_string())?;
        atomic_write_bytes(&out, &bytes)?;
    }
    let (verified_files, _) = walk_payload(dst)?;
    if verified_files.is_empty() {
        return Err("导入校验失败：未写入任何有效插件文件".into());
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn import_plugin(
    hub: &Hub,
    raw_path: &str,
    name_opt: Option<&str>,
    slug_opt: Option<&str>,
    description_opt: Option<&str>,
    tags: &[String],
    source_tool: Option<&str>,
    assign_target: Option<&str>,
) -> Result<Value, String> {
    let logical_src = catalog::absolute_path(Path::new(raw_path.trim()));
    if !logical_src.is_absolute()
        || catalog::has_parent_dir_component(&logical_src)
        || logical_src.parent().is_none()
    {
        return Err("请指定完整的资源路径".into());
    }
    let canon_hub = dunce::canonicalize(&hub.root).map_err(|e| e.to_string())?;
    let canon_src = dunce::canonicalize(&logical_src)
        .map_err(|_| format!("找不到插件路径：{}", logical_src.display()))?;
    if canon_src.starts_with(&canon_hub) || canon_hub.starts_with(&canon_src) {
        return Err("拒绝导入资源库内部或包含资源库的路径".into());
    }
    let meta_stat = fs::metadata(&canon_src).map_err(|e| e.to_string())?;
    if !meta_stat.is_dir() && !meta_stat.is_file() {
        return Err(format!("不支持的文件类型：{}", logical_src.display()));
    }
    if meta_stat.is_file()
        && (is_blocked_name(&logical_src)
            || is_blocked_name(&canon_src)
            || is_ignored_name(&logical_src)
            || is_ignored_name(&canon_src))
    {
        return Err(format!("不能导入此文件：{}", logical_src.display()));
    }

    let src_tool_clean = source_tool
        .map(str::trim)
        .filter(|t| is_valid_tool(t))
        .map(String::from);
    let (detected_fmt, detected_desc, manifest_name) =
        inspect_plugin_manifest(&canon_src, src_tool_clean.as_deref());
    let payload_kind = if meta_stat.is_dir() { "dir" } else { "file" };

    let install_name = match name_opt.map(str::trim).filter(|s| !s.is_empty()) {
        Some(explicit_name) => check_portable_name(explicit_name)?,
        None if payload_kind == "dir" => {
            infer_plugin_install_name(&logical_src, &canon_src, manifest_name.as_deref())?
        }
        None => {
            let raw_name = logical_src
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .ok_or_else(|| "无效的插件路径".to_string())?;
            check_portable_name(&raw_name)?
        }
    };
    let slug = match slug_opt.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => check_slug(s)?,
        None => check_slug(&slugify(&install_name))?,
    };

    let dest_dir = catalog::repo_path(&hub.root, &["library", "plugin", &slug])?;
    if dest_dir.exists() {
        return Err(format!("Plugin 标识已存在：{slug}"));
    }

    let clean_tags = catalog::check_tags(tags)?;

    let staging = tempfile::Builder::new()
        .prefix(".plugin-import-")
        .tempdir_in(hub.root.join("library"))
        .map_err(|e| e.to_string())?;
    let staged_payload = staging.path().join("payload").join(&install_name);
    if payload_kind == "dir" {
        copy_external_plugin_dir(&canon_src, &staged_payload, &hub.root)?;
    } else {
        let bytes = fs::read(&canon_src).map_err(|e| e.to_string())?;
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
        "agy" | "claude" | "codex" | "gemini" | "opencode" | "openclaw" | "hermes" | "pi"
        | "generic" => format.trim(),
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
            "codex" => {
                let manifest = json!({
                    "name": slug,
                    "version": "1.0.0",
                    "description": desc,
                    "interface": {
                        "displayName": slug,
                        "shortDescription": desc,
                    },
                });
                atomic_write_bytes(
                    &payload_path.join(".codex-plugin").join("plugin.json"),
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
