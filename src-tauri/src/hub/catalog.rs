use chrono::{DateTime, Duration, Utc};
use regex::Regex;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use super::config::TargetInfo;
use super::tool_profiles::{expand_tilde, user_home_dir, TOOLS};

pub const SCHEMA_VERSION: i32 = 4;

static PORTABLE_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$").unwrap());
static INLINE_CODE_COLON_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"`[^`]*: [^`]*`").unwrap());

const IGNORED_NAMES: &[&str] = &[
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
];

const BLOCKED_NAMES: &[&str] = &[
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
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpstreamMeta {
    pub provider: String,
    pub repo: String,
    pub channel: String,
    pub path: String,
    pub revision: String,
    #[serde(rename = "ref")]
    pub git_ref: String,
    pub digest: String,
    pub modified: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Asset {
    pub id: String,
    pub kind: String,
    pub slug: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload_name: Option<String>,
    pub description: String,
    pub category: String,
    pub tags: Vec<String>,
    pub origin: String,
    pub origin_tags: Vec<String>,
    pub imported_scope: String,
    pub summary: String,
    pub upstream: Option<UpstreamMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub managed_source: Option<UpstreamMeta>,
    pub source: String,
    pub updated_at: String,
    pub files: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssetDetail {
    #[serde(flatten)]
    pub asset: Asset,
    pub content: String,
    pub tree: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanCandidate {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub description: String,
    pub error: String,
}

#[derive(Debug, Clone)]
pub struct NewBatchItem {
    pub kind: String,
    pub slug: String,
    pub category: String,
    pub tags: Vec<String>,
    pub summary: Option<String>,
    pub content: String,
}

pub fn check_kind(kind: &str) -> Result<&'static str, String> {
    match kind {
        "skill" => Ok("skill"),
        "subagent" => Ok("subagent"),
        _ => Err(format!("不支持的资源类型：{kind}")),
    }
}

pub fn is_reserved_windows_name(stem_upper: &str) -> bool {
    if matches!(
        stem_upper,
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    for prefix in ["COM", "LPT"] {
        if let Some(rest) = stem_upper.strip_prefix(prefix) {
            if matches!(
                rest,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            ) {
                return true;
            }
        }
    }
    false
}

pub fn check_portable_name(value: &str) -> Result<String, String> {
    let stem = value.split('.').next().unwrap_or("").to_uppercase();
    if !PORTABLE_NAME_RE.is_match(value)
        || value.ends_with('.')
        || is_reserved_windows_name(&stem)
    {
        return Err(format!("资源名或 ID 无效，请使用跨平台安全名称：{value:?}"));
    }
    Ok(value.to_string())
}

pub fn check_slug(value: &str) -> Result<String, String> {
    let name = check_portable_name(value)?;
    if name.chars().count() > 64 {
        return Err("资源 ID 最多 64 个字符".into());
    }
    Ok(name)
}

pub fn parse_asset_key(asset_id: &str) -> Result<(&'static str, String), String> {
    let mut parts = asset_id.split('/');
    let (Some(k), Some(s), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err("资源 ID 应为 类型/标识".into());
    };
    Ok((check_kind(k)?, check_slug(s)?))
}

pub fn check_tags(tags: &[String]) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for tag in tags {
        let trimmed = tag.trim();
        if trimmed.is_empty() {
            return Err("请检查标签中是否存在空值".into());
        }
        let s = trimmed.to_string();
        if !out.contains(&s) {
            out.push(s);
        }
    }
    Ok(out)
}

pub fn clean_tag(value: &str) -> Result<String, String> {
    if value.chars().any(|c| (c as u32) < 32) {
        return Err("标签名称不能含有控制字符".into());
    }
    let cleaned = value.trim().to_string();
    let count = cleaned.chars().count();
    if !(1..=64).contains(&count) {
        return Err("标签名称长度需为 1–64 个字符".into());
    }
    Ok(cleaned)
}

pub fn check_meta_fields(category: &str, tags: &[String]) -> Result<(String, Vec<String>), String> {
    let cat = category.trim();
    if cat.is_empty() {
        return Err("分类不能为空".into());
    }
    Ok((cat.to_string(), check_tags(tags)?))
}

pub fn is_blocked_name(path: &Path) -> bool {
    let Some(name_os) = path.file_name() else {
        return false;
    };
    let name = name_os.to_string_lossy().to_lowercase();
    if BLOCKED_NAMES.contains(&name.as_str()) {
        return true;
    }
    if name.starts_with(".env.")
        && !matches!(
            name.as_str(),
            ".env.example" | ".env.sample" | ".env.template"
        )
    {
        return true;
    }
    [".pem", ".p12", ".pfx", ".key", ".kdbx"]
        .iter()
        .any(|ext| name.ends_with(ext))
}

pub fn is_ignored_name(path: &Path) -> bool {
    let Some(name_os) = path.file_name() else {
        return false;
    };
    let name = name_os.to_string_lossy().to_lowercase();
    if IGNORED_NAMES.contains(&name.as_str())
        || name.ends_with(".pyc")
        || name.ends_with(".pyo")
    {
        return true;
    }
    if name == ".runtime" {
        if let Some(parent_name) = path.parent().and_then(|p| p.file_name()) {
            if parent_name.to_string_lossy().eq_ignore_ascii_case("impeccable") {
                return true;
            }
        }
    }
    false
}

pub fn is_symlink_meta(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if (meta.file_attributes() & 0x400) != 0 {
            return true;
        }
    }
    false
}

pub fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| is_symlink_meta(&m))
        .unwrap_or(false)
}

pub fn check_stat(path: &Path) -> Result<fs::Metadata, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if is_symlink_meta(&meta) {
        return Err(format!("不支持符号链接或重解析点，请选择真实路径：{}", path.display()));
    }
    if !meta.is_dir() && !meta.is_file() {
        return Err(format!("不支持的文件类型：{}", path.display()));
    }
    Ok(meta)
}

pub fn require_directory(path: &Path) -> Result<(), String> {
    let meta = check_stat(path).map_err(|e| {
        if path.exists() {
            e
        } else {
            format!("找不到目录：{}", path.display())
        }
    })?;
    if !meta.is_dir() {
        return Err(format!("找不到目录：{}", path.display()));
    }
    Ok(())
}

pub fn require_file(path: &Path) -> Result<(), String> {
    let meta = check_stat(path).map_err(|e| {
        if path.exists() {
            e
        } else {
            format!("需要普通文件：{}", path.display())
        }
    })?;
    if !meta.is_file() {
        return Err(format!("需要普通文件：{}", path.display()));
    }
    Ok(())
}

pub fn has_parent_dir_component(path: &Path) -> bool {
    path.components().any(|c| matches!(c, Component::ParentDir))
}

pub fn absolute_path(raw: &Path) -> PathBuf {
    let expanded = if let Some(s) = raw.to_str() {
        expand_tilde(s, &user_home_dir())
    } else {
        raw.to_path_buf()
    };
    let abs = if expanded.is_absolute() {
        expanded
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("/"))
            .join(expanded)
    };
    #[cfg(target_os = "macos")]
    {
        for alias in ["var", "tmp", "etc"] {
            let prefix = Path::new("/").join(alias);
            if let Ok(rel) = abs.strip_prefix(&prefix) {
                let target = Path::new("/private").join(alias);
                if fs::canonicalize(&prefix).ok().as_deref() == Some(target.as_path()) {
                    return target.join(rel);
                }
            }
        }
    }
    abs
}

