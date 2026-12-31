use chrono::Utc;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use uuid::Uuid;

use crate::catalog::{self, is_reserved_windows_name, is_symlink_meta, Asset};
use crate::config::{project_skill_dir, TargetInfo};
use crate::config::tool_profiles::{default_project_dir, label, TOOLS};

const ACTIONS: &[&str] = &["create", "remove", "relink", "adopt"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkRecord {
    pub key: String,
    pub target_id: String,
    pub target_name: String,
    pub tool: String,
    pub asset_id: String,
    pub name: String,
    pub source: String,
    pub destination: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinkRow {
    pub key: String,
    pub target_id: String,
    pub target_name: String,
    pub tool: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<String>>,
    pub asset_id: String,
    pub name: String,
    pub source: String,
    pub destination: String,
    pub action: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct PathState {
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_digest: Option<String>,
}

#[derive(Debug, Clone)]
struct Operation {
    row: LinkRow,
    before: Option<LinkRecord>,
    after: Option<LinkRecord>,
    before_state: PathState,
    after_state: PathState,
    restore_from: Option<PathBuf>,
    rollback_of: Option<i64>,
}

pub fn init_db(db: &Connection) -> Result<(), String> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS links (
            key TEXT PRIMARY KEY,
            target_id TEXT NOT NULL,
            target_name TEXT NOT NULL,
            tool TEXT NOT NULL,
            asset_id TEXT NOT NULL,
            name TEXT NOT NULL,
            source TEXT NOT NULL,
            destination TEXT NOT NULL UNIQUE
        );
        CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at TEXT NOT NULL,
            action TEXT NOT NULL,
            target_id TEXT NOT NULL,
            tool TEXT NOT NULL,
            asset_id TEXT NOT NULL,
            destination TEXT NOT NULL,
            status TEXT NOT NULL,
            message TEXT NOT NULL,
            before_record TEXT,
            after_record TEXT,
            before_state TEXT,
            after_state TEXT,
            backup_path TEXT,
            rollback_of INTEGER REFERENCES events(id)
        );",
    )
    .map_err(|e| e.to_string())
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn absolute(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err(format!("需要绝对路径：{}", path.display()));
    }
    let norm = normalize_lexical(path);
    #[cfg(target_os = "macos")]
    {
        for alias in ["tmp", "var"] {
            let alias_path = Path::new("/").join(alias);
            if let Ok(rel) = norm.strip_prefix(&alias_path) {
                let real = Path::new("/private").join(alias);
                if crate::catalog::is_link(&alias_path)
                    && fs::canonicalize(&alias_path).ok().as_deref() == Some(real.as_path())
                {
                    return Ok(real.join(rel));
                }
            }
        }
    }
    Ok(norm)
}

fn path_key(path: &str) -> String {
    let mut val = normalize_lexical(Path::new(path))
        .to_string_lossy()
        .to_string();
    if cfg!(windows) {
        let lower = val.to_lowercase();
        if lower.starts_with(r"\\?\unc\") {
            val = format!(r"\\{}", &val[8..]);
        } else if lower.starts_with(r"\\?\") {
            val = val[4..].to_string();
        }
    }
    val.to_lowercase()
}

fn same_path(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        path_key(left) == path_key(right)
    } else {
        normalize_lexical(Path::new(left)) == normalize_lexical(Path::new(right))
    }
}

fn validate_parents(path: &Path) -> Result<(), String> {
    let mut parents: Vec<&Path> = path.ancestors().skip(1).collect();
    parents.reverse();
    for parent in parents {
        if let Ok(meta) = fs::symlink_metadata(parent) {
            if is_symlink_meta(&meta) {
                return Err(format!("拒绝通过父级软链接访问：{}", parent.display()));
            }
            if !meta.is_dir() {
                return Err(format!("父级路径不是目录：{}", parent.display()));
            }
        }
    }
    Ok(())
}

fn validate_install_name(name: &str) -> Result<(), String> {
    let stem = name.split('.').next().unwrap_or("").trim_end().to_uppercase();
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.ends_with('.')
        || name.ends_with(' ')
        || is_reserved_windows_name(&stem)
        || name.chars().any(|c| {
            (c as u32) < 32
                || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        })
    {
        return Err(format!("无效安装名称：{name:?}"));
    }
    Ok(())
}

fn inside(path: &Path, directory: &Path) -> bool {
    path != directory && path.starts_with(directory)
}

fn source_path(root: &Path, source: &str) -> Result<PathBuf, String> {
    if source.is_empty()
        || source.starts_with('/')
        || source.contains('\\')
        || source.contains(':')
        || source
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == "..")
    {
        return Err(format!("资源路径越界或无效：{source:?}"));
    }
    let mut path = root.to_path_buf();
    for part in source.split('/') {
        path.push(part);
    }
    if !inside(&path, root) {
        return Err(format!("资源路径越界：{source:?}"));
    }
    if path.starts_with(root.join(".git")) {
        return Err(format!("资源路径位于本地状态或 Git 目录：{source:?}"));
    }
    if path.starts_with(root.join(".local"))
        && !path.starts_with(root.join(".local").join("rendered-agents"))
    {
        return Err(format!("资源路径位于本地状态或 Git 目录：{source:?}"));
    }
    Ok(path)
}

fn asset_kind(asset_id: &str) -> &str {
    asset_id.split('/').next().unwrap_or("")
}

fn validate_source(root: &Path, source: &Path, kind: &str) -> Result<(), String> {
    if !inside(source, root) {
        return Err(format!("资源路径越界：{}", source.display()));
    }
    if source.starts_with(root.join(".git")) {
        return Err(format!("资源路径不可分发：{}", source.display()));
    }
    if source.starts_with(root.join(".local"))
        && !(kind == "subagent" && source.starts_with(root.join(".local").join("rendered-agents")))
    {
        return Err(format!("资源路径不可分发：{}", source.display()));
    }
    validate_parents(source)?;
    let meta = fs::symlink_metadata(source)
        .map_err(|_| format!("资源源文件已丢失：{}", source.display()))?;
    if is_symlink_meta(&meta) {
        return Err(format!("资源源路径不能是软链接：{}", source.display()));
    }
    match kind {
        "skill" => {
            if !meta.is_dir() {
                return Err(format!("Skill 源路径不是目录：{}", source.display()));
            }
        }
        "subagent" => {
            if !meta.is_file() {
                return Err(format!("Subagent 源路径不是普通文件：{}", source.display()));
            }
        }
        _ => return Err(format!("未知资源类型：{kind}")),
    }
    Ok(())
}

fn destination_for(
    target: &TargetInfo,
    tool: &str,
    asset: &Asset,
    homes: &BTreeMap<String, PathBuf>,
    project_dirs: &BTreeMap<String, String>,
) -> Result<PathBuf, String> {
    validate_install_name(&asset.name)?;
    let (global_rel, leaf_name) = match asset.kind.as_str() {
        "subagent" => (
            catalog::tool_global_agent_rel(tool),
            catalog::tool_agent_filename(tool, &asset.name),
        ),
        "skill" => ("skills", asset.name.clone()),
        other => return Err(format!("未知资源类型：{other}")),
    };

    if target.id == "global" {
        let Some(raw_home) = homes.get(tool) else {
            return Err(format!("未配置 {tool} 全局目录"));
        };
        let home = absolute(raw_home)?;
        if home.parent().is_none() {
            return Err("不能将文件系统根目录作为工具配置目录".into());
        }
        let mut dest = home;
        for part in global_rel.split('/') {
            dest.push(part);
        }
        dest.push(leaf_name);
        return Ok(dest);
    }

    let raw_proj = target
        .path
        .as_deref()
        .ok_or_else(|| "本机尚未绑定项目路径".to_string())?;
    let project = absolute(Path::new(raw_proj))?;
    validate_parents(&project)?;
    let proj_meta = fs::symlink_metadata(&project).map_err(|_| {
        format!(
            "项目路径不存在、不是目录或是软链接：{}",
            project.display()
        )
    })?;
    if !proj_meta.is_dir() || is_symlink_meta(&proj_meta) {
        return Err(format!(
            "项目路径不存在、不是目录或是软链接：{}",
            project.display()
        ));
    }
    let directory = if asset.kind == "subagent" {
        catalog::tool_project_agent_dir(tool).to_string()
    } else {
        let raw_dir = project_dirs.get(tool).map(String::as_str).unwrap_or("");
        project_skill_dir(raw_dir)?
    };
    if directory.is_empty() {
        return Err(format!("未配置 {} 项目 Skill 目录", label(tool)));
    }
    let mut dest = project;
    for part in directory.split('/') {
        dest.push(part);
    }
    dest.push(leaf_name);
    Ok(dest)
}