pub fn assert_real_path(path: &Path, missing_ok: bool) -> Result<(), String> {
    if !path.is_absolute() || has_parent_dir_component(path) {
        return Err(format!("请填写不含上级引用的绝对路径：{}", path.display()));
    }
    let mut ancestors: Vec<&Path> = path.ancestors().collect();
    ancestors.reverse();
    for part in ancestors {
        match fs::symlink_metadata(part) {
            Ok(meta) => {
                if is_symlink_meta(&meta) {
                    return Err(format!(
                        "不支持符号链接或重解析点，请选择真实路径：{}",
                        part.display()
                    ));
                }
                if !meta.is_dir() && !meta.is_file() {
                    return Err(format!("不支持的文件类型：{}", part.display()));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if !missing_ok {
                    return Err(format!("路径不存在：{}", part.display()));
                }
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(())
}

pub fn external_path(path: &Path) -> Result<PathBuf, String> {
    let abs = absolute_path(path);
    assert_real_path(&abs, false)?;
    Ok(abs)
}

pub fn check_root(root: &Path) -> Result<PathBuf, String> {
    let resolved = dunce::canonicalize(root).map_err(|_| "仓库根路径必须是目录".to_string())?;
    if !resolved.is_dir() {
        return Err("仓库根路径必须是目录".into());
    }
    Ok(resolved)
}

pub fn repo_path(root: &Path, parts: &[&str]) -> Result<PathBuf, String> {
    let mut path = root.to_path_buf();
    for p in parts {
        if p.is_empty() || *p == "." || *p == ".." {
            return Err("资源路径超出仓库".into());
        }
        path.push(p);
    }
    if !path.starts_with(root) || has_parent_dir_component(&path) {
        return Err("资源路径超出仓库".into());
    }
    assert_real_path(&path, true)?;
    Ok(path)
}

pub fn upstream_parts(upstream: &UpstreamMeta) -> Result<Vec<String>, String> {
    if !matches!(upstream.provider.as_str(), "github" | "skillhub") {
        return Err("不支持的上游来源类型".into());
    }
    if upstream.repo.is_empty() {
        return Err("上游仓库不能为空".into());
    }
    let repo_parts: Vec<&str> = upstream.repo.split('/').collect();
    if upstream.provider == "github" {
        if repo_parts.len() != 2 {
            return Err("GitHub 仓库应为 owner/repo".into());
        }
        for part in &repo_parts {
            check_portable_name(part)?;
        }
    } else if repo_parts.len() == 1 {
        check_portable_name(repo_parts[0])?;
    } else if repo_parts.len() == 2 && repo_parts[0].starts_with('@') {
        check_portable_name(&repo_parts[0][1..])?;
        check_portable_name(repo_parts[1])?;
    } else {
        return Err("SkillHub 仓库应为 slug 或 @org/slug".into());
    }
    let channel = check_slug(if upstream.channel.is_empty() {
        "default"
    } else {
        &upstream.channel
    })?;
    let path_parts: Vec<&str> = if upstream.path.is_empty() {
        Vec::new()
    } else {
        upstream.path.split('/').collect()
    };
    for part in &path_parts {
        let stem = part.split('.').next().unwrap_or("").to_uppercase();
        if part.is_empty()
            || *part == "."
            || *part == ".."
            || part.ends_with('.')
            || part.ends_with(' ')
            || is_reserved_windows_name(&stem)
            || part
                .chars()
                .any(|c| (c as u32) < 32 || matches!(c, '<' | '>' | ':' | '"' | '\\' | '|' | '?' | '*'))
        {
            return Err("上游相对路径包含不安全的目录名".into());
        }
    }
    let mut all = vec!["library".to_string(), upstream.provider.clone()];
    all.extend(repo_parts.into_iter().map(String::from));
    all.push(channel);
    for p in path_parts {
        all.push(p.to_string());
    }
    for part in &all[2..] {
        let p = Path::new(part);
        if is_blocked_name(p) || is_ignored_name(p) {
            return Err("上游相对路径包含保留目录".into());
        }
    }
    Ok(all)
}

pub fn check_upstream_kind(kind: &str, upstream: &UpstreamMeta) -> Result<(), String> {
    if check_kind(kind)? == "subagent"
        && (upstream.provider != "github" || !upstream.path.to_ascii_lowercase().ends_with(".toml"))
    {
        return Err("Subagent 需要 GitHub 仓库中的 TOML 文件路径".into());
    }
    Ok(())
}

pub fn upstream_path(root: &Path, upstream: &UpstreamMeta, kind: &str) -> Result<PathBuf, String> {
    let root = check_root(root)?;
    let parts = upstream_parts(upstream)?;
    let refs: Vec<&str> = parts.iter().map(String::as_str).collect();
    let path = repo_path(&root, &refs)?;
    check_upstream_kind(kind, upstream)?;
    if path.exists() {
        if kind == "subagent" {
            require_file(&path)?;
        } else {
            require_directory(&path)?;
        }
    }
    Ok(path)
}

pub fn path_identity(path: &Path) -> Vec<String> {
    path.components()
        .map(|c| {
            c.as_os_str()
                .to_string_lossy()
                .nfc()
                .collect::<String>()
                .to_lowercase()
        })
        .collect()
}

pub fn paths_overlap(left: &[String], right: &[String]) -> bool {
    let min_len = left.len().min(right.len());
    left[..min_len] == right[..min_len]
}

fn read_upstream_table(val: &toml::Value, kind: &str) -> Result<UpstreamMeta, String> {
    let Some(tbl) = val.as_table() else {
        return Err("upstream 必须为键值表".into());
    };
    let provider = tbl
        .get("provider")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "不支持的上游来源类型".to_string())?
        .to_string();
    let repo = tbl
        .get("repo")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let channel = tbl
        .get("channel")
        .and_then(|v| v.as_str())
        .unwrap_or("default")
        .to_string();
    let path = tbl
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            if tbl.contains_key("path") {
                "上游相对路径必须为字符串".to_string()
            } else {
                String::new()
            }
        })
        .unwrap_or_default()
        .to_string();
    if let Some(p_val) = tbl.get("path") {
        if !p_val.is_str() {
            return Err("上游相对路径必须为字符串".into());
        }
    }
    let read_opt_str = |key: &str| -> Result<String, String> {
        match tbl.get(key) {
            None => Ok(String::new()),
            Some(v) => v
                .as_str()
                .map(|s| s.trim().to_string())
                .ok_or_else(|| format!("{key}必须为字符串")),
        }
    };
    let revision = read_opt_str("revision")?;
    let git_ref = read_opt_str("ref")?;
    let digest = read_opt_str("digest")?;
    let modified = match tbl.get("modified") {
        None => false,
        Some(v) => v
            .as_bool()
            .ok_or_else(|| "upstream.modified 必须为布尔值".to_string())?,
    };
    let meta = UpstreamMeta {
        provider,
        repo,
        channel,
        path,
        revision,
        git_ref,
        digest,
        modified,
    };
    upstream_parts(&meta)?;
    check_upstream_kind(kind, &meta)?;
    Ok(meta)
}

pub fn upstream_to_toml(u: &UpstreamMeta) -> toml::Value {
    let mut t = toml::map::Map::new();
    t.insert("provider".into(), toml::Value::String(u.provider.clone()));
    t.insert("repo".into(), toml::Value::String(u.repo.clone()));
    t.insert("channel".into(), toml::Value::String(u.channel.clone()));
    t.insert("path".into(), toml::Value::String(u.path.clone()));
    t.insert("ref".into(), toml::Value::String(u.git_ref.clone()));
    t.insert("revision".into(), toml::Value::String(u.revision.clone()));
    t.insert("modified".into(), toml::Value::Boolean(u.modified));
    t.insert("digest".into(), toml::Value::String(u.digest.clone()));
    toml::Value::Table(t)
}

#[derive(Debug, Clone)]
pub struct ParsedAssetMeta {
    pub category: String,
    pub tags: Vec<String>,
    pub origin: String,
    pub origin_tags: Vec<String>,
    pub imported_scope: String,
    pub summary: String,
    pub upstream: Option<UpstreamMeta>,
    pub group: Option<String>,
    pub managed_source: Option<UpstreamMeta>,
    pub install_name: Option<String>,
}

impl ParsedAssetMeta {
    pub fn stored_source(&self) -> Option<&UpstreamMeta> {
        self.managed_source.as_ref().or(self.upstream.as_ref())
    }
}

pub fn parse_asset_metadata(tbl: &toml::map::Map<String, toml::Value>, kind: &str) -> Result<ParsedAssetMeta, String> {
    let raw_cat = tbl
        .get("category")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "分类不能为空".to_string())?;
    let raw_tags = match tbl.get("tags") {
        None => Vec::new(),
        Some(v) => {
            let arr = v.as_array().ok_or_else(|| "请检查标签中是否存在空值".to_string())?;
            let mut list = Vec::new();
            for item in arr {
                let s = item
                    .as_str()
                    .ok_or_else(|| "请检查标签中是否存在空值".to_string())?;
                list.push(s.to_string());
            }
            list
        }
    };
    let (mut category, mut tags) = check_meta_fields(raw_cat, &raw_tags)?;
    let upstream = match tbl.get("upstream") {
        Some(v) => Some(read_upstream_table(v, kind)?),
        None => None,
    };
    let managed_source = match tbl.get("managed_source") {
        Some(v) => Some(read_upstream_table(v, kind)?),
        None => None,
    };
    let opt_text = |key: &str, label: &str| -> Result<String, String> {
        match tbl.get(key) {
            None => Ok(String::new()),
            Some(v) => v
                .as_str()
                .map(|s| s.trim().to_string())
                .ok_or_else(|| format!("{label}必须为字符串")),
        }
    };
    let group_str = opt_text("group", "本地分组")?;
    let legacy_origin = opt_text("origin", "来源")?;
    let mut origin_tags = match tbl.get("origin_tags") {
        None => Vec::new(),
        Some(v) => {
            let arr = v.as_array().ok_or_else(|| "请检查标签中是否存在空值".to_string())?;
            let mut list = Vec::new();
            for item in arr {
                list.push(
                    item.as_str()
                        .ok_or_else(|| "请检查标签中是否存在空值".to_string())?
                        .to_string(),
                );
            }
            check_tags(&list)?
        }
    };
    let summary = opt_text("summary", "用途")?;
    let mut source_names: BTreeSet<String> = ["github", "skillhub", "本地"]
        .into_iter()
        .map(String::from)
        .collect();
    if let Some(ref u) = upstream {
        source_names.insert(u.repo.to_lowercase());
    }
    let fallback_scope = if source_names.contains(&legacy_origin.to_lowercase()) {
        String::new()
    } else {
        legacy_origin
    };
    let mut imported_scope = match tbl.get("imported_scope") {
        Some(v) => v
            .as_str()
            .map(|s| s.trim().to_string())
            .ok_or_else(|| "历史作用域必须为字符串".to_string())?,
        None => fallback_scope,
    };
    if kind == "subagent"
        && !tbl.contains_key("imported_scope")
        && !tbl.contains_key("origin")
        && !tbl.contains_key("origin_tags")
        && category == "Codex 全局"
        && tags == vec!["全局".to_string(), ".codex/agents".to_string()]
    {
        imported_scope = category;
        origin_tags = tags;
        category = "未分类".into();
        tags = Vec::new();
    }
    let origin = match upstream.as_ref().map(|u| u.provider.as_str()) {
        Some("github") => "GitHub".into(),
        Some("skillhub") => "SkillHub".into(),
        _ => "本地".into(),
    };
    let install_name = match tbl.get("install_name") {
        Some(v) => Some(check_portable_name(
            v.as_str().ok_or_else(|| "install_name 必须为字符串".to_string())?,
        )?),
        None => None,
    };
    Ok(ParsedAssetMeta {
        category,
        tags,
        origin,
        origin_tags,
        imported_scope,
        summary,
        upstream,
        group: if group_str.is_empty() { None } else { Some(group_str) },
        managed_source,
        install_name,
    })
}

pub fn canonicalize_meta_table(
    tbl: &toml::map::Map<String, toml::Value>,
    kind: &str,
) -> Result<toml::map::Map<String, toml::Value>, String> {
    let existing = parse_asset_metadata(tbl, kind)?;
    let mut updated = tbl.clone();
    updated.remove("origin");
    updated.insert("category".into(), toml::Value::String(existing.category));
    updated.insert(
        "tags".into(),
        toml::Value::Array(existing.tags.into_iter().map(toml::Value::String).collect()),
    );
    updated.insert(
        "imported_scope".into(),
        toml::Value::String(existing.imported_scope),
    );
    Ok(updated)
}

pub fn meta_bytes(
    category: &str,
    tags: &[String],
    summary: Option<&str>,
    group: &str,
) -> Result<Vec<u8>, String> {
    let (cat, clean_tags) = check_meta_fields(category, tags)?;
    let trimmed_group = group.trim();
    if trimmed_group.chars().count() > 64 || group.chars().any(|c| c.is_control()) {
        return Err("本地分组最多 64 个字符且不能含有控制字符".into());
    }
    let mut tbl = toml::map::Map::new();
    tbl.insert("category".into(), toml::Value::String(cat));
    tbl.insert(
        "tags".into(),
        toml::Value::Array(clean_tags.into_iter().map(toml::Value::String).collect()),
    );
    tbl.insert("imported_scope".into(), toml::Value::String(String::new()));
    if !trimmed_group.is_empty() {
        tbl.insert("group".into(), toml::Value::String(trimmed_group.into()));
    }
    if let Some(s) = summary {
        tbl.insert("summary".into(), toml::Value::String(s.trim().into()));
    }
    toml::to_string(&toml::Value::Table(tbl))
        .map(|s| s.into_bytes())
        .map_err(|e| e.to_string())
}

pub fn walk_payload(folder: &Path) -> Result<(Vec<PathBuf>, Vec<PathBuf>), String> {
    require_directory(folder)?;
    let mut files = Vec::new();
    let mut directories = Vec::new();
    let mut stack = vec![folder.to_path_buf()];
    while let Some(base) = stack.pop() {
        require_directory(&base)?;
        let entries = fs::read_dir(&base).map_err(|e| e.to_string())?;
        let mut names: Vec<String> = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().to_string();
            if is_ignored_name(&base.join(&name)) {
                continue;
            }
            names.push(name);
        }
        names.sort();
        let folded: BTreeSet<String> = names
            .iter()
            .map(|n| n.nfc().collect::<String>().to_lowercase())
            .collect();
        if folded.len() != names.len() {
            return Err(format!("存在仅大小写不同的重复路径：{}", base.display()));
        }
        for name in names {
            let child = base.join(&name);
            let stem = name.split('.').next().unwrap_or("").to_uppercase();
            if name.ends_with('.')
                || name.ends_with(' ')
                || is_reserved_windows_name(&stem)
                || name.chars().any(|c| {
                    (c as u32) < 32
                        || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
                })
            {
                return Err(format!("文件名不兼容其他系统：{}", child.display()));
            }
            if is_blocked_name(&child) {
                return Err(format!("不能导入凭证文件或嵌套仓库：{}", child.display()));
            }
            let meta = check_stat(&child)?;
            if meta.is_dir() {
                directories.push(child.clone());
                stack.push(child);
            } else {
                files.push(child);
            }
        }
    }
    files.sort();
    directories.sort();
    Ok((files, directories))
}

pub fn parse_content(kind: &str, content: &str) -> Result<(String, String), String> {
    let kind = check_kind(kind)?;
    if kind == "skill" {
        let stripped = content.trim_start_matches('\u{feff}');
        let lines: Vec<&str> = stripped.lines().collect();
        if lines.is_empty() || lines[0].trim() != "---" {
            return Err("SKILL.md 需要以 --- 开始的 YAML 元数据".into());
        }
        let end = lines[1..]
            .iter()
            .position(|l| l.trim() == "---")
            .map(|idx| idx + 1)
            .ok_or_else(|| "SKILL.md 的 YAML 元数据缺少结束分隔符 ---".to_string())?;
        let mut header: Vec<String> = lines[1..end].iter().map(|s| (*s).to_string()).collect();
        let yaml_val: serde_yaml::Value = match serde_yaml::from_str(&header.join("\n")) {
            Ok(v) => v,
            Err(first_err) => {
                // Retry after quoting unquoted description lines containing inline-code `: `
                let mut fixed = false;
                for line in &mut header {
                    if let Some(rest) = line.strip_prefix("description:") {
                        let text = rest.trim();
                        if !text.is_empty()
                            && text.chars().next().is_some_and(|c| c.is_alphanumeric())
                            && INLINE_CODE_COLON_RE.is_match(text)
                        {
                            if let Ok(quoted) = serde_json::to_string(text) {
                                *line = format!("description: {quoted}");
                                fixed = true;
                            }
                        }
                    }
                }
                if !fixed {
                    return Err(first_err.to_string());
                }
                serde_yaml::from_str(&header.join("\n")).map_err(|e| e.to_string())?
            }
        };
        let Some(map) = yaml_val.as_mapping() else {
            return Err("资源元数据需要键值对".into());
        };
        let raw_name = map
            .get(serde_yaml::Value::String("name".into()))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "请在资源正文中填写 name 字段".to_string())?;
        let name = check_portable_name(raw_name)?;
        if name.eq_ignore_ascii_case("meta.toml") {
            return Err("这是资源元数据的保留名称".into());
        }
        let p = Path::new(&name);
        if is_ignored_name(p) || is_blocked_name(p) {
            return Err("请避免使用系统保留名称".into());
        }
        let desc = map
            .get(serde_yaml::Value::String("description".into()))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "以下字段不能为空：'description'".to_string())?;
        Ok((name, desc.to_string()))
    } else {
        let val: toml::Value = toml::from_str(content).map_err(|e| e.to_string())?;
        let Some(tbl) = val.as_table() else {
            return Err("资源元数据需要键值对".into());
        };
        let raw_name = tbl
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "请在资源正文中填写 name 字段".to_string())?;
        let name = check_portable_name(raw_name)?;
        let payload_name = format!("{name}.toml");
        if payload_name.eq_ignore_ascii_case("meta.toml") {
            return Err("这是资源元数据的保留名称".into());
        }
        let p = Path::new(&payload_name);
        if is_ignored_name(p) || is_blocked_name(p) {
            return Err("请避免使用系统保留名称".into());
        }
        let desc = tbl
            .get("description")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "以下字段不能为空：'description'".to_string())?;
        let _instr = tbl
            .get("developer_instructions")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "以下字段不能为空：'developer_instructions'".to_string())?;
        Ok((name, desc.to_string()))
    }
}