fn inspect_path(path: &Path) -> Result<PathState, String> {
    validate_parents(path)?;
    let Ok(meta) = fs::symlink_metadata(path) else {
        return Ok(PathState {
            kind: "missing".into(),
            source: None,
            target: None,
            digest: None,
            source_digest: None,
        });
    };
    if meta.file_type().is_symlink() {
        let raw_link = fs::read_link(path).map_err(|e| e.to_string())?;
        let resolved = if raw_link.is_absolute() {
            raw_link
        } else {
            path.parent().unwrap_or_else(|| Path::new("/")).join(raw_link)
        };
        let abs = absolute(&resolved)?;
        return Ok(PathState {
            kind: "link".into(),
            source: Some(abs.to_string_lossy().to_string()),
            target: None,
            digest: None,
            source_digest: None,
        });
    }
    if is_symlink_meta(&meta) {
        return Ok(PathState {
            kind: "other".into(),
            source: None,
            target: None,
            digest: None,
            source_digest: None,
        });
    }
    let kind = if meta.is_dir() {
        "directory"
    } else if meta.is_file() {
        "file"
    } else {
        "other"
    };
    Ok(PathState {
        kind: kind.into(),
        source: None,
        target: None,
        digest: None,
        source_digest: None,
    })
}

fn is_valid_bytecode_cache(folder: &Path) -> bool {
    let fname = folder.file_name().map(|n| n.to_string_lossy()).unwrap_or_default();
    if fname != "__pycache__" {
        return false;
    }
    let Ok(meta) = fs::symlink_metadata(folder) else {
        return false;
    };
    if !meta.is_dir() || is_symlink_meta(&meta) {
        return false;
    }
    let Some(parent) = folder.parent() else {
        return false;
    };
    let Ok(rd) = fs::read_dir(folder) else {
        return false;
    };
    for entry in rd {
        let Ok(entry) = entry else {
            return false;
        };
        let child = entry.path();
        let Ok(cmeta) = fs::symlink_metadata(&child) else {
            return false;
        };
        if is_symlink_meta(&cmeta) || !cmeta.is_file() {
            return false;
        }
        let cname = child
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if !cname.ends_with(".pyc") {
            return false;
        }
        let stem = cname.trim_end_matches(".pyc");
        let module_name = stem.split('.').next().unwrap_or("");
        if module_name.is_empty() {
            return false;
        }
        let source_py = parent.join(format!("{module_name}.py"));
        let Ok(smeta) = fs::symlink_metadata(&source_py) else {
            return false;
        };
        if !smeta.is_file() || is_symlink_meta(&smeta) {
            return false;
        }
    }
    true
}

fn tree_digest(path: &Path, skip_bytecode: bool) -> Result<String, String> {
    validate_parents(path)?;
    let mut hasher = Sha256::new();

    fn visit(
        entry: &Path,
        relative: &str,
        skip_bytecode: bool,
        hasher: &mut Sha256,
    ) -> Result<(), String> {
        let meta = fs::symlink_metadata(entry)
            .map_err(|_| format!("接管仅支持完整的真实目录和文件：{}", entry.display()))?;
        if is_symlink_meta(&meta) {
            return Err(format!("接管仅支持完整的真实目录和文件：{}", entry.display()));
        }
        let name_bytes = relative.as_bytes();
        if meta.is_dir() {
            hasher.update(b"D");
            hasher.update((name_bytes.len() as u64).to_be_bytes());
            hasher.update(name_bytes);
            let mut children: Vec<PathBuf> = fs::read_dir(entry)
                .map_err(|e| e.to_string())?
                .flatten()
                .map(|e| e.path())
                .collect();
            children.sort_by_key(|p| {
                p.file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default()
            });
            for child in children {
                if skip_bytecode && is_valid_bytecode_cache(&child) {
                    continue;
                }
                let cname = child
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                visit(&child, &format!("{relative}/{cname}"), skip_bytecode, hasher)?;
            }
        } else if meta.is_file() {
            hasher.update(b"F");
            hasher.update((name_bytes.len() as u64).to_be_bytes());
            hasher.update(name_bytes);
            let exec = is_executable_meta(&meta);
            hasher.update([u8::from(exec)]);
            hasher.update(meta.len().to_be_bytes());
            let mut f = fs::File::open(entry).map_err(|e| e.to_string())?;
            let mut buf = vec![0u8; 64 * 1024];
            let mut size: u64 = 0;
            loop {
                let n = f.read(&mut buf).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
                size += n as u64;
            }
            let after = fs::symlink_metadata(entry).map_err(|e| e.to_string())?;
            if size != meta.len() || is_symlink_meta(&after) {
                return Err(format!("文件在校验时发生修改：{}", entry.display()));
            }
        } else {
            return Err(format!("接管不支持此文件类型：{}", entry.display()));
        }
        Ok(())
    }

    visit(path, "", skip_bytecode, &mut hasher)?;
    Ok(hex::encode(hasher.finalize()))
}

fn is_executable_meta(meta: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        false
    }
}

fn same_physical_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(ma), Ok(mb)) = (fs::symlink_metadata(a), fs::symlink_metadata(b)) {
            return ma.dev() == mb.dev() && ma.ino() == mb.ino();
        }
        false
    }
    #[cfg(not(unix))]
    {
        dunce::canonicalize(a).ok() == dunce::canonicalize(b).ok()
    }
}

fn state_matches(actual: &PathState, expected: &PathState, path: &Path) -> bool {
    match expected.kind.as_str() {
        "alias" => {
            if actual.kind != "link" {
                return false;
            }
            fs::read_link(path)
                .ok()
                .map(|p| p.to_string_lossy().to_string())
                == expected.target
        }
        "link" => {
            actual.kind == "link"
                && actual
                    .source
                    .as_deref()
                    .zip(expected.source.as_deref())
                    .is_some_and(|(a, b)| same_path(a, b))
        }
        "real" => {
            matches!(actual.kind.as_str(), "file" | "directory")
                && tree_digest(path, false).ok().as_ref() == expected.digest.as_ref()
        }
        other => actual.kind == other,
    }
}

fn hash_json(val: &serde_json::Value) -> String {
    let serialized = serde_json::to_string(val).unwrap_or_default();
    hex::encode(Sha256::digest(serialized.as_bytes()))
}

fn record_key(target_id: &str, tool: &str, asset_id: &str, destination: &str) -> String {
    hash_json(&serde_json::json!([target_id, tool, asset_id, destination]))
}

pub fn plan_revision(rows: &[LinkRow]) -> String {
    let mut sorted = rows.to_vec();
    sorted.sort_by(|a, b| a.key.cmp(&b.key));
    let val = serde_json::to_value(&sorted).unwrap_or(serde_json::Value::Null);
    hash_json(&val)
}

fn make_row(record: &LinkRecord, action: &str, reason: &str, digest: &str) -> LinkRow {
    let key = hash_json(&serde_json::json!([record.key, action == "remove", digest]));
    LinkRow {
        key,
        target_id: record.target_id.clone(),
        target_name: record.target_name.clone(),
        tool: record.tool.clone(),
        tools: None,
        asset_id: record.asset_id.clone(),
        name: record.name.clone(),
        source: record.source.clone(),
        destination: record.destination.clone(),
        action: action.into(),
        reason: reason.into(),
    }
}