pub fn upstream_conflicts(root: &Path) -> HashMap<String, Vec<String>> {
    let mut claims: Vec<(String, Vec<String>)> = Vec::new();
    for kind in ["skill", "subagent"] {
        let Ok(base) = repo_path(root, &["library", kind]) else {
            continue;
        };
        let Ok(entries) = fs::read_dir(&base) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let Ok(slug) = check_slug(&name) else {
                continue;
            };
            let Ok(meta_file) = repo_path(root, &["library", kind, &slug, "meta.toml"]) else {
                continue;
            };
            let Ok(raw) = fs::read_to_string(&meta_file) else {
                continue;
            };
            let Ok(val) = toml::from_str::<toml::Value>(&raw) else {
                continue;
            };
            let Some(tbl) = val.as_table() else {
                continue;
            };
            let Ok(parsed) = parse_asset_metadata(tbl, kind) else {
                continue;
            };
            if let Some(source) = parsed.stored_source() {
                if let Ok(p) = upstream_path(root, source, kind) {
                    claims.push((format!("{kind}/{slug}"), path_identity(&p)));
                }
            }
        }
    }
    let mut conflicts: HashMap<String, Vec<String>> = HashMap::new();
    for (id, p) in &claims {
        let mut overlaps: Vec<String> = claims
            .iter()
            .filter(|(other_id, other_p)| other_id != id && paths_overlap(p, other_p))
            .map(|(other_id, _)| other_id.clone())
            .collect();
        if !overlaps.is_empty() {
            overlaps.sort();
            conflicts.insert(id.clone(), overlaps);
        }
    }
    conflicts
}

fn format_system_time(st: SystemTime) -> String {
    let dt: DateTime<Utc> = st.into();
    dt.to_rfc3339()
}

pub fn read_entry(
    root: &Path,
    kind: &str,
    slug: &str,
    check_slug_case: bool,
    precomputed_conflicts: Option<&HashMap<String, Vec<String>>>,
) -> Result<(Asset, String, Vec<String>, PathBuf), String> {
    let asset_dir = repo_path(root, &["library", kind, slug])?;
    if check_slug_case && !asset_dir.exists() {
        return Err("资源 ID 对应的目录不存在".into());
    }
    require_directory(&asset_dir)?;
    if check_slug_case {
        if let Some(parent) = asset_dir.parent() {
            let siblings: Vec<String> = fs::read_dir(parent)
                .map_err(|e| e.to_string())?
                .flatten()
                .map(|e| e.file_name().to_string_lossy().to_string())
                .collect();
            if !siblings.iter().any(|s| s == slug) {
                return Err("资源 ID 与目录名大小写不一致".into());
            }
            if siblings
                .iter()
                .filter(|s| s.eq_ignore_ascii_case(slug))
                .count()
                > 1
            {
                return Err("资源 ID 存在大小写冲突".into());
            }
        }
    }
    let meta_file = asset_dir.join("meta.toml");
    require_file(&meta_file)?;
    let raw_meta = fs::read_to_string(&meta_file).map_err(|e| e.to_string())?;
    let val: toml::Value = toml::from_str(&raw_meta).map_err(|e| e.to_string())?;
    let tbl = val
        .as_table()
        .ok_or_else(|| "meta.toml 格式无效".to_string())?;
    let metadata = parse_asset_metadata(tbl, kind)?;

    let mut children = Vec::new();
    for item in fs::read_dir(&asset_dir).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        let p = item.path();
        if p == meta_file || is_ignored_name(&p) {
            continue;
        }
        children.push(p);
    }

    let payload = if let Some(stored) = metadata.stored_source() {
        if !children.is_empty() {
            return Err("上游资源元数据目录应只含 meta.toml".into());
        }
        let owned_conflicts;
        let conflicts = match precomputed_conflicts {
            Some(c) => c,
            None => {
                owned_conflicts = upstream_conflicts(root);
                &owned_conflicts
            }
        };
        let asset_id = format!("{kind}/{slug}");
        if let Some(others) = conflicts.get(&asset_id) {
            return Err(format!("上游资源路径与其他资源重叠：{}", others.join("、")));
        }
        upstream_path(root, stored, kind)?
    } else {
        if children.len() != 1 {
            return Err("资源目录应只含 meta.toml 与一个资源文件或目录".into());
        }
        children.remove(0)
    };

    let (entry_file, files, tree) = if kind == "skill" {
        let (walked_files, _) = walk_payload(&payload)?;
        let entry = payload.join("SKILL.md");
        require_file(&entry)?;
        let mut tree: Vec<String> = walked_files
            .iter()
            .filter_map(|p| p.strip_prefix(&payload).ok())
            .map(to_posix_rel)
            .collect();
        tree.sort();
        (entry, walked_files, tree)
    } else {
        require_file(&payload)?;
        let fname = payload
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        (payload.clone(), vec![payload.clone()], vec![fname])
    };

    let content_bytes = fs::read(&entry_file).map_err(|e| e.to_string())?;
    let content = String::from_utf8(content_bytes).map_err(|e| e.to_string())?;
    let (parsed_name, description) = parse_content(kind, &content)?;
    let expected = if kind == "skill" {
        parsed_name.clone()
    } else {
        format!("{parsed_name}.toml")
    };
    if metadata.stored_source().is_none() {
        let actual_name = payload
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if actual_name != expected {
            return Err(format!(
                "资源目录或文件名应与声明匹配，预期名称为 {expected:?}"
            ));
        }
    }
    let install_name = if metadata.stored_source().is_some() {
        metadata
            .install_name
            .clone()
            .unwrap_or_else(|| parsed_name.clone())
    } else {
        parsed_name.clone()
    };

    let mut latest_mtime = fs::metadata(&meta_file)
        .and_then(|m| m.modified())
        .unwrap_or(UNIX_EPOCH);
    for f in &files {
        if let Ok(m) = fs::metadata(f).and_then(|m| m.modified()) {
            if m > latest_mtime {
                latest_mtime = m;
            }
        }
    }
    let rel_source = payload
        .strip_prefix(root)
        .map_err(|_| "资源路径超出仓库".to_string())?;
    let asset = Asset {
        id: format!("{kind}/{slug}"),
        kind: kind.to_string(),
        slug: slug.to_string(),
        name: install_name.clone(),
        payload_name: if install_name != parsed_name {
            Some(parsed_name)
        } else {
            None
        },
        description,
        category: metadata.category,
        tags: metadata.tags,
        origin: metadata.origin,
        origin_tags: metadata.origin_tags,
        imported_scope: metadata.imported_scope,
        summary: metadata.summary,
        upstream: metadata.upstream,
        group: metadata.group,
        managed_source: metadata.managed_source,
        source: to_posix_rel(rel_source),
        updated_at: format_system_time(latest_mtime),
        files: files.len(),
    };
    Ok((asset, content, tree, entry_file))
}

pub fn to_posix_rel(path: &Path) -> String {
    path.components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect::<Vec<_>>()
        .join("/")
}

pub fn inventory(root: &Path) -> Result<(Vec<Asset>, Vec<String>), String> {
    let root = check_root(root)?;
    let mut assets = Vec::new();
    let mut issues = Vec::new();
    let conflicts = upstream_conflicts(&root);
    for kind in ["skill", "subagent"] {
        let base = match repo_path(&root, &["library", kind]) {
            Ok(b) => b,
            Err(e) => {
                issues.push(format!("{kind}: {e}"));
                continue;
            }
        };
        if !base.exists() {
            continue;
        }
        if let Err(e) = require_directory(&base) {
            issues.push(format!("{kind}: {e}"));
            continue;
        }
        let entries = match fs::read_dir(&base) {
            Ok(rd) => rd,
            Err(e) => {
                issues.push(format!("{kind}: {e}"));
                continue;
            }
        };
        let mut paths: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .map(|n| !n.to_string_lossy().starts_with('.'))
                    .unwrap_or(false)
            })
            .collect();
        paths.sort();

        let mut counts: HashMap<String, usize> = HashMap::new();
        for p in &paths {
            let folded = p
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase();
            *counts.entry(folded).or_insert(0) += 1;
        }
        for p in paths {
            let dir_name = p
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string();
            let step = (|| -> Result<Asset, String> {
                let slug = check_slug(&dir_name)?;
                if counts.get(&slug.to_lowercase()).copied().unwrap_or(0) > 1 {
                    return Err("资源 ID 存在大小写冲突".into());
                }
                let (row, _, _, _) = read_entry(&root, kind, &slug, false, Some(&conflicts))?;
                Ok(row)
            })();
            match step {
                Ok(a) => assets.push(a),
                Err(e) => issues.push(format!("{kind}/{dir_name}: {e}")),
            }
        }
    }
    Ok((assets, issues))
}

pub fn detail(root: &Path, asset_id: &str) -> Result<AssetDetail, String> {
    let root = check_root(root)?;
    let (kind, slug) = parse_asset_key(asset_id)?;
    let (asset, content, tree, _) = read_entry(&root, kind, &slug, true, None)?;
    Ok(AssetDetail {
        asset,
        content,
        tree,
    })
}

pub fn atomic_write(path: &Path, content: &[u8], newer_than: Option<&str>) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "缺少父目录".to_string())?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".write-")
        .tempfile_in(parent)
        .map_err(|e| e.to_string())?;
    tmp.write_all(content).map_err(|e| e.to_string())?;
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;

    if path.exists() {
        if let Ok(existing_meta) = fs::metadata(path) {
            let _ = fs::set_permissions(tmp.path(), existing_meta.permissions());
        }
    }
    let temp_path = tmp.into_temp_path();
    fs::rename(&temp_path, path).map_err(|e| e.to_string())?;

    if let Some(prev_iso) = newer_than {
        if let Ok(prev_dt) = DateTime::parse_from_rfc3339(prev_iso) {
            let prev_utc = prev_dt.with_timezone(&Utc);
            let cur_mtime = fs::metadata(path)
                .and_then(|m| m.modified())
                .map(DateTime::<Utc>::from)
                .unwrap_or_else(|_| Utc::now());
            if cur_mtime <= prev_utc {
                let bumped = prev_utc + Duration::seconds(2);
                let st = SystemTime::from(bumped);
                if let Ok(f) = fs::OpenOptions::new().write(true).open(path) {
                    let _ = f.set_modified(st);
                }
            }
        }
    }
    Ok(())
}

fn new_asset_dir(
    root: &Path,
    kind: &str,
    slug: &str,
    name: &str,
) -> Result<(PathBuf, tempfile::TempDir), String> {
    let base = repo_path(root, &["library", kind])?;
    fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    if let Ok(rd) = fs::read_dir(&base) {
        for entry in rd.flatten() {
            if entry.file_name().to_string_lossy().eq_ignore_ascii_case(slug) {
                return Err(format!("资源已存在，请改用其他 ID：{kind}/{slug}"));
            }
        }
    }
    let (assets, _) = inventory(root)?;
    for asset in assets {
        if asset.kind == kind && asset.name.eq_ignore_ascii_case(name) {
            return Err(format!("已有同名资源 {}，请直接分配已有资源", asset.id));
        }
    }
    let staging = tempfile::Builder::new()
        .prefix(".staging-")
        .tempdir_in(&base)
        .map_err(|e| e.to_string())?;
    Ok((base.join(slug), staging))
}

pub fn write_new_asset_in_staging(
    staging: &Path,
    kind: &str,
    name: &str,
    content: &[u8],
    metadata: &[u8],
) -> Result<(), String> {
    let entry = if kind == "skill" {
        let dir = staging.join(name);
        fs::create_dir(&dir).map_err(|e| e.to_string())?;
        dir.join("SKILL.md")
    } else {
        staging.join(format!("{name}.toml"))
    };
    fs::write(&entry, content).map_err(|e| e.to_string())?;
    fs::write(staging.join("meta.toml"), metadata).map_err(|e| e.to_string())?;
    Ok(())
}

fn updated_meta_bytes(
    meta_path: &Path,
    kind: &str,
    category: &str,
    tags: &[String],
    summary: Option<&str>,
) -> Result<Option<Vec<u8>>, String> {
    let raw = fs::read_to_string(meta_path).map_err(|e| e.to_string())?;
    let val: toml::Value = toml::from_str(&raw).map_err(|e| e.to_string())?;
    let tbl = val
        .as_table()
        .ok_or_else(|| "meta.toml 格式无效".to_string())?;
    let (cat, clean_tags) = check_meta_fields(category, tags)?;
    let mut updated = canonicalize_meta_table(tbl, kind)?;
    updated.insert("category".into(), toml::Value::String(cat));
    updated.insert(
        "tags".into(),
        toml::Value::Array(clean_tags.into_iter().map(toml::Value::String).collect()),
    );
    if let Some(s) = summary {
        updated.insert("summary".into(), toml::Value::String(s.trim().into()));
    }
    if &updated == tbl {
        return Ok(None);
    }
    toml::to_string(&toml::Value::Table(updated))
        .map(|s| Some(s.into_bytes()))
        .map_err(|e| e.to_string())
}

#[allow(clippy::too_many_arguments)]
pub fn save(
    root: &Path,
    kind: &str,
    slug: &str,
    content: &str,
    category: &str,
    tags: &[String],
    create: bool,
    summary: Option<&str>,
    group: &str,
) -> Result<Asset, String> {
    let root = check_root(root)?;
    let kind = check_kind(kind)?;
    let slug = check_slug(slug)?;
    let (name, _) = parse_content(kind, content)?;
    let payload_data = content.as_bytes();
    if create {
        let meta = meta_bytes(category, tags, summary, group)?;
        let (destination, staging) = new_asset_dir(&root, kind, &slug, &name)?;
        write_new_asset_in_staging(staging.path(), kind, &name, payload_data, &meta)?;
        if destination.exists() || is_link(&destination) {
            return Err(format!("资源已存在，请改用其他 ID：{kind}/{slug}"));
        }
        let staged_path = staging.keep();
        if let Err(e) = fs::rename(&staged_path, &destination) {
            let _ = fs::remove_dir_all(&staged_path);
            return Err(e.to_string());
        }
    } else {
        let (old, old_content, _, entry) = read_entry(&root, kind, &slug, true, None)?;
        let expected_name = old.payload_name.as_deref().unwrap_or(&old.name);
        if name != expected_name {
            return Err("修改 name 会导致已分配的链接失效，请创建新资源".into());
        }
        let meta_path = repo_path(&root, &["library", kind, &slug, "meta.toml"])?;
        let norm_old = old_content.replace("\r\n", "\n").replace('\r', "\n");
        let norm_new = content.replace("\r\n", "\n").replace('\r', "\n");
        let changed_content = norm_new != norm_old;
        if changed_content && old.upstream.is_some() {
            return Err("已关联资源请向上游提交修改，再拉取更新".into());
        }
        let meta = updated_meta_bytes(&meta_path, kind, category, tags, summary)?;
        if changed_content {
            atomic_write(&entry, payload_data, Some(&old.updated_at))?;
        }
        if let Some(meta_data) = meta {
            if let Err(e) = atomic_write(&meta_path, &meta_data, Some(&old.updated_at)) {
                if changed_content {
                    let _ = atomic_write(&entry, old_content.as_bytes(), None);
                }
                return Err(e);
            }
        }
    }
    Ok(read_entry(&root, kind, &slug, false, None)?.0)
}