fn make_record(
    target: &TargetInfo,
    tool: &str,
    asset_id: &str,
    asset_name: &str,
    source: &str,
    destination: &str,
) -> LinkRecord {
    LinkRecord {
        key: record_key(&target.id, tool, asset_id, destination),
        target_id: target.id.clone(),
        target_name: target.name.clone(),
        tool: tool.into(),
        asset_id: asset_id.into(),
        name: asset_name.into(),
        source: source.into(),
        destination: destination.into(),
    }
}

fn link_state(record: &LinkRecord) -> PathState {
    PathState {
        kind: "link".into(),
        source: Some(record.source.clone()),
        target: None,
        digest: None,
        source_digest: None,
    }
}

fn read_all_links(db: &Connection) -> Result<Vec<LinkRecord>, String> {
    init_db(db)?;
    let mut stmt = db
        .prepare(
            "SELECT key, target_id, target_name, tool, asset_id, name, source, destination FROM links",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(LinkRecord {
                key: row.get(0)?,
                target_id: row.get(1)?,
                target_name: row.get(2)?,
                tool: row.get(3)?,
                asset_id: row.get(4)?,
                name: row.get(5)?,
                source: row.get(6)?,
                destination: row.get(7)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

fn records_at(db: &Connection, destination: &str) -> Result<Vec<LinkRecord>, String> {
    let target_k = path_key(destination);
    Ok(read_all_links(db)?
        .into_iter()
        .filter(|r| path_key(&r.destination) == target_k)
        .collect())
}

pub fn is_linked(db: &Connection, asset_id: &str) -> Result<bool, String> {
    init_db(db)?;
    let found: Option<i32> = db
        .query_row(
            "SELECT 1 FROM links WHERE asset_id = ?1 LIMIT 1",
            params![asset_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(found.is_some())
}

pub fn target_linked(
    db: &Connection,
    target_id: &str,
    rows: Option<&[LinkRow]>,
) -> Result<bool, String> {
    init_db(db)?;
    match rows {
        None => {
            let found: Option<i32> = db
                .query_row(
                    "SELECT 1 FROM links WHERE target_id = ?1 LIMIT 1",
                    params![target_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            Ok(found.is_some())
        }
        Some(plan_rows) => {
            for row in plan_rows {
                if row.target_id == target_id
                    && !row.destination.is_empty()
                    && !records_at(db, &row.destination)?.is_empty()
                {
                    return Ok(true);
                }
            }
            Ok(false)
        }
    }
}

#[derive(Clone)]
struct AssignmentEntry {
    record: LinkRecord,
    action: Option<String>,
    reason: String,
    preserve: bool,
}

fn compute_assignments(
    root: &Path,
    targets: &[TargetInfo],
    assets: &[Asset],
    homes: &BTreeMap<String, PathBuf>,
    project_dirs: &BTreeMap<String, String>,
) -> Result<Vec<AssignmentEntry>, String> {
    let mut asset_by_id: HashMap<&str, &Asset> = HashMap::new();
    for a in assets {
        if asset_by_id.insert(&a.id, a).is_some() {
            return Err("资源 ID 重复".into());
        }
    }
    let mut target_by_id: HashMap<&str, &TargetInfo> = HashMap::new();
    for t in targets {
        if target_by_id.insert(&t.id, t).is_some() {
            return Err("目标 ID 重复".into());
        }
    }

    let global_target = target_by_id.get("global").copied();
    let mut global_roots: HashMap<&str, String> = HashMap::new();
    for tool in TOOLS {
        if let Some(p) = homes.get(tool) {
            let s = p.to_string_lossy().to_string();
            let key = if cfg!(windows) {
                path_key(&s)
            } else {
                normalize_lexical(p).to_string_lossy().to_string()
            };
            global_roots.insert(tool, key);
        }
    }

    let mut global_names: HashMap<(String, String, String), BTreeSet<String>> = HashMap::new();
    let mut global_destinations: HashMap<String, Vec<String>> = HashMap::new();
    if let Some(gt) = global_target {
        for tool in TOOLS {
            let has_home = homes
                .get(tool)
                .is_some_and(|p| !p.as_os_str().is_empty());
            let groot = global_roots.get(tool);
            if let Some(ids) = gt.assignments.get(tool) {
                let mut seen_global_ids = BTreeSet::new();
                for aid in ids {
                    if !seen_global_ids.insert(aid) {
                        continue;
                    }
                    if let Some(asset) = asset_by_id.get(aid.as_str()) {
                        if let Some(gr) = groot {
                            let nk = (
                                gr.clone(),
                                asset.kind.clone(),
                                asset.name.to_lowercase(),
                            );
                            global_names.entry(nk).or_default().insert(aid.clone());
                        }
                        if has_home {
                            if let Ok(dest) = destination_for(gt, tool, asset, homes, project_dirs)
                            {
                                let dest_str = dest.to_string_lossy().to_string();
                                global_destinations
                                    .entry(path_key(&dest_str))
                                    .or_default()
                                    .push(dest_str);
                            }
                        }
                    }
                }
            }
        }
    }

    let mut results = Vec::new();
    for target in targets {
        for tool in TOOLS {
            let Some(raw_ids) = target.assignments.get(tool) else {
                continue;
            };
            let mut seen_ids = BTreeSet::new();
            for aid in raw_ids {
                if !seen_ids.insert(aid) {
                    continue;
                }
                let Some(asset) = asset_by_id.get(aid.as_str()) else {
                    let stub_name = aid.rsplit('/').next().unwrap_or(aid);
                    results.push(AssignmentEntry {
                        record: make_record(target, tool, aid, stub_name, "", ""),
                        action: Some("conflict".into()),
                        reason: "已分配的资源不存在".into(),
                        preserve: false,
                    });
                    continue;
                };

                let mut source = String::new();
                let mut destination = String::new();
                let mut error: Option<String> = None;
                let mut preserve = false;

                match source_path(root, &asset.source) {
                    Ok(raw_src) => {
                        if asset.kind == "subagent" {
                            match catalog::materialize_subagent_for_tool(
                                root,
                                &asset.slug,
                                &asset.name,
                                &raw_src,
                                tool,
                            ) {
                                Ok(projected) => source = projected.to_string_lossy().to_string(),
                                Err(e) => error = Some(e),
                            }
                        } else {
                            source = raw_src.to_string_lossy().to_string();
                        }
                    }
                    Err(e) => error = Some(e),
                }

                let (action, reason) = if target.id != "global" && target.path.is_none() {
                    (Some("unbound".into()), "本机尚未绑定项目路径".into())
                } else if target.id == "global"
                    && homes.get(tool).map(|p| p.as_os_str().is_empty()).unwrap_or(true)
                {
                    preserve = true;
                    (
                        Some("unbound".into()),
                        format!("未配置 {} 全局目录", label(tool)),
                    )
                } else if target.id != "global"
                    && asset.kind == "skill"
                    && project_dirs
                        .get(tool)
                        .map(|s| s.is_empty())
                        .unwrap_or(true)
                {
                    preserve = true;
                    (
                        Some("unbound".into()),
                        format!("未配置 {} 项目 Skill 目录", label(tool)),
                    )
                } else {
                    match destination_for(target, tool, asset, homes, project_dirs) {
                        Ok(d) => destination = d.to_string_lossy().to_string(),
                        Err(e) => error = Some(e),
                    }
                    let mut conflicting_global: BTreeSet<String> = global_roots
                        .get(tool)
                        .and_then(|gr| {
                            global_names.get(&(
                                gr.clone(),
                                asset.kind.clone(),
                                asset.name.to_lowercase(),
                            ))
                        })
                        .into_iter()
                        .flatten()
                        .filter(|id| *id != aid)
                        .cloned()
                        .collect();

                    if target.id != "global" && asset.kind == "skill" {
                        if let Some(my_dir) = project_dirs.get(tool).filter(|d| !d.is_empty()) {
                            for peer in TOOLS {
                                if let (Some(peer_gr), Some(peer_dir)) = (
                                    global_roots.get(peer),
                                    project_dirs.get(peer).filter(|d| !d.is_empty()),
                                ) {
                                    if same_path(peer_dir, my_dir) {
                                        if let Some(peer_set) = global_names.get(&(
                                            peer_gr.clone(),
                                            asset.kind.clone(),
                                            asset.name.to_lowercase(),
                                        )) {
                                            for pid in peer_set {
                                                if pid != aid {
                                                    conflicting_global.insert(pid.clone());
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    let overlaps_global_dest = target.id != "global"
                        && !destination.is_empty()
                        && global_destinations
                            .get(&path_key(&destination))
                            .is_some_and(|gdests| gdests.iter().any(|gd| same_path(gd, &destination)));

                    if let Some(err) = error {
                        (Some("conflict".into()), err)
                    } else if target.id != "global" && !conflicting_global.is_empty() {
                        (
                            Some("conflict".into()),
                            "项目分配与共享目录可见的全局分配使用同名的不同资源".into(),
                        )
                    } else if overlaps_global_dest {
                        (
                            Some("conflict".into()),
                            "多个分配使用同一安装名称或目标路径".into(),
                        )
                    } else {
                        (None, String::new())
                    }
                };

                results.push(AssignmentEntry {
                    record: make_record(target, tool, aid, &asset.name, &source, &destination),
                    action,
                    reason,
                    preserve,
                });
            }
        }
    }
    Ok(results)
}

fn build_plan(
    db: &Connection,
    root: &Path,
    targets: &[TargetInfo],
    assets: &[Asset],
    homes: &BTreeMap<String, PathBuf>,
    project_dirs: Option<&BTreeMap<String, String>>,
) -> Result<(Vec<LinkRow>, HashMap<String, Operation>), String> {
    init_db(db)?;
    let root = absolute(root)?;
    let existing_list = read_all_links(db)?;
    let existing: HashMap<String, LinkRecord> = existing_list
        .iter()
        .map(|r| (r.key.clone(), r.clone()))
        .collect();
    let existing_destinations: HashMap<String, LinkRecord> = existing_list
        .iter()
        .map(|r| (path_key(&r.destination), r.clone()))
        .collect();
    let target_names: HashMap<&str, &str> =
        targets.iter().map(|t| (t.id.as_str(), t.name.as_str())).collect();

    let default_pdirs: BTreeMap<String, String> = TOOLS
        .iter()
        .map(|t| ((*t).to_string(), default_project_dir(t).to_string()))
        .collect();
    let pdirs = project_dirs.unwrap_or(&default_pdirs);

    let mut assignments = compute_assignments(&root, targets, assets, homes, pdirs)?;
    let mut group_indices: HashMap<String, Vec<usize>> = HashMap::new();
    for (idx, a) in assignments.iter().enumerate() {
        if !a.record.destination.is_empty() && a.action.as_deref() != Some("unbound") {
            group_indices
                .entry(path_key(&a.record.destination))
                .or_default()
                .push(idx);
        }
    }

    let mut wanted: BTreeSet<String> = BTreeSet::new();
    let mut shared: HashMap<String, Vec<String>> = HashMap::new();
    let mut duplicates: BTreeSet<String> = BTreeSet::new();
    let mut requested: BTreeSet<String> = BTreeSet::new();

    for (dest_key, indices) in &group_indices {
        let physical: Vec<usize> = indices.clone();
        if physical.is_empty() {
            continue;
        }
        for &i in &physical {
            wanted.insert(assignments[i].record.key.clone());
        }
        let old = existing_destinations.get(dest_key);
        if let Some(old_rec) = old {
            if physical.iter().any(|&i| {
                assignments[i].record.asset_id == old_rec.asset_id
                    && same_path(&assignments[i].record.destination, &old_rec.destination)
            }) {
                wanted.insert(old_rec.key.clone());
            }
        }
        let rep_idx = physical
            .iter()
            .copied()
            .find(|&i| old.is_some_and(|o| assignments[i].record.key == o.key))
            .unwrap_or(physical[0]);
        let rep_target = assignments[rep_idx].record.target_id.clone();
        let rep_asset = assignments[rep_idx].record.asset_id.clone();
        let rep_dest = assignments[rep_idx].record.destination.clone();
        let rep_key = assignments[rep_idx].record.key.clone();

        let mismatch = indices.iter().any(|&i| {
            assignments[i].record.target_id != rep_target
                || assignments[i].record.asset_id != rep_asset
                || !same_path(&assignments[i].record.destination, &rep_dest)
        }) || (physical.len() > 1
            && physical.iter().any(|&i| assignments[i].action.is_some()));

        if mismatch {
            for &i in &physical {
                if assignments[i].action.is_none() {
                    assignments[i].action = Some("conflict".into());
                    assignments[i].reason = "多个分配使用同一安装名称或目标路径".into();
                }
            }
            continue;
        }
        if assignments[rep_idx].action.is_some() {
            continue;
        }
        requested.insert(rep_key.clone());
        if let Some(old_rec) = old {
            if wanted.contains(&old_rec.key) && old_rec.asset_id == rep_asset {
                requested.insert(old_rec.key.clone());
            }
        }
        if physical.len() > 1 {
            let mut tool_list = Vec::new();
            for &i in &physical {
                let t = &assignments[i].record.tool;
                if !tool_list.contains(t) {
                    tool_list.push(t.clone());
                }
                if i != rep_idx {
                    duplicates.insert(assignments[i].record.key.clone());
                }
            }
            shared.insert(rep_key, tool_list);
        }
    }

    let mut protected_assignments: BTreeSet<(String, String, String)> = BTreeSet::new();
    let mut unplaced_assets: BTreeSet<(String, String)> = BTreeSet::new();
    let mut rows: Vec<LinkRow> = Vec::new();
    let mut operations: HashMap<String, Operation> = HashMap::new();

    for assignment in assignments {
        let record = assignment.record;
        if duplicates.contains(&record.key) {
            continue;
        }
        if let Some(act) = assignment.action {
            if assignment.preserve
                || (act == "conflict"
                    && (record.destination.is_empty() || record.source.is_empty()))
            {
                protected_assignments.insert((
                    record.target_id.clone(),
                    record.tool.clone(),
                    record.asset_id.clone(),
                ));
                if record.destination.is_empty() {
                    unplaced_assets.insert((record.target_id.clone(), record.asset_id.clone()));
                }
            }
            rows.push(make_row(&record, &act, &assignment.reason, ""));
            continue;
        }

        let source = PathBuf::from(&record.source);
        let destination = PathBuf::from(&record.destination);
        let other = existing_destinations.get(&path_key(&record.destination));
        let old = other.filter(|o| {
            o.asset_id == record.asset_id && same_path(&o.destination, &record.destination)
        });

        let mut adoption_digest = String::new();
        let mut actual_opt: Option<PathState> = None;

        let eval = (|| -> Result<(String, String), String> {
            if other.is_some() && old.is_none() {
                return Err("该路径由另一条受管链接占用，请先移除原链接".into());
            }
            if let Err(e) = validate_source(&root, &source, asset_kind(&record.asset_id)) {
                protected_assignments.insert((
                    record.target_id.clone(),
                    record.tool.clone(),
                    record.asset_id.clone(),
                ));
                return Err(e);
            }
            if source == destination
                || destination.starts_with(&source)
                || source.starts_with(&destination)
            {
                return Err("目标路径与资源源路径重叠".into());
            }
            if ["library", "targets", ".local", ".git"]
                .iter()
                .any(|part| destination.starts_with(root.join(part)))
            {
                return Err("目标路径位于资源库、分配配置、本地状态或 Git 目录".into());
            }
            let mut actual = inspect_path(&destination)?;
            let res = match actual.kind.as_str() {
                "missing" => ("create".into(), "目标路径尚无链接".into()),
                "link" => {
                    if let Some(old_rec) = old {
                        if !state_matches(&actual, &link_state(old_rec), &destination) {
                            return Err("目标为未受管或被修改的软链接".into());
                        }
                        if same_path(&old_rec.source, &record.source) {
                            ("keep".into(), "受管链接已指向资源".into())
                        } else {
                            ("relink".into(), "资源源路径已变更".into())
                        }
                    } else {
                        let actual_src = actual.source.clone().unwrap_or_default();
                        let peer = existing_destinations.get(&path_key(&actual_src));
                        let valid_peer = if let Some(p) = peer {
                            requested.contains(&p.key)
                                && record.target_id != "global"
                                && p.target_id != "global"
                                && p.target_id != record.target_id
                                && p.tool == record.tool
                                && p.asset_id == record.asset_id
                                && asset_kind(&record.asset_id) == "skill"
                                && same_path(&p.destination, &actual_src)
                                && same_path(&p.source, &record.source)
                                && inspect_path(Path::new(&p.destination))
                                    .map(|st| state_matches(&st, &link_state(p), Path::new(&p.destination)))
                                    .unwrap_or(false)
                        } else {
                            false
                        };
                        if !valid_peer {
                            return Err("目标为未受管或被修改的软链接".into());
                        }
                        let raw_target = fs::read_link(&destination)
                            .map_err(|e| e.to_string())?
                            .to_string_lossy()
                            .to_string();
                        actual = PathState {
                            kind: "alias".into(),
                            source: None,
                            target: Some(raw_target),
                            digest: None,
                            source_digest: None,
                        };
                        adoption_digest =
                            hash_json(&serde_json::to_value(&actual).unwrap_or_default());
                        (
                            "adopt".into(),
                            "原链接指向另一项目的同一受管 Skill，可备份并改为直接链接".into(),
                        )
                    }
                }
                "file" | "directory" => {
                    let dest_digest = tree_digest(&destination, false)?;
                    let src_digest = tree_digest(&source, false)?;
                    let has_cache = dest_digest != src_digest;
                    if has_cache
                        && (record.target_id == "global"
                            || asset_kind(&record.asset_id) != "skill"
                            || tree_digest(&destination, true)? != src_digest)
                    {
                        return Err("现有真实文件与资源内容不同".into());
                    }
                    if same_physical_file(&source, &destination) {
                        return Err("目标文件与资源源为同一文件".into());
                    }
                    adoption_digest = hash_json(&serde_json::json!([src_digest, dest_digest]));
                    actual = PathState {
                        kind: "real".into(),
                        source: None,
                        target: None,
                        digest: Some(dest_digest),
                        source_digest: Some(src_digest),
                    };
                    let reason = if has_cache {
                        "仅多出 Python 字节码缓存，可完整备份原目录并接管"
                    } else {
                        "真实文件与资源内容一致，可备份并接管"
                    };
                    ("adopt".into(), reason.into())
                }
                _ => return Err("现有目标类型不支持分发".into()),
            };
            actual_opt = Some(actual);
            Ok(res)
        })();

        let (action, reason) = match eval {
            Ok(pair) => pair,
            Err(err) => ("conflict".into(), err),
        };

        let mut row = make_row(&record, &action, &reason, &adoption_digest);
        if let Some(tools_vec) = shared.get(&record.key) {
            let names: Vec<&str> = tools_vec.iter().map(|t| label(t)).collect();
            row.reason
                .push_str(&format!("（共享链接：{}）", names.join("、")));
            row.tools = Some(tools_vec.clone());
        }
        if ACTIONS.contains(&action.as_str()) {
            if let Some(actual) = actual_opt {
                operations.insert(
                    row.key.clone(),
                    Operation {
                        row: row.clone(),
                        before: old.cloned(),
                        after: Some(record),
                        before_state: actual,
                        after_state: PathState {
                            kind: "link".into(),
                            source: Some(row.source.clone()),
                            target: None,
                            digest: None,
                            source_digest: None,
                        },
                        restore_from: None,
                        rollback_of: None,
                    },
                );
            }
        }
        rows.push(row);
    }

    for (key, old) in &existing {
        if wanted.contains(key)
            || protected_assignments.contains(&(
                old.target_id.clone(),
                old.tool.clone(),
                old.asset_id.clone(),
            ))
            || unplaced_assets.contains(&(old.target_id.clone(), old.asset_id.clone()))
        {
            continue;
        }
        let mut record = old.clone();
        if let Some(&tname) = target_names.get(old.target_id.as_str()) {
            record.target_name = tname.to_string();
        }
        let destination = PathBuf::from(&old.destination);
        match inspect_path(&destination) {
            Ok(actual) => {
                let reason_res = if actual.kind == "missing" {
                    Ok("受管链接已不存在，清理安装记录")
                } else if state_matches(&actual, &link_state(old), &destination) {
                    Ok("该位置不再分配资源，移除受管链接")
                } else {
                    Err("受管链接已被替换或修改，保留该位置".to_string())
                };
                match reason_res {
                    Ok(reason) => {
                        let row = make_row(&record, "remove", reason, "");
                        operations.insert(
                            row.key.clone(),
                            Operation {
                                row: row.clone(),
                                before: Some(old.clone()),
                                after: None,
                                before_state: actual,
                                after_state: PathState {
                                    kind: "missing".into(),
                                    source: None,
                                    target: None,
                                    digest: None,
                                    source_digest: None,
                                },
                                restore_from: None,
                                rollback_of: None,
                            },
                        );
                        rows.push(row);
                    }
                    Err(err) => rows.push(make_row(&record, "conflict", &err, "stale")),
                }
            }
            Err(err) => rows.push(make_row(&record, "conflict", &err, "stale")),
        }
    }

    rows.sort_by(|a, b| {
        (a.target_id != "global")
            .cmp(&(b.target_id != "global"))
            .then_with(|| a.target_id.cmp(&b.target_id))
            .then_with(|| a.tool.cmp(&b.tool))
            .then_with(|| a.asset_id.cmp(&b.asset_id))
            .then_with(|| a.destination.cmp(&b.destination))
            .then_with(|| a.action.cmp(&b.action))
    });
    Ok((rows, operations))
}

pub fn plan(
    db: &Connection,
    root: &Path,
    targets: &[TargetInfo],
    assets: &[Asset],
    homes: &BTreeMap<String, PathBuf>,
    project_dirs: Option<&BTreeMap<String, String>>,
) -> Result<Vec<LinkRow>, String> {
    Ok(build_plan(db, root, targets, assets, homes, project_dirs)?.0)
}

fn mkdir_parents(path: &Path, created: &mut Vec<PathBuf>) -> Result<(), String> {
    validate_parents(path)?;
    let mut ancestors: Vec<&Path> = path.ancestors().skip(1).collect();
    ancestors.reverse();
    for parent in ancestors {
        if fs::symlink_metadata(parent).is_err() {
            fs::create_dir(parent).map_err(|e| e.to_string())?;
            created.push(parent.to_path_buf());
        }
    }
    validate_parents(path)
}

fn create_symlink(path: &Path, source: &str, asset_id: &str) -> Result<(), String> {
    #[cfg(unix)]
    {
        let _ = asset_id;
        std::os::unix::fs::symlink(source, path).map_err(|e| e.to_string())
    }
    #[cfg(windows)]
    {
        let res = if asset_kind(asset_id) == "skill" {
            std::os::windows::fs::symlink_dir(source, path)
        } else {
            std::os::windows::fs::symlink_file(source, path)
        };
        res.map_err(|e| {
            if e.raw_os_error() == Some(1314) || e.kind() == std::io::ErrorKind::PermissionDenied {
                "Windows 创建符号链接需要开启开发者模式或管理员权限".to_string()
            } else {
                e.to_string()
            }
        })
    }
}

fn remove_symlink_or_file(path: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        if meta.is_dir() {
            return fs::remove_dir(path).map_err(|e| e.to_string());
        }
    }
    let _ = meta;
    fs::remove_file(path).map_err(|e| e.to_string())
}

struct FileChange {
    root: PathBuf,
    operation: Operation,
    backup: Option<PathBuf>,
    persistent_backup: Option<PathBuf>,
    created_link: bool,
    restored_original: bool,
    created_dirs: Vec<PathBuf>,
}

impl FileChange {
    fn new(root: PathBuf, operation: Operation) -> Self {
        Self {
            root,
            operation,
            backup: None,
            persistent_backup: None,
            created_link: false,
            restored_original: false,
            created_dirs: Vec::new(),
        }
    }

    fn destination(&self) -> PathBuf {
        PathBuf::from(&self.operation.row.destination)
    }

    fn execute(&mut self) -> Result<(), String> {
        let destination = self.destination();
        let before = self.operation.before_state.clone();
        let after = self.operation.after_state.clone();
        let actual = inspect_path(&destination)?;
        if !state_matches(&actual, &before, &destination) {
            return Err("目标路径已发生变化，请重新生成分发计划".into());
        }

        if after.kind == "link" {
            let after_src = after.source.as_deref().unwrap_or("");
            validate_source(
                &self.root,
                Path::new(after_src),
                asset_kind(&self.operation.row.asset_id),
            )?;
            if before.kind == "real"
                && Some(tree_digest(Path::new(after_src), false)?) != before.source_digest
            {
                return Err("接管的资源源文件已发生变化，请重新生成分发计划".into());
            }
            if before.kind == "alias" {
                let peer_str = actual.source.as_deref().unwrap_or("");
                let peer_path = Path::new(peer_str);
                if !state_matches(&inspect_path(peer_path)?, &after, peer_path) {
                    return Err("原链接指向的受管项目资源已变化，请重新预览".into());
                }
            }
            let mut dirs = std::mem::take(&mut self.created_dirs);
            let res = mkdir_parents(&destination, &mut dirs);
            self.created_dirs = dirs;
            res?;
        }

        if matches!(before.kind.as_str(), "link" | "real" | "alias") {
            let backup = if matches!(before.kind.as_str(), "real" | "alias") {
                if self.operation.row.action != "adopt" {
                    return Err("无法移动非受管真实文件".into());
                }
                let fname = destination
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                let b = self
                    .root
                    .join(".local")
                    .join("backups")
                    .join(Uuid::new_v4().simple().to_string())
                    .join(fname);
                let mut dirs = std::mem::take(&mut self.created_dirs);
                let res = mkdir_parents(&b, &mut dirs);
                self.created_dirs = dirs;
                res?;
                b
            } else {
                destination.with_file_name(format!(
                    ".localskillhub-{}",
                    Uuid::new_v4().simple()
                ))
            };
            if fs::symlink_metadata(&backup).is_ok() {
                return Err(format!("备份路径已存在：{}", backup.display()));
            }
            if !state_matches(&inspect_path(&destination)?, &before, &destination) {
                return Err("目标路径在执行时发生变化".into());
            }
            fs::rename(&destination, &backup).map_err(|e| {
                if matches!(before.kind.as_str(), "real" | "alias")
                    && e.raw_os_error() == Some(18)
                {
                    "原件与备份目录不在同一磁盘，无法安全接管".to_string()
                } else {
                    e.to_string()
                }
            })?;
            if matches!(before.kind.as_str(), "real" | "alias") {
                self.persistent_backup = Some(backup.clone());
            }
            self.backup = Some(backup);
        }

        if after.kind == "link" {
            let after_src = after.source.as_deref().unwrap_or("");
            create_symlink(&destination, after_src, &self.operation.row.asset_id)?;
            self.created_link = true;
        } else if matches!(after.kind.as_str(), "real" | "alias") {
            let source = self
                .operation
                .restore_from
                .clone()
                .ok_or_else(|| "缺少原件备份".to_string())?;
            if !state_matches(&inspect_path(&source)?, &after, &source) {
                return Err("原件备份已丢失或被修改".into());
            }
            if inspect_path(&destination)?.kind != "missing" {
                return Err("目标路径被占用".into());
            }
            fs::rename(&source, &destination).map_err(|e| {
                if e.raw_os_error() == Some(18) {
                    "原件备份与目标不在同一磁盘，无法安全回滚".to_string()
                } else {
                    e.to_string()
                }
            })?;
            self.restored_original = true;
        }
        Ok(())
    }

    fn undo(&mut self) -> Result<(), String> {
        let destination = self.destination();
        let after = &self.operation.after_state;
        if self.created_link {
            if !state_matches(&inspect_path(&destination)?, after, &destination) {
                return Err(format!("补偿失败，目标链接已被修改：{}", destination.display()));
            }
            remove_symlink_or_file(&destination)?;
            self.created_link = false;
        }
        if self.restored_original {
            let restore_to = self
                .operation
                .restore_from
                .as_ref()
                .ok_or_else(|| "缺少备份目标".to_string())?;
            if !state_matches(&inspect_path(&destination)?, after, &destination) {
                return Err(format!(
                    "补偿失败，恢复的文件已被修改：{}",
                    destination.display()
                ));
            }
            if inspect_path(restore_to)?.kind != "missing" {
                return Err("补偿失败，原件备份路径被占用".into());
            }
            fs::rename(&destination, restore_to).map_err(|e| e.to_string())?;
            self.restored_original = false;
        }
        if let Some(backup) = self.backup.take() {
            if !state_matches(&inspect_path(&backup)?, &self.operation.before_state, &backup) {
                return Err(format!("补偿失败，临时备份已被修改：{}", backup.display()));
            }
            if inspect_path(&destination)?.kind != "missing" {
                return Err(format!(
                    "补偿失败，目标被占用，备份保留在 {}",
                    backup.display()
                ));
            }
            fs::rename(&backup, &destination).map_err(|e| e.to_string())?;
        }
        for dir in self.created_dirs.iter().rev() {
            let _ = fs::remove_dir(dir);
        }
        Ok(())
    }

    fn finish(&mut self) -> Result<(), String> {
        if let Some(ref backup) = self.backup {
            if self.persistent_backup.is_none() {
                if !state_matches(&inspect_path(backup)?, &self.operation.before_state, backup) {
                    return Err(format!("临时备份已被修改，请检查：{}", backup.display()));
                }
                remove_symlink_or_file(backup)?;
                self.backup = None;
            }
        }
        if self.restored_original {
            if let Some(ref rf) = self.operation.restore_from {
                if let Some(parent) = rf.parent() {
                    let _ = fs::remove_dir(parent);
                }
            }
        }
        Ok(())
    }
}

fn insert_event(
    db: &Connection,
    op: &Operation,
    status: &str,
    message: &str,
    backup: Option<&Path>,
) -> Result<(), String> {
    let before_rec = serde_json::to_string(&op.before).map_err(|e| e.to_string())?;
    let after_rec = serde_json::to_string(&op.after).map_err(|e| e.to_string())?;
    let before_st = serde_json::to_string(&op.before_state).map_err(|e| e.to_string())?;
    let after_st = serde_json::to_string(&op.after_state).map_err(|e| e.to_string())?;
    let backup_str = backup.map(|p| p.to_string_lossy().to_string());
    db.execute(
        "INSERT INTO events (
            created_at, action, target_id, tool, asset_id, destination, status,
            message, before_record, after_record, before_state, after_state,
            backup_path, rollback_of
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        params![
            Utc::now().to_rfc3339(),
            op.row.action,
            op.row.target_id,
            op.row.tool,
            op.row.asset_id,
            op.row.destination,
            status,
            message,
            before_rec,
            after_rec,
            before_st,
            after_st,
            backup_str,
            op.rollback_of,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn update_record(db: &Connection, op: &Operation) -> Result<(), String> {
    if let Some(ref before) = op.before {
        db.execute("DELETE FROM links WHERE key = ?1", params![before.key])
            .map_err(|e| e.to_string())?;
    }
    if let Some(ref after) = op.after {
        db.execute(
            "INSERT INTO links (
                key, target_id, target_name, tool, asset_id, name, source, destination
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                after.key,
                after.target_id,
                after.target_name,
                after.tool,
                after.asset_id,
                after.name,
                after.source,
                after.destination
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn verify_record(db: &Connection, op: &Operation) -> Result<(), String> {
    let actual = records_at(db, &op.row.destination)?;
    let expected: Vec<LinkRecord> = op.before.clone().into_iter().collect();
    if actual != expected {
        return Err("安装记录已变更，请重新生成分发计划".into());
    }
    Ok(())
}

fn run_operations(
    db: &Connection,
    root: &Path,
    operations: Vec<Operation>,
) -> Result<serde_json::Value, String> {
    let mut completed: Vec<FileChange> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    let mut failed: usize = 0;

    let tx_res = (|| -> Result<(), String> {
        for op in operations {
            let mut change = FileChange::new(root.to_path_buf(), op.clone());
            db.execute_batch("SAVEPOINT link_operation;")
                .map_err(|e| e.to_string())?;
            let step = (|| -> Result<(), String> {
                verify_record(db, &op)?;
                change.execute()?;
                update_record(db, &op)?;
                insert_event(
                    db,
                    &op,
                    "success",
                    &op.row.reason,
                    change.persistent_backup.as_deref(),
                )?;
                Ok(())
            })();
            match step {
                Ok(()) => {
                    db.execute_batch("RELEASE link_operation;")
                        .map_err(|e| e.to_string())?;
                    completed.push(change);
                }
                Err(mut msg) => {
                    let _ = db.execute_batch("ROLLBACK TO link_operation; RELEASE link_operation;");
                    if let Err(undo_err) = change.undo() {
                        msg.push_str(&format!("；{undo_err}"));
                    }
                    failed += 1;
                    errors.push(format!("{}：{msg}", op.row.destination));
                    let _ = insert_event(db, &op, "error", &msg, None);
                }
            }
        }
        db.execute_batch("COMMIT;").map_err(|e| e.to_string())
    })();

    if let Err(tx_err) = tx_res {
        let _ = db.execute_batch("ROLLBACK;");
        let mut comp_errors = Vec::new();
        for change in completed.iter_mut().rev() {
            if let Err(ue) = change.undo() {
                comp_errors.push(ue);
            }
        }
        let mut msg = format!("链接事务失败：{tx_err}");
        if !comp_errors.is_empty() {
            msg.push_str(&format!("；补偿失败：{}", comp_errors.join("；")));
        }
        return Err(msg);
    }

    let applied = completed.len();
    let mut agy_agent_dirs: BTreeMap<PathBuf, String> = BTreeMap::new();
    for change in &completed {
        if change.operation.row.tool == "agy"
            && asset_kind(&change.operation.row.asset_id) == "subagent"
        {
            if let Some(parent) = Path::new(&change.operation.row.destination).parent() {
                agy_agent_dirs.insert(
                    parent.to_path_buf(),
                    change.operation.row.target_id.clone(),
                );
            }
        }
    }
    for mut change in completed {
        if let Err(e) = change.finish() {
            errors.push(e);
        }
    }
    for (agents_dir, tid) in agy_agent_dirs {
        if let Err(e) = catalog::reconcile_agy_agent_plugin(&agents_dir, &tid) {
            errors.push(e);
        }
    }
    Ok(serde_json::json!({
        "applied": applied,
        "failed": failed,
        "errors": errors,
    }))
}

pub fn apply(
    db: &Connection,
    root: &Path,
    targets: &[TargetInfo],
    assets: &[Asset],
    homes: &BTreeMap<String, PathBuf>,
    revision: &str,
    keys: &[String],
    project_dirs: Option<&BTreeMap<String, String>>,
) -> Result<serde_json::Value, String> {
    let root = absolute(root)?;
    init_db(db)?;
    db.execute_batch("BEGIN IMMEDIATE;")
        .map_err(|e| format!("无法锁定链接数据库：{e}"))?;

    let check = (|| -> Result<Vec<Operation>, String> {
        let (rows, mut operations) = build_plan(db, &root, targets, assets, homes, project_dirs)?;
        if plan_revision(&rows) != revision {
            return Err("分发计划已变更，请重新生成计划".into());
        }
        let mut selected = Vec::new();
        let mut seen = BTreeSet::new();
        for k in keys {
            if seen.insert(k) {
                let Some(op) = operations.remove(k) else {
                    return Err("所选操作不存在或不可执行，请重新选择".into());
                };
                selected.push(op);
            }
        }
        Ok(selected)
    })();

    match check {
        Ok(ops) => run_operations(db, &root, ops),
        Err(e) => {
            let _ = db.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

#[derive(Debug, Clone)]
struct EventRecord {
    id: i64,
    created_at: String,
    action: String,
    target_id: String,
    tool: String,
    asset_id: String,
    destination: String,
    status: String,
    message: String,
    before_record: Option<String>,
    after_record: Option<String>,
    before_state: Option<String>,
    after_state: Option<String>,
    backup_path: Option<String>,
}

fn read_event_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<EventRecord> {
    Ok(EventRecord {
        id: row.get("id")?,
        created_at: row.get("created_at")?,
        action: row.get("action")?,
        target_id: row.get("target_id")?,
        tool: row.get("tool")?,
        asset_id: row.get("asset_id")?,
        destination: row.get("destination")?,
        status: row.get("status")?,
        message: row.get("message")?,
        before_record: row.get("before_record")?,
        after_record: row.get("after_record")?,
        before_state: row.get("before_state")?,
        after_state: row.get("after_state")?,
        backup_path: row.get("backup_path")?,
    })
}

fn rollback_eligible(db: &Connection, event: &EventRecord) -> bool {
    if event.status != "success" || !ACTIONS.contains(&event.action.as_str()) {
        return false;
    }
    let (Some(bs_raw), Some(as_raw)) = (&event.before_state, &event.after_state) else {
        return false;
    };
    let (Ok(before_state), Ok(after_state)) = (
        serde_json::from_str::<PathState>(bs_raw),
        serde_json::from_str::<PathState>(as_raw),
    ) else {
        return false;
    };
    if before_state == after_state {
        return false;
    }
    let latest_id: Option<i64> = db
        .query_row(
            "SELECT e.id FROM events e
             WHERE e.destination = ?1 AND e.status = 'success' AND e.rollback_of IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM events r WHERE r.rollback_of = e.id AND r.status = 'success'
               )
             ORDER BY e.id DESC LIMIT 1",
            params![event.destination],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    if latest_id != Some(event.id) {
        return false;
    }
    let after_record: Option<LinkRecord> = event
        .after_record
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let expected: Vec<LinkRecord> = after_record.into_iter().collect();
    if records_at(db, &event.destination).ok().as_ref() != Some(&expected) {
        return false;
    }
    let dest_path = Path::new(&event.destination);
    let Ok(actual_dest) = inspect_path(dest_path) else {
        return false;
    };
    if !state_matches(&actual_dest, &after_state, dest_path) {
        return false;
    }
    if matches!(before_state.kind.as_str(), "real" | "alias") {
        let Some(ref bp) = event.backup_path else {
            return false;
        };
        if bp.is_empty() {
            return false;
        }
        let bpath = Path::new(bp);
        let Ok(actual_backup) = inspect_path(bpath) else {
            return false;
        };
        if !state_matches(&actual_backup, &before_state, bpath) {
            return false;
        }
    }
    true
}

fn format_event_json(db: &Connection, event: &EventRecord, forced_rollback: Option<bool>) -> serde_json::Value {
    let before_rec: Option<LinkRecord> = event
        .before_record
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let after_rec: Option<LinkRecord> = event
        .after_record
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let source = after_rec
        .as_ref()
        .or(before_rec.as_ref())
        .map(|r| r.source.clone())
        .unwrap_or_default();
    let before_source = match (&before_rec, &after_rec) {
        (Some(b), Some(a)) if b.source != a.source => b.source.clone(),
        _ => String::new(),
    };
    let can_rb = forced_rollback.unwrap_or_else(|| rollback_eligible(db, event));
    serde_json::json!({
        "id": event.id,
        "created_at": event.created_at,
        "action": event.action,
        "target_id": event.target_id,
        "tool": event.tool,
        "asset_id": event.asset_id,
        "destination": event.destination,
        "status": event.status,
        "message": event.message,
        "source": source,
        "before_source": before_source,
        "backup_path": event.backup_path.clone().unwrap_or_default(),
        "can_rollback": can_rb,
    })
}

pub fn history(db: &Connection) -> Result<Vec<serde_json::Value>, String> {
    init_db(db)?;
    let mut stmt = db
        .prepare("SELECT * FROM events ORDER BY id DESC LIMIT 100")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], read_event_row)
        .map_err(|e| e.to_string())?;
    let mut events = Vec::new();
    for r in rows {
        events.push(r.map_err(|e| e.to_string())?);
    }
    Ok(events
        .iter()
        .map(|ev| format_event_json(db, ev, None))
        .collect())
}

#[allow(clippy::too_many_arguments)]
pub fn history_page(
    db: &Connection,
    page: usize,
    page_size: usize,
    target_id: &str,
    tool: &str,
    action: &str,
    status: &str,
    query: &str,
) -> Result<serde_json::Value, String> {
    init_db(db)?;
    let mut action_counts: BTreeMap<String, i64> = BTreeMap::new();
    let mut target_counts: BTreeMap<String, i64> = BTreeMap::new();
    let mut tool_counts: BTreeMap<String, i64> = BTreeMap::new();
    let mut status_counts: BTreeMap<String, i64> = BTreeMap::new();
    status_counts.insert("success".into(), 0);
    status_counts.insert("error".into(), 0);
    let mut total_all: i64 = 0;

    {
        let mut stmt = db
            .prepare(
                "SELECT action, target_id, tool, status, COUNT(*) AS cnt
                 FROM events GROUP BY action, target_id, tool, status",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for r in rows {
            let (act, tid, tl, st, cnt) = r.map_err(|e| e.to_string())?;
            total_all += cnt;
            *action_counts.entry(act).or_insert(0) += cnt;
            *target_counts.entry(tid).or_insert(0) += cnt;
            if !tl.is_empty() {
                *tool_counts.entry(tl).or_insert(0) += cnt;
            }
            *status_counts.entry(st).or_insert(0) += cnt;
        }
    }

    let mut clauses: Vec<String> = Vec::new();
    let mut sql_params: Vec<rusqlite::types::Value> = Vec::new();
    if !target_id.is_empty() {
        clauses.push("e.target_id = ?".into());
        sql_params.push(target_id.to_string().into());
    }
    if !tool.is_empty() {
        clauses.push("e.tool = ?".into());
        sql_params.push(tool.to_string().into());
    }
    if !action.is_empty() {
        clauses.push("e.action = ?".into());
        sql_params.push(action.to_string().into());
    }
    if matches!(status, "success" | "error") {
        clauses.push("e.status = ?".into());
        sql_params.push(status.to_string().into());
    } else if status == "rollbackable" {
        clauses.push("e.status = 'success' AND e.action IN ('create','remove','relink','adopt')".into());
        clauses.push(
            "e.id IN (
                SELECT MAX(e2.id)
                FROM events e2
                WHERE e2.status = 'success'
                  AND e2.rollback_of IS NULL
                  AND NOT EXISTS (
                      SELECT 1 FROM events r WHERE r.rollback_of = e2.id AND r.status = 'success'
                  )
                GROUP BY e2.destination
            )"
            .into(),
        );
    }

    let search = query.trim().to_lowercase();
    if !search.is_empty() {
        let escaped = search
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let pattern = format!("%{escaped}%");
        clauses.push(
            "(LOWER(e.asset_id) LIKE ? ESCAPE '\\' OR LOWER(e.destination) LIKE ? ESCAPE '\\' \
              OR LOWER(e.message) LIKE ? ESCAPE '\\' OR LOWER(e.target_id) LIKE ? ESCAPE '\\')"
                .into(),
        );
        for _ in 0..4 {
            sql_params.push(pattern.clone().into());
        }
    }

    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };

    let page_size = page_size.clamp(1, 200);
    let (items, total, actual_page) = if status == "rollbackable" {
        let mut stmt = db
            .prepare(&format!("SELECT e.* FROM events e{where_sql} ORDER BY e.id DESC"))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params_from_iter(sql_params.iter()), read_event_row)
            .map_err(|e| e.to_string())?;
        let mut candidates = Vec::new();
        for r in rows {
            candidates.push(r.map_err(|e| e.to_string())?);
        }
        let eligible: Vec<EventRecord> = candidates
            .into_iter()
            .filter(|ev| rollback_eligible(db, ev))
            .collect();
        let total = eligible.len();
        let max_page = 1usize.max(total.div_ceil(page_size));
        let actual_page = page.max(1).min(max_page);
        let start = (actual_page - 1) * page_size;
        let items: Vec<serde_json::Value> = eligible
            .iter()
            .skip(start)
            .take(page_size)
            .map(|ev| format_event_json(db, ev, Some(true)))
            .collect();
        (items, total, actual_page)
    } else {
        let total_i64: i64 = db
            .query_row(
                &format!("SELECT COUNT(*) FROM events e{where_sql}"),
                params_from_iter(sql_params.iter()),
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let total = total_i64.max(0) as usize;
        let max_page = 1usize.max(total.div_ceil(page_size));
        let actual_page = page.max(1).min(max_page);
        let offset = (actual_page - 1) * page_size;
        let mut page_params = sql_params;
        page_params.push((page_size as i64).into());
        page_params.push((offset as i64).into());
        let mut stmt = db
            .prepare(&format!(
                "SELECT e.* FROM events e{where_sql} ORDER BY e.id DESC LIMIT ? OFFSET ?"
            ))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params_from_iter(page_params.iter()), read_event_row)
            .map_err(|e| e.to_string())?;
        let mut events = Vec::new();
        for r in rows {
            events.push(r.map_err(|e| e.to_string())?);
        }
        let items: Vec<serde_json::Value> = events
            .iter()
            .map(|ev| format_event_json(db, ev, None))
            .collect();
        (items, total, actual_page)
    };

    Ok(serde_json::json!({
        "items": items,
        "total": total,
        "page": actual_page,
        "page_size": page_size,
        "facets": {
            "total": total_all,
            "actions": action_counts,
            "targets": target_counts,
            "tools": tool_counts,
            "statuses": status_counts,
        }
    }))
}

pub fn rollback(
    db: &Connection,
    root: &Path,
    event_id: i64,
) -> Result<serde_json::Value, String> {
    let root = absolute(root)?;
    init_db(db)?;
    db.execute_batch("BEGIN IMMEDIATE;")
        .map_err(|e| format!("无法锁定链接数据库：{e}"))?;

    let prep = (|| -> Result<Operation, String> {
        let event: Option<EventRecord> = db
            .query_row(
                "SELECT * FROM events WHERE id = ?1",
                params![event_id],
                read_event_row,
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some(ev) = event else {
            return Err("该操作不可回滚，链接、安装记录或备份已变更".into());
        };
        if !rollback_eligible(db, &ev) {
            return Err("该操作不可回滚，链接、安装记录或备份已变更".into());
        }
        let before_record: Option<LinkRecord> = ev
            .before_record
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok());
        let after_record: Option<LinkRecord> = ev
            .after_record
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok());
        let mut before_state: PathState =
            serde_json::from_str(ev.before_state.as_deref().unwrap_or("null"))
                .map_err(|e| e.to_string())?;
        let after_state: PathState =
            serde_json::from_str(ev.after_state.as_deref().unwrap_or("null"))
                .map_err(|e| e.to_string())?;
        let record = before_record
            .clone()
            .or_else(|| after_record.clone())
            .ok_or_else(|| "缺少历史安装记录".to_string())?;

        if before_state.kind == "link" {
            let Some(ref brec) = before_record else {
                return Err("历史链接与原安装记录不一致，无法回滚".into());
            };
            if !before_state
                .source
                .as_deref()
                .is_some_and(|s| same_path(s, &brec.source))
            {
                return Err("历史链接与原安装记录不一致，无法回滚".into());
            }
            before_state = link_state(brec);
        }
        let row = make_row(&record, "rollback", &format!("撤销链接操作 #{event_id}"), "");
        let restore_from = if matches!(before_state.kind.as_str(), "real" | "alias") {
            let bp = PathBuf::from(ev.backup_path.unwrap_or_default());
            if !inside(&bp, &root.join(".local").join("backups")) {
                return Err("备份路径越界".into());
            }
            Some(bp)
        } else {
            None
        };
        Ok(Operation {
            row,
            before: after_record,
            after: before_record,
            before_state: after_state,
            after_state: before_state,
            restore_from,
            rollback_of: Some(event_id),
        })
    })();

    match prep {
        Ok(op) => run_operations(db, &root, vec![op]),
        Err(e) => {
            let _ = db.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}