pub fn create_batch(root: &Path, group: &str, items: &[NewBatchItem]) -> Result<Vec<Asset>, String> {
    if items.is_empty() {
        return Err("请选择至少一个资源".into());
    }
    let root = check_root(root)?;
    let (existing, _) = inventory(&root)?;
    let mut names: HashMap<(String, String), String> = existing
        .into_iter()
        .map(|a| ((a.kind.clone(), a.name.to_lowercase()), a.id))
        .collect();
    let mut ids: HashMap<String, BTreeSet<String>> = HashMap::new();

    struct Prepared {
        kind: &'static str,
        slug: String,
        name: String,
        destination: PathBuf,
        content: Vec<u8>,
        metadata: Vec<u8>,
    }
    let mut prepared = Vec::with_capacity(items.len());

    for (idx, item) in items.iter().enumerate() {
        let step = (|| -> Result<Prepared, String> {
            let kind = check_kind(&item.kind)?;
            let slug = check_slug(&item.slug)?;
            let base = repo_path(&root, &["library", kind])?;
            if !ids.contains_key(kind) {
                let mut set = BTreeSet::new();
                if base.exists() {
                    require_directory(&base)?;
                    for e in fs::read_dir(&base).map_err(|e| e.to_string())?.flatten() {
                        set.insert(e.file_name().to_string_lossy().to_lowercase());
                    }
                }
                ids.insert(kind.into(), set);
            }
            let slug_fold = slug.to_lowercase();
            if ids.get(kind).unwrap().contains(&slug_fold) {
                return Err(format!("资源已存在或 ID 重复：{kind}/{slug}"));
            }
            let (name, _) = parse_content(kind, &item.content)?;
            let name_key = (kind.to_string(), name.to_lowercase());
            if let Some(owner) = names.get(&name_key) {
                return Err(format!("已有同名资源 {owner}，请直接分配已有资源"));
            }
            let metadata = meta_bytes(
                &item.category,
                &item.tags,
                item.summary.as_deref(),
                group,
            )?;
            ids.get_mut(kind).unwrap().insert(slug_fold);
            names.insert(name_key, format!("{kind}/{slug}"));
            Ok(Prepared {
                kind,
                slug: slug.clone(),
                name,
                destination: base.join(slug),
                content: item.content.as_bytes().to_vec(),
                metadata,
            })
        })();
        match step {
            Ok(p) => prepared.push(p),
            Err(e) => {
                return Err(format!(
                    "第 {} 个成员 {}/{}：{e}",
                    idx + 1,
                    item.kind,
                    item.slug
                ));
            }
        }
    }

    let mut created_dirs: Vec<PathBuf> = Vec::new();
    let mut staged: Vec<(Prepared, PathBuf)> = Vec::new();
    let mut published: Vec<(PathBuf, PathBuf)> = Vec::new();

    let run_res = (|| -> Result<Vec<Asset>, String> {
        for res in prepared {
            let base = res.destination.parent().unwrap().to_path_buf();
            let lib = base.parent().unwrap().to_path_buf();
            for dir in [&lib, &base] {
                if !dir.exists() {
                    fs::create_dir(dir).map_err(|e| e.to_string())?;
                    created_dirs.push(dir.clone());
                }
            }
            let tmp = tempfile::Builder::new()
                .prefix(".staging-")
                .tempdir_in(&base)
                .map_err(|e| e.to_string())?;
            let stage_path = tmp.keep();
            write_new_asset_in_staging(
                &stage_path,
                res.kind,
                &res.name,
                &res.content,
                &res.metadata,
            )?;
            staged.push((res, stage_path));
        }

        let mut out_meta = Vec::with_capacity(staged.len());
        for (res, stage_path) in &staged {
            let base = res.destination.parent().unwrap();
            for entry in fs::read_dir(base).map_err(|e| e.to_string())?.flatten() {
                if entry
                    .file_name()
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&res.slug)
                {
                    return Err(format!(
                        "资源已存在，请改用其他 ID：{}/{}",
                        res.kind, res.slug
                    ));
                }
            }
            fs::rename(stage_path, &res.destination).map_err(|e| e.to_string())?;
            published.push((res.destination.clone(), stage_path.clone()));
            out_meta.push((res.kind, res.slug.clone()));
        }

        let mut assets = Vec::with_capacity(out_meta.len());
        for (k, s) in out_meta {
            assets.push(read_entry(&root, k, &s, false, None)?.0);
        }
        Ok(assets)
    })();

    match run_res {
        Ok(assets) => Ok(assets),
        Err(err) => {
            for (dest, stage_path) in published.into_iter().rev() {
                let _ = fs::rename(&dest, &stage_path);
            }
            for (_, stage_path) in staged.into_iter().rev() {
                let _ = fs::remove_dir_all(&stage_path);
            }
            for dir in created_dirs.into_iter().rev() {
                let _ = fs::remove_dir(&dir);
            }
            Err(err)
        }
    }
}

pub fn update_metadata(
    root: &Path,
    asset_id: &str,
    category: &str,
    tags: &[String],
    summary: &str,
    updated_at: &str,
) -> Result<Asset, String> {
    let root = check_root(root)?;
    let (kind, slug) = parse_asset_key(asset_id)?;
    let (old, _, _, _) = read_entry(&root, kind, &slug, true, None)?;
    if old.updated_at != updated_at {
        return Err("资源已变更，请重新打开后编辑".into());
    }
    let meta_path = repo_path(&root, &["library", kind, &slug, "meta.toml"])?;
    if let Some(bytes) = updated_meta_bytes(&meta_path, kind, category, tags, Some(summary))? {
        atomic_write(&meta_path, &bytes, Some(updated_at))?;
    }
    Ok(read_entry(&root, kind, &slug, false, None)?.0)
}

fn read_defined_tags(root: &Path) -> Result<Vec<String>, String> {
    let path = repo_path(root, &["library", "tags.toml"])?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    require_file(&path)?;
    let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let val: toml::Value = toml::from_str(&raw).map_err(|e| e.to_string())?;
    let Some(tbl) = val.as_table() else {
        return Ok(Vec::new());
    };
    let Some(tags_val) = tbl.get("tags") else {
        return Ok(Vec::new());
    };
    let arr = tags_val
        .as_array()
        .ok_or_else(|| "library/tags.toml 中的 tags 必须为列表".to_string())?;
    let mut out = Vec::new();
    for item in arr {
        let s = item
            .as_str()
            .ok_or_else(|| "标签名称必须为字符串".to_string())?;
        let cleaned = clean_tag(s)?;
        if !out.contains(&cleaned) {
            out.push(cleaned);
        }
    }
    Ok(out)
}

pub fn list_tags(root: &Path, assets_opt: Option<&[Asset]>) -> Result<Vec<String>, String> {
    let root = check_root(root)?;
    let defined = read_defined_tags(&root)?;
    let owned_assets;
    let assets = match assets_opt {
        Some(a) => a,
        None => {
            owned_assets = inventory(&root)?.0;
            &owned_assets
        }
    };
    let mut combined: BTreeSet<String> = defined.into_iter().collect();
    for asset in assets {
        for tag in &asset.tags {
            let t = tag.trim();
            if !t.is_empty() {
                combined.insert(t.to_string());
            }
        }
    }
    let mut list: Vec<String> = combined.into_iter().collect();
    list.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| a.cmp(b)));
    Ok(list)
}

fn apply_tag_mutations(
    root: &Path,
    asset_updates: Vec<(Asset, Vec<String>)>,
    defined_tags: Option<Vec<String>>,
) -> Result<usize, String> {
    let mut planned: Vec<(PathBuf, Vec<u8>, Vec<u8>, String)> = Vec::new();
    for (asset, new_tags) in asset_updates {
        let meta_path = repo_path(root, &["library", &asset.kind, &asset.slug, "meta.toml"])?;
        require_file(&meta_path)?;
        let original = fs::read(&meta_path).map_err(|e| e.to_string())?;
        if let Some(replacement) =
            updated_meta_bytes(&meta_path, &asset.kind, &asset.category, &new_tags, None)?
        {
            planned.push((meta_path, original, replacement, asset.updated_at));
        }
    }
    let tags_path = repo_path(root, &["library", "tags.toml"])?;
    let had_tags_file = tags_path.exists();
    let old_tags_bytes = if had_tags_file {
        require_file(&tags_path)?;
        fs::read(&tags_path).map_err(|e| e.to_string())?
    } else {
        Vec::new()
    };

    let count = planned.len();
    let mut written: Vec<(PathBuf, Vec<u8>)> = Vec::new();
    let res = (|| -> Result<(), String> {
        for (meta_path, original, replacement, updated_at) in planned {
            atomic_write(&meta_path, &replacement, Some(&updated_at))?;
            written.push((meta_path, original));
        }
        if let Some(tags) = defined_tags {
            let mut cleaned = Vec::new();
            for t in tags {
                let c = clean_tag(&t)?;
                if !cleaned.contains(&c) {
                    cleaned.push(c);
                }
            }
            let mut tbl = toml::map::Map::new();
            tbl.insert(
                "tags".into(),
                toml::Value::Array(cleaned.into_iter().map(toml::Value::String).collect()),
            );
            let new_bytes = toml::to_string(&toml::Value::Table(tbl))
                .map_err(|e| e.to_string())?
                .into_bytes();
            if !had_tags_file || old_tags_bytes != new_bytes {
                if let Some(parent) = tags_path.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                atomic_write(&tags_path, &new_bytes, None)?;
            }
        }
        Ok(())
    })();

    if let Err(e) = res {
        for (meta_path, original) in written.into_iter().rev() {
            let _ = atomic_write(&meta_path, &original, None);
        }
        return Err(e);
    }
    Ok(count)
}

pub fn tag_create(root: &Path, name: &str, asset_ids: &[String]) -> Result<serde_json::Value, String> {
    let root = check_root(root)?;
    let clean_name = clean_tag(name)?;
    let mut targets = Vec::new();
    for aid in asset_ids {
        parse_asset_key(aid)?;
        if !targets.contains(aid) {
            targets.push(aid.clone());
        }
    }
    let defined = read_defined_tags(&root)?;
    let (assets, _) = inventory(&root)?;
    let by_id: HashMap<String, Asset> = assets.into_iter().map(|a| (a.id.clone(), a)).collect();
    let unknown: Vec<String> = targets
        .iter()
        .filter(|id| !by_id.contains_key(*id))
        .cloned()
        .collect();
    if !unknown.is_empty() {
        return Err(format!("未知资源：{}", unknown.join("、")));
    }
    let mut updates = Vec::new();
    for aid in &targets {
        let a = by_id.get(aid).unwrap();
        if !a.tags.contains(&clean_name) {
            let mut next = a.tags.clone();
            next.push(clean_name.clone());
            updates.push((a.clone(), next));
        }
    }
    let mut next_defined = defined;
    if !next_defined.contains(&clean_name) {
        next_defined.push(clean_name.clone());
    }
    let updated = apply_tag_mutations(&root, updates, Some(next_defined))?;
    Ok(serde_json::json!({
        "name": clean_name,
        "updated": updated,
        "tags": list_tags(&root, None)?,
    }))
}

pub fn tag_rename(root: &Path, old_name: &str, new_name: &str) -> Result<serde_json::Value, String> {
    let root = check_root(root)?;
    let clean_old = clean_tag(old_name)?;
    let clean_new = clean_tag(new_name)?;
    let defined = read_defined_tags(&root)?;
    let (assets, _) = inventory(&root)?;
    let mut updates = Vec::new();
    if clean_old != clean_new {
        for asset in assets {
            if asset.tags.contains(&clean_old) {
                let mut replaced = Vec::new();
                for t in &asset.tags {
                    let v = if t == &clean_old { &clean_new } else { t };
                    if !replaced.contains(v) {
                        replaced.push(v.clone());
                    }
                }
                updates.push((asset, replaced));
            }
        }
    }
    let next_defined = if defined.contains(&clean_old) {
        let mut list = Vec::new();
        for t in defined {
            let v = if t == clean_old {
                clean_new.clone()
            } else {
                t
            };
            if !list.contains(&v) {
                list.push(v);
            }
        }
        Some(list)
    } else {
        None
    };
    let updated = apply_tag_mutations(&root, updates, next_defined)?;
    Ok(serde_json::json!({
        "name": clean_new,
        "updated": updated,
        "tags": list_tags(&root, None)?,
    }))
}

pub fn tag_delete(root: &Path, name: &str) -> Result<serde_json::Value, String> {
    let root = check_root(root)?;
    let clean_name = clean_tag(name)?;
    let defined = read_defined_tags(&root)?;
    let (assets, _) = inventory(&root)?;
    let mut updates = Vec::new();
    for asset in assets {
        if asset.tags.contains(&clean_name) {
            let next: Vec<String> = asset
                .tags
                .iter()
                .filter(|t| *t != &clean_name)
                .cloned()
                .collect();
            updates.push((asset, next));
        }
    }
    let next_defined = if defined.contains(&clean_name) {
        Some(defined.into_iter().filter(|t| t != &clean_name).collect())
    } else {
        None
    };
    let updated = apply_tag_mutations(&root, updates, next_defined)?;
    Ok(serde_json::json!({
        "deleted": clean_name,
        "updated": updated,
        "tags": list_tags(&root, None)?,
    }))
}

pub fn tag_set_assets(
    root: &Path,
    name: &str,
    asset_ids: &[String],
) -> Result<serde_json::Value, String> {
    let root = check_root(root)?;
    let clean_name = clean_tag(name)?;
    let mut wanted = BTreeSet::new();
    for aid in asset_ids {
        parse_asset_key(aid)?;
        wanted.insert(aid.clone());
    }
    let defined = read_defined_tags(&root)?;
    let (assets, _) = inventory(&root)?;
    let known: BTreeSet<String> = assets.iter().map(|a| a.id.clone()).collect();
    let unknown: Vec<String> = wanted.difference(&known).cloned().collect();
    if !unknown.is_empty() {
        return Err(format!("未知资源：{}", unknown.join("、")));
    }
    let mut updates = Vec::new();
    for asset in assets {
        let has_tag = asset.tags.contains(&clean_name);
        let should_have = wanted.contains(&asset.id);
        if should_have && !has_tag {
            let mut next = asset.tags.clone();
            next.push(clean_name.clone());
            updates.push((asset, next));
        } else if !should_have && has_tag {
            let next = asset
                .tags
                .iter()
                .filter(|t| *t != &clean_name)
                .cloned()
                .collect();
            updates.push((asset, next));
        }
    }
    let mut next_defined = defined;
    if !next_defined.contains(&clean_name) {
        next_defined.push(clean_name.clone());
    }
    let updated = apply_tag_mutations(&root, updates, Some(next_defined))?;
    Ok(serde_json::json!({
        "name": clean_name,
        "updated": updated,
        "tags": list_tags(&root, None)?,
    }))
}

pub fn remove(root: &Path, asset_id: &str) -> Result<(), String> {
    let root = check_root(root)?;
    let (kind, slug) = parse_asset_key(asset_id)?;
    let (row, _, _, _) = read_entry(&root, kind, &slug, true, None)?;
    let source = repo_path(&root, &["library", kind, &slug])?;
    let trash = repo_path(&root, &[".local", "trash"])?;
    fs::create_dir_all(&trash).map_err(|e| e.to_string())?;
    let backup = trash.join(format!("{kind}-{slug}-{}", Uuid::new_v4().simple()));
    let physical = row.managed_source.as_ref().or(row.upstream.as_ref());
    if let Some(phys) = physical {
        let payload = upstream_path(&root, phys, kind)?;
        fs::create_dir(&backup).map_err(|e| e.to_string())?;
        let moved_payload = backup.join("payload");
        fs::rename(&payload, &moved_payload).map_err(|e| e.to_string())?;
        if let Err(e) = fs::rename(&source, backup.join("metadata")) {
            if let Err(re) = fs::rename(&moved_payload, &payload) {
                return Err(format!(
                    "无法恢复上游资源，备份仍保存在 {}：{re}",
                    backup.display()
                ));
            }
            let _ = fs::remove_dir(&backup);
            return Err(e.to_string());
        }
    } else {
        fs::rename(&source, &backup).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn scan_one(path: &Path, kind: &str) -> ScanCandidate {
    let default_name = if kind == "skill" {
        path.file_name()
    } else {
        path.file_stem()
    }
    .map(|s| s.to_string_lossy().to_string())
    .unwrap_or_default();
    let mut row = ScanCandidate {
        path: path.to_string_lossy().to_string(),
        name: default_name,
        kind: kind.to_string(),
        description: String::new(),
        error: String::new(),
    };
    let res = (|| -> Result<(String, String), String> {
        assert_real_path(path, false)?;
        if is_blocked_name(path) || is_ignored_name(path) {
            return Err(format!("不能导入此文件：{}", path.display()));
        }
        let entry = if kind == "skill" {
            walk_payload(path)?;
            path.join("SKILL.md")
        } else {
            let is_toml = path
                .extension()
                .map(|e| e.to_string_lossy().eq_ignore_ascii_case("toml"))
                .unwrap_or(false);
            if !is_toml {
                return Err("请为 Subagent 选择 TOML 文件".into());
            }
            path.to_path_buf()
        };
        require_file(&entry)?;
        let bytes = fs::read(&entry).map_err(|e| e.to_string())?;
        let text = String::from_utf8(bytes).map_err(|e| e.to_string())?;
        parse_content(kind, &text)
    })();
    match res {
        Ok((name, desc)) => {
            row.name = name;
            row.description = desc;
        }
        Err(err) => row.error = err,
    }
    row
}

pub fn scan(folder: &Path, kind: &str) -> Result<Vec<ScanCandidate>, String> {
    let kind = check_kind(kind)?;
    let folder = absolute_path(folder);
    if assert_real_path(&folder, false).is_err() {
        return Ok(vec![scan_one(&folder, kind)]);
    }
    if kind == "subagent" && folder.is_file() {
        return Ok(vec![scan_one(&folder, kind)]);
    }
    require_directory(&folder)?;
    if kind == "skill" && fs::symlink_metadata(folder.join("SKILL.md")).is_ok() {
        return Ok(vec![scan_one(&folder, kind)]);
    }
    let mut entries: Vec<PathBuf> = fs::read_dir(&folder)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|e| e.path())
        .collect();
    entries.sort();
    let mut candidates = Vec::new();
    for p in entries {
        let fname = p
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if fname.starts_with('.') || is_ignored_name(&p) {
            continue;
        }
        if kind == "subagent" {
            if p.extension()
                .map(|e| e.to_string_lossy().eq_ignore_ascii_case("toml"))
                .unwrap_or(false)
            {
                candidates.push(scan_one(&p, kind));
            }
        } else {
            match check_stat(&p) {
                Ok(meta) => {
                    if meta.is_dir() && fs::symlink_metadata(p.join("SKILL.md")).is_ok() {
                        candidates.push(scan_one(&p, kind));
                    }
                }
                Err(_) => candidates.push(scan_one(&p, kind)),
            }
        }
    }
    Ok(candidates)
}

#[allow(clippy::too_many_arguments)]
pub fn import_asset(
    root: &Path,
    path: &Path,
    kind: &str,
    slug: &str,
    category: &str,
    tags: &[String],
    summary: Option<&str>,
    group: &str,
) -> Result<Asset, String> {
    let root = check_root(root)?;
    let kind = check_kind(kind)?;
    let slug = check_slug(slug)?;
    let path = external_path(path)?;
    let meta = meta_bytes(category, tags, summary, group)?;
    let row = scan_one(&path, kind);
    if !row.error.is_empty() {
        return Err(row.error);
    }
    let name = row.name;
    let (destination, staging) = new_asset_dir(&root, kind, &slug, &name)?;
    let stage_dir = staging.path();
    let entry = if kind == "skill" {
        if stage_dir.starts_with(&path) {
            return Err("导入目录不能包含资源库本身".into());
        }
        let (files, directories) = walk_payload(&path)?;
        let payload = stage_dir.join(&name);
        fs::create_dir(&payload).map_err(|e| e.to_string())?;
        for directory in directories {
            if let Ok(rel) = directory.strip_prefix(&path) {
                fs::create_dir_all(payload.join(rel)).map_err(|e| e.to_string())?;
            }
        }
        for file in files {
            let rel = file.strip_prefix(&path).map_err(|e| e.to_string())?;
            let target = payload.join(rel);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            assert_real_path(&file, false)?;
            fs::copy(&file, &target).map_err(|e| e.to_string())?;
        }
        walk_payload(&payload)?;
        payload.join("SKILL.md")
    } else {
        let entry = stage_dir.join(format!("{name}.toml"));
        assert_real_path(&path, false)?;
        fs::copy(&path, &entry).map_err(|e| e.to_string())?;
        require_file(&entry)?;
        entry
    };
    let copied_text = String::from_utf8(fs::read(&entry).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let (copied_name, _) = parse_content(kind, &copied_text)?;
    if copied_name != name {
        return Err("导入时资源已发生变化".into());
    }
    fs::write(stage_dir.join("meta.toml"), &meta).map_err(|e| e.to_string())?;
    if destination.exists() || is_link(&destination) {
        return Err(format!("资源已存在，请改用其他 ID：{kind}/{slug}"));
    }
    let staged_path = staging.keep();
    if let Err(e) = fs::rename(&staged_path, &destination) {
        let _ = fs::remove_dir_all(&staged_path);
        return Err(e.to_string());
    }
    Ok(read_entry(&root, kind, &slug, false, None)?.0)
}

pub fn export_snapshot(
    root: &Path,
    targets: &[TargetInfo],
    destination: &Path,
    commit: &str,
) -> Result<(), String> {
    let (assets, issues) = inventory(root)?;
    if !issues.is_empty() {
        return Err(format!("资源库包含无效资源：{}", issues.join("; ")));
    }
    let destination = absolute_path(destination);
    assert_real_path(&destination, true)?;
    if destination.exists() {
        require_file(&destination)?;
    }
    let parent = destination
        .parent()
        .ok_or_else(|| "缺少快照输出父目录".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = tempfile::Builder::new()
        .prefix(".catalog-")
        .suffix(".sqlite")
        .tempfile_in(parent)
        .map_err(|e| e.to_string())?;
    let temp_path = tmp.into_temp_path();
    let res = (|| -> Result<(), String> {
        let mut conn = Connection::open(&temp_path).map_err(|e| e.to_string())?;
        let supported_tools = TOOLS
            .iter()
            .map(|t| format!("'{t}'"))
            .collect::<Vec<_>>()
            .join(", ");
        conn.execute_batch(&format!(
            "PRAGMA foreign_keys = ON;
             PRAGMA user_version = {SCHEMA_VERSION};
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
             );"
        ))
        .map_err(|e| format!("无法生成目录快照：{e}"))?;

        let tx = conn
            .transaction()
            .map_err(|e| format!("无法生成目录快照：{e}"))?;
        tx.execute(
            "INSERT INTO metadata VALUES (?1, ?2)",
            params!["schema_version", SCHEMA_VERSION.to_string()],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO metadata VALUES (?1, ?2)",
            params!["commit", commit],
        )
        .map_err(|e| e.to_string())?;

        let categories: BTreeSet<String> = assets.iter().map(|a| a.category.clone()).collect();
        for cat in categories {
            tx.execute("INSERT INTO categories VALUES (?1)", params![cat])
                .map_err(|e| e.to_string())?;
        }
        for asset in &assets {
            let tags_json = serde_json::to_string(&asset.tags).map_err(|e| e.to_string())?;
            let origin_tags_json =
                serde_json::to_string(&asset.origin_tags).map_err(|e| e.to_string())?;
            let upstream_json =
                serde_json::to_string(&asset.upstream).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO assets VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                params![
                    asset.id,
                    asset.kind,
                    asset.slug,
                    asset.name,
                    asset.description,
                    asset.category,
                    tags_json,
                    asset.origin,
                    origin_tags_json,
                    asset.imported_scope,
                    asset.summary,
                    upstream_json,
                    asset.source,
                    asset.updated_at,
                    asset.files as i64
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        for target in targets {
            tx.execute(
                "INSERT INTO targets VALUES (?1, ?2)",
                params![target.id, target.name],
            )
            .map_err(|e| e.to_string())?;
            for (tool, assigned) in &target.assignments {
                for aid in assigned {
                    tx.execute(
                        "INSERT INTO assignments VALUES (?1, ?2, ?3)",
                        params![target.id, tool, aid],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        drop(conn);
        fs::rename(&temp_path, &destination).map_err(|e| e.to_string())?;
        Ok(())
    })();
    if res.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    res
}
