pub mod fetch;

use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use crate::catalog::{
    self, atomic_write, canonicalize_meta_table, check_kind, check_portable_name, check_root,
    check_slug, check_stat, check_upstream_kind, detail, inventory, is_blocked_name,
    is_ignored_name, parse_asset_key, parse_asset_metadata, parse_content, path_identity,
    paths_overlap, repo_path, require_directory, require_file, to_posix_rel, upstream_parts,
    upstream_path, upstream_to_toml, walk_payload, Asset, UpstreamMeta,
};
use crate::distribution as links;
use self::fetch as upstream_fetch;
use crate::ops::lock::WorkspaceLock;
use crate::ops::Hub;

pub const PREVIEW_TTL: f64 = 60.0 * 60.0;
pub const PREVIEWS_DIR: &str = "upstream-preview";
pub const BACKUPS_DIR: &str = "upstream-backups";

static TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-f0-9]{32}$").unwrap());

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GroupSpec {
    pub provider: String,
    pub repo: String,
    pub channel: String,
    pub path: String,
    #[serde(rename = "ref")]
    pub git_ref: String,
    #[serde(default = "default_kind")]
    pub kind: String,
}

fn default_kind() -> String {
    "skill".into()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreviewRow {
    pub key: String,
    pub name: String,
    pub path: String,
    pub asset_id: String,
    pub status: String,
    pub sync_metadata: bool,
    pub reason: String,
    pub added: usize,
    pub removed: usize,
    pub changed: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct EvaluatedEntry {
    row: PreviewRow,
    source: UpstreamMeta,
    local_digest: String,
    remote_digest: String,
    meta_digest: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    restore_alias: bool,
    updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PreviewRecord {
    version: u32,
    token: String,
    created: f64,
    group: GroupSpec,
    revision: String,
    paths: Option<Vec<String>>,
    state: Vec<EvaluatedEntry>,
}

pub fn normalized(value: &str) -> String {
    value.nfc().collect::<String>().to_lowercase()
}

fn file_hash(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    Ok(hex::encode(Sha256::digest(&bytes)))
}

fn file_map(path: &Path) -> Result<BTreeMap<String, String>, String> {
    catalog::assert_real_path(path, false)?;
    if path.is_file() {
        require_file(path)?;
        let mut m = BTreeMap::new();
        m.insert(String::new(), file_hash(path)?);
        return Ok(m);
    }
    let (files, _) = walk_payload(path)?;
    let mut map = BTreeMap::new();
    for f in files {
        let rel = f
            .strip_prefix(path)
            .map_err(|_| "路径越界".to_string())?;
        let key = to_posix_rel(rel).nfc().collect::<String>();
        map.insert(key, file_hash(&f)?);
    }
    Ok(map)
}

fn digest_map(files: &BTreeMap<String, String>) -> String {
    let serialized = serde_json::to_string(files).unwrap_or_default();
    hex::encode(Sha256::digest(serialized.as_bytes()))
}

pub fn digest(path: &Path) -> Result<String, String> {
    let abs = catalog::absolute_path(path);
    Ok(digest_map(&file_map(&abs)?))
}

fn group_tuple(provider: &str, repo: &str, channel: &str) -> (String, String, String) {
    (
        provider.to_string(),
        normalized(repo),
        normalized(channel),
    )
}

pub fn group_info(
    _root: &Path,
    provider: &str,
    repo: &str,
    channel: &str,
    git_ref: &str,
    kind: &str,
) -> Result<GroupSpec, String> {
    let kind = check_kind(kind)?;
    if kind == "subagent" && provider != "github" {
        return Err("Subagent 上游仅支持 GitHub".into());
    }
    let dummy = UpstreamMeta {
        provider: provider.into(),
        repo: repo.into(),
        channel: if channel.is_empty() {
            "default".into()
        } else {
            channel.into()
        },
        path: String::new(),
        revision: String::new(),
        git_ref: git_ref.into(),
        digest: String::new(),
        modified: false,
    };
    upstream_parts(&dummy)?;
    Ok(GroupSpec {
        provider: dummy.provider,
        repo: dummy.repo,
        channel: dummy.channel,
        path: String::new(),
        git_ref: dummy.git_ref,
        kind: kind.into(),
    })
}

fn checked_inventory(root: &Path) -> Result<Vec<Asset>, String> {
    let (assets, issues) = inventory(root)?;
    if !issues.is_empty() {
        let preview_issues: Vec<&str> = issues.iter().take(3).map(String::as_str).collect();
        return Err(format!(
            "有资源无法验证，请先处理资源库校验错误：{}",
            preview_issues.join("；")
        ));
    }
    Ok(assets)
}

fn matching_assets<'a>(assets: &'a [Asset], group: &GroupSpec) -> Vec<&'a Asset> {
    let g = group_tuple(&group.provider, &group.repo, &group.channel);
    assets
        .iter()
        .filter(|a| {
            a.kind == group.kind
                && a.upstream.as_ref().is_some_and(|u| {
                    group_tuple(&u.provider, &u.repo, &u.channel) == g
                })
        })
        .collect()
}

fn meta_path(root: &Path, asset_id: &str) -> Result<PathBuf, String> {
    let (kind, slug) = parse_asset_key(asset_id)?;
    repo_path(root, &["library", kind, &slug, "meta.toml"])
}

fn remote_skills(download: &Path) -> Result<Vec<(String, PathBuf)>, String> {
    catalog::assert_real_path(download, false)?;
    let mut found = Vec::new();
    let mut todo = vec![download.to_path_buf()];
    while let Some(directory) = todo.pop() {
        require_directory(&directory)?;
        let entry = directory.join("SKILL.md");
        if fs::symlink_metadata(&entry).is_ok() {
            let rel = directory
                .strip_prefix(download)
                .map(to_posix_rel)
                .unwrap_or_default();
            let rel_str = if rel == "." { String::new() } else { rel };
            found.push((rel_str, directory.clone()));
            let valid_outer = (|| -> Result<(), String> {
                require_file(&entry)?;
                let text = String::from_utf8(fs::read(&entry).map_err(|e| e.to_string())?)
                    .map_err(|e| e.to_string())?;
                parse_content("skill", &text)?;
                walk_payload(&directory)?;
                Ok(())
            })();
            if valid_outer.is_ok() {
                continue;
            }
        }
        let mut children: Vec<PathBuf> = fs::read_dir(&directory)
            .map_err(|e| e.to_string())?
            .flatten()
            .map(|e| e.path())
            .filter(|c| !is_ignored_name(c) && !is_blocked_name(c))
            .collect();
        children.sort();
        children.reverse();
        for child in children {
            let meta = check_stat(&child)?;
            if meta.is_dir() {
                todo.push(child);
            }
        }
    }
    found.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(found)
}

fn is_remote_markdown_agent_path(download: &Path, child: &Path) -> bool {
    if catalog::is_reserved_markdown_doc(child) {
        return false;
    }
    let lower_name = child
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if lower_name.ends_with(".agent.md") {
        return true;
    }
    if !lower_name.ends_with(".md") {
        return false;
    }
    let Ok(rel) = child.strip_prefix(download) else {
        return false;
    };
    rel.parent().is_some_and(|parent| {
        parent.components().any(|comp| {
            let seg = comp.as_os_str().to_string_lossy().to_ascii_lowercase();
            matches!(seg.as_str(), "agents" | "subagents")
        })
    })
}

fn remote_subagents(download: &Path) -> Result<Vec<(String, PathBuf)>, String> {
    catalog::assert_real_path(download, false)?;
    let mut toml_found: Vec<(String, String, PathBuf)> = Vec::new();
    let mut md_found: Vec<(String, String, PathBuf)> = Vec::new();
    let mut todo = vec![download.to_path_buf()];
    while let Some(directory) = todo.pop() {
        require_directory(&directory)?;
        let mut children: Vec<PathBuf> = fs::read_dir(&directory)
            .map_err(|e| e.to_string())?
            .flatten()
            .map(|e| e.path())
            .collect();
        children.sort();
        children.reverse();
        for child in children {
            if is_ignored_name(&child) || is_blocked_name(&child) {
                continue;
            }
            let meta = check_stat(&child)?;
            if meta.is_dir() {
                todo.push(child);
            } else {
                let is_toml = child
                    .extension()
                    .map(|e| e.to_string_lossy().eq_ignore_ascii_case("toml"))
                    .unwrap_or(false);
                let is_md = !is_toml && is_remote_markdown_agent_path(download, &child);
                if !is_toml && !is_md {
                    continue;
                }
                if let Ok(bytes) = fs::read(&child) {
                    if let Ok(text) = String::from_utf8(bytes) {
                        if let Ok((parsed_name, _)) = parse_content("subagent", &text) {
                            if let Ok(rel) = child.strip_prefix(download) {
                                let entry = (
                                    parsed_name.to_ascii_lowercase(),
                                    to_posix_rel(rel),
                                    child,
                                );
                                if is_toml {
                                    toml_found.push(entry);
                                } else {
                                    md_found.push(entry);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    toml_found.sort_by(|a, b| a.1.cmp(&b.1));
    md_found.sort_by(|a, b| a.1.cmp(&b.1));
    let mut seen_names: BTreeSet<String> = toml_found.iter().map(|e| e.0.clone()).collect();
    let mut found: Vec<(String, PathBuf)> = toml_found.into_iter().map(|(_, r, p)| (r, p)).collect();
    for (name_key, rel, path) in md_found {
        if seen_names.insert(name_key) {
            found.push((rel, path));
        }
    }
    found.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(found)
}

fn payload_exists(path: &Path, kind: &str) -> bool {
    let entry = if kind == "skill" {
        path.join("SKILL.md")
    } else {
        path.to_path_buf()
    };
    fs::symlink_metadata(&entry).is_ok()
}

fn unique_id(
    name: &str,
    path: &str,
    group: &GroupSpec,
    reserved: &mut BTreeSet<String>,
    kind: &str,
) -> Result<String, String> {
    let name = check_portable_name(name)?;
    let mut candidate: String = name.chars().take(64).collect();
    candidate = candidate.trim_end_matches('.').to_string();
    if reserved.contains(&normalized(&candidate)) {
        let seed = serde_json::to_string(&[
            &group.provider,
            &group.repo,
            &group.channel,
            &path.to_string(),
        ])
        .unwrap_or_default();
        let suffix = &hex::encode(Sha256::digest(seed.as_bytes()))[..10];
        let prefix: String = candidate.chars().take(53).collect();
        let base = format!("{}-{suffix}", prefix.trim_end_matches('.'));
        candidate = base.clone();
        let mut attempt = 1usize;
        while reserved.contains(&normalized(&candidate)) {
            let b59: String = base.chars().take(59).collect();
            candidate = format!("{b59}-{attempt}");
            attempt += 1;
        }
    }
    check_slug(&candidate)?;
    reserved.insert(normalized(&candidate));
    Ok(format!("{kind}/{candidate}"))
}

#[allow(clippy::too_many_arguments)]
fn make_preview_item(
    path: &str,
    name: &str,
    asset_id: &str,
    status: &str,
    reason: &str,
    local: &BTreeMap<String, String>,
    remote: &BTreeMap<String, String>,
    sync_metadata: bool,
) -> PreviewRow {
    let added = remote.keys().filter(|k| !local.contains_key(*k)).count();
    let removed = local.keys().filter(|k| !remote.contains_key(*k)).count();
    let changed = local
        .iter()
        .filter(|(k, v)| remote.get(*k).is_some_and(|rv| rv != *v))
        .count();
    let key_seed = serde_json::to_string(&[path, asset_id]).unwrap_or_default();
    let key = hex::encode(Sha256::digest(key_seed.as_bytes()))[..24].to_string();
    PreviewRow {
        key,
        name: name.into(),
        path: path.into(),
        asset_id: asset_id.into(),
        status: status.into(),
        sync_metadata,
        reason: reason.into(),
        added,
        removed,
        changed,
    }
}

pub fn is_writable(row: &PreviewRow) -> bool {
    matches!(row.status.as_str(), "new" | "update") || row.sync_metadata
}

fn evaluate(
    root: &Path,
    download: &Path,
    group_in: &GroupSpec,
    revision: &str,
    paths: Option<&[String]>,
    assets_opt: Option<&[Asset]>,
) -> Result<Vec<EvaluatedEntry>, String> {
    let owned_assets;
    let assets = match assets_opt {
        Some(a) => a,
        None => {
            owned_assets = checked_inventory(root)?;
            &owned_assets
        }
    };
    let kind = group_in.kind.as_str();
    let matching = matching_assets(assets, group_in);
    let mut existing: HashMap<String, &Asset> = HashMap::new();
    for a in &matching {
        let up = a.upstream.as_ref().unwrap();
        if existing.insert(normalized(&up.path), *a).is_some() {
            return Err("来源组内存在重复的上游路径，请先统一来源记录".into());
        }
    }

    let mut reserved: BTreeSet<String> = assets
        .iter()
        .filter(|a| a.kind == kind)
        .map(|a| normalized(&a.slug))
        .collect();
    let mut reserved_names: HashMap<String, String> = assets
        .iter()
        .filter(|a| a.kind == kind)
        .map(|a| (normalized(&a.name), a.id.clone()))
        .collect();
    let tracked_paths: HashMap<(String, String, String), String> = assets
        .iter()
        .filter_map(|a| {
            if a.kind != kind {
                return None;
            }
            let u = a.upstream.as_ref()?;
            Some((
                (
                    u.provider.clone(),
                    normalized(&u.repo),
                    normalized(&u.path),
                ),
                a.id.clone(),
            ))
        })
        .collect();
    let registered_dirs: Vec<Vec<String>> = assets
        .iter()
        .map(|a| path_identity(&root.join(&a.source)))
        .collect();

    let mut group = group_in.clone();
    if !matching.is_empty() {
        let first = matching[0].upstream.as_ref().unwrap();
        if matching
            .iter()
            .any(|a| a.upstream.as_ref().unwrap().git_ref != group.git_ref)
        {
            return Err("来源组的跟踪分支或版本已变更，请重新预览".into());
        }
        group.repo = first.repo.clone();
        group.channel = first.channel.clone();
        if matching.iter().any(|a| {
            let u = a.upstream.as_ref().unwrap();
            u.repo != group.repo || u.channel != group.channel
        }) {
            return Err("同组来源目录大小写不一致，请先统一来源记录".into());
        }
    }

    if let Some(req_paths) = paths {
        let req_set: BTreeSet<&str> = req_paths.iter().map(String::as_str).collect();
        let reg_set: BTreeSet<&str> = matching
            .iter()
            .map(|a| a.upstream.as_ref().unwrap().path.as_str())
            .collect();
        if req_set != reg_set {
            return Err("来源组已登记的路径发生变化，请重新检查上游".into());
        }
        for p in req_paths {
            let coord = UpstreamMeta {
                provider: group.provider.clone(),
                repo: group.repo.clone(),
                channel: group.channel.clone(),
                path: p.clone(),
                revision: String::new(),
                git_ref: group.git_ref.clone(),
                digest: String::new(),
                modified: false,
            };
            upstream_parts(&coord)?;
            check_upstream_kind(kind, &coord)?;
        }
    }

    let mut candidates: Vec<(String, PathBuf)> = match paths {
        None => {
            if kind == "skill" {
                remote_skills(download)?
            } else {
                let mut found = remote_subagents(download)?;
                let discovered: BTreeSet<String> =
                    found.iter().map(|(p, _)| normalized(p)).collect();
                for (entry_key, a) in &existing {
                    if !discovered.contains(entry_key) {
                        let up_path = &a.upstream.as_ref().unwrap().path;
                        let target = download.join(up_path);
                        if payload_exists(&target, kind) {
                            found.push((up_path.clone(), target));
                        }
                    }
                }
                found.sort_by(|a, b| a.0.cmp(&b.0));
                found
            }
        }
        Some(req_paths) => req_paths
            .iter()
            .filter_map(|p| {
                let target = if p.is_empty() {
                    download.to_path_buf()
                } else {
                    download.join(p)
                };
                if payload_exists(&target, kind) {
                    Some((p.clone(), target))
                } else {
                    None
                }
            })
            .collect(),
    };
    let _ = &mut candidates;

    let mut visited: BTreeSet<String> = BTreeSet::new();
    let mut results: Vec<EvaluatedEntry> = Vec::new();
    let mut planned: Vec<Vec<String>> = Vec::new();

    for (path, remote_dir) in candidates {
        let entry_key = normalized(&path);
        if !visited.insert(entry_key.clone()) {
            return Err("上游含有大小写重复的资源路径".into());
        }
        let prior = existing.get(&entry_key).copied();
        let mut asset_id = prior.map(|p| p.id.clone()).unwrap_or_default();
        let mut name = if let Some(p) = prior {
            p.name.clone()
        } else if !path.is_empty() {
            remote_dir
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default()
        } else {
            group
                .repo
                .rsplit('/')
                .next()
                .unwrap_or(&group.repo)
                .to_string()
        };

        let mut source = UpstreamMeta {
            provider: group.provider.clone(),
            repo: group.repo.clone(),
            channel: group.channel.clone(),
            path: prior
                .map(|p| p.upstream.as_ref().unwrap().path.clone())
                .unwrap_or_else(|| path.clone()),
            revision: revision.into(),
            git_ref: group.git_ref.clone(),
            digest: String::new(),
            modified: false,
        };

        let mut before = BTreeMap::new();
        let mut after = BTreeMap::new();
        let mut metadata_hash = String::new();
        let mut sync_metadata = false;
        let mut restore_alias = false;

        let step = (|| -> Result<(String, String), String> {
            catalog::assert_real_path(&remote_dir, false)?;
            let remote_entry = if kind == "skill" {
                remote_dir.join("SKILL.md")
            } else {
                remote_dir.clone()
            };
            require_file(&remote_entry)?;
            let text = String::from_utf8(fs::read(&remote_entry).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
            let (parsed_name, _) = parse_content(kind, &text)?;
            name = parsed_name.clone();
            after = file_map(&remote_dir)?;
            source.digest = digest_map(&after);

            let dest_path = if let Some(p) = prior {
                metadata_hash = file_hash(&meta_path(root, &p.id)?)?;
                let dest = root.join(&p.source);
                before = file_map(&dest)?;
                let payload_name = p.payload_name.as_deref().unwrap_or(&p.name);
                let path_basename = Path::new(&path)
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                restore_alias = kind == "skill"
                    && p.upstream.as_ref().unwrap().modified
                    && p.payload_name.is_none()
                    && parsed_name == path_basename
                    && payload_name.ends_with(&format!("-{parsed_name}"));
                if parsed_name != payload_name && !restore_alias {
                    return Err(format!(
                        "上游资源名称由 {payload_name} 变为 {parsed_name}，更新可能破坏原有分发配置"
                    ));
                }
                name = p.name.clone();
                dest
            } else {
                if let Some(owner) = reserved_names.get(&normalized(&parsed_name)) {
                    return Err(format!("已存在同名资源 {owner}，请使用已登记的资源"));
                }
                if let Some(owner) = tracked_paths.get(&(
                    group.provider.clone(),
                    normalized(&group.repo),
                    normalized(&path),
                )) {
                    return Err(format!("上游路径已由 {owner} 跟踪，请使用已登记的资源"));
                }
                asset_id = unique_id(&parsed_name, &path, &group, &mut reserved, kind)?;
                let dest = upstream_path(root, &source, kind)?;
                if dest.exists() {
                    return Err("目标目录已有未注册内容，请先检查对应文件".into());
                }
                let dest_id = path_identity(&dest);
                if registered_dirs
                    .iter()
                    .any(|target| paths_overlap(&dest_id, target))
                {
                    return Err("目标目录与已注册资源重叠".into());
                }
                dest
            };

            let dest_id = path_identity(&dest_path);
            if planned.iter().any(|target| paths_overlap(&dest_id, target)) {
                return Err("目标目录与其他候选资源重叠".into());
            }
            planned.push(dest_id);

            if let Some(p) = prior {
                if before == after {
                    let u = p.upstream.as_ref().unwrap();
                    sync_metadata = u.revision != source.revision
                        || u.digest != source.digest
                        || u.modified != source.modified;
                    let reason = if sync_metadata {
                        "文件内容一致，可同步上游版本记录"
                    } else {
                        "文件内容与上游一致"
                    };
                    Ok(("same".into(), reason.into()))
                } else {
                    let reason = if restore_alias {
                        format!("恢复上游原文，保留安装名 {name}")
                    } else {
                        "文件内容不同，可拉取上游版本覆盖".into()
                    };
                    Ok(("update".into(), reason))
                }
            } else {
                reserved_names.insert(normalized(&name), asset_id.clone());
                Ok(("new".into(), "可导入此资源".into()))
            }
        })();

        let (status, reason) = match step {
            Ok(pair) => pair,
            Err(err) => ("conflict".into(), err),
        };
        let row = make_preview_item(
            &path,
            &name,
            &asset_id,
            &status,
            &reason,
            &before,
            &after,
            sync_metadata,
        );
        results.push(EvaluatedEntry {
            row,
            source,
            local_digest: if prior.is_some() && !before.is_empty() {
                digest_map(&before)
            } else {
                String::new()
            },
            remote_digest: if !after.is_empty() {
                digest_map(&after)
            } else {
                String::new()
            },
            meta_digest: metadata_hash,
            restore_alias,
            updated_at: prior.map(|p| p.updated_at.clone()).unwrap_or_default(),
        });
    }

    for (entry_key, prior) in existing {
        if visited.contains(&entry_key) {
            continue;
        }
        let source = prior.upstream.as_ref().unwrap().clone();
        let before = file_map(&root.join(&prior.source))?;
        let row = make_preview_item(
            &source.path,
            &prior.name,
            &prior.id,
            "missing",
            "上游已找不到对应目录，保留本地资源",
            &before,
            &BTreeMap::new(),
            false,
        );
        results.push(EvaluatedEntry {
            row,
            source,
            local_digest: digest_map(&before),
            remote_digest: String::new(),
            meta_digest: file_hash(&meta_path(root, &prior.id)?)?,
            restore_alias: false,
            updated_at: prior.updated_at.clone(),
        });
    }

    results.sort_by(|a, b| {
        a.row
            .path
            .cmp(&b.row.path)
            .then_with(|| a.row.asset_id.cmp(&b.row.asset_id))
    });
    Ok(results)
}

fn cache_dir(root: &Path, token: &str) -> Result<PathBuf, String> {
    if !TOKEN_RE.is_match(token) {
        return Err("无效的上游预览标识".into());
    }
    repo_path(root, &[".local", PREVIEWS_DIR, token])
}

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn record_preview(
    root: &Path,
    cache: &Path,
    group: &GroupSpec,
    revision: &str,
    paths: Option<Vec<String>>,
    assets: Option<&[Asset]>,
    download_override: Option<&Path>,
) -> Result<serde_json::Value, String> {
    if revision.trim().is_empty() {
        return Err("上游未返回有效版本".into());
    }
    let dl = download_override
        .map(Path::to_path_buf)
        .unwrap_or_else(|| cache.join("download"));
    let state = evaluate(root, &dl, group, revision, paths.as_deref(), assets)?;
    let token = cache
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let items: Vec<PreviewRow> = state.iter().map(|e| e.row.clone()).collect();
    let record = PreviewRecord {
        version: 1,
        token: token.clone(),
        created: now_secs(),
        group: group.clone(),
        revision: revision.to_string(),
        paths,
        state,
    };
    let json_text = serde_json::to_string(&record).map_err(|e| e.to_string())?;
    fs::write(cache.join("preview.json"), json_text).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "token": token,
        "provider": group.provider,
        "repo": group.repo,
        "channel": group.channel,
        "ref": group.git_ref,
        "revision": revision,
        "kind": group.kind,
        "items": items,
    }))
}

#[allow(clippy::too_many_arguments)]
pub fn preview(
    root: &Path,
    provider: &str,
    repo: &str,
    channel: &str,
    git_ref: &str,
    kind: &str,
    registered_only: bool,
    workspace_lock: Option<&WorkspaceLock>,
) -> Result<serde_json::Value, String> {
    let root = check_root(root)?;
    let token = Uuid::new_v4().simple().to_string();
    let (group, paths) = {
        let _guard = match workspace_lock {
            Some(l) => Some(l.acquire()?),
            None => None,
        };
        let mut group = group_info(&root, provider, repo, channel, git_ref, kind)?;
        let assets = checked_inventory(&root)?;
        let matching = matching_assets(&assets, &group);
        if !matching.is_empty() {
            let tracked = matching[0].upstream.as_ref().unwrap();
            group.repo = tracked.repo.clone();
            group.channel = tracked.channel.clone();
            if matching
                .iter()
                .any(|a| a.upstream.as_ref().unwrap().git_ref != tracked.git_ref)
            {
                return Err("同组资源记录了多个跟踪分支，请先统一来源记录".into());
            }
            if !git_ref.is_empty() && git_ref != tracked.git_ref {
                return Err("该组已有跟踪分支或版本，请使用其他组别跟踪不同版本".into());
            }
            group.git_ref = tracked.git_ref.clone();
        } else if registered_only {
            return Err("该来源组尚未登记资源，请先探索上游资源".into());
        }
        let paths = if registered_only {
            let mut set: BTreeSet<String> = matching
                .iter()
                .map(|a| a.upstream.as_ref().unwrap().path.clone())
                .collect();
            let list: Vec<String> = std::mem::take(&mut set).into_iter().collect();
            Some(list)
        } else {
            None
        };
        (group, paths)
    };

    let cache = cache_dir(&root, &token)?;
    let download = cache.join("download");
    fs::create_dir_all(&download).map_err(|e| e.to_string())?;
    let fetch_res = upstream_fetch::fetch(
        provider,
        &group.repo,
        &group.git_ref,
        &download,
        paths.as_deref(),
    );
    let revision = match fetch_res {
        Ok(rev) => rev,
        Err(e) => {
            let _ = fs::remove_dir_all(&cache);
            return Err(e);
        }
    };

    let _guard = match workspace_lock {
        Some(l) => Some(l.acquire()?),
        None => None,
    };
    match record_preview(&root, &cache, &group, &revision, paths, None, None) {
        Ok(val) => Ok(val),
        Err(e) => {
            let _ = fs::remove_dir_all(&cache);
            Err(e)
        }
    }
}

fn copy_payload(source: &Path, destination: &Path) -> Result<(), String> {
    catalog::assert_real_path(source, false)?;
    if source.is_file() {
        require_file(source)?;
        fs::copy(source, destination).map_err(|e| e.to_string())?;
        if let Ok(m) = fs::metadata(source) {
            let _ = fs::set_permissions(destination, m.permissions());
        }
        return Ok(());
    }
    let (files, directories) = walk_payload(source)?;
    fs::create_dir(destination).map_err(|e| e.to_string())?;
    for directory in directories {
        if let Ok(rel) = directory.strip_prefix(source) {
            fs::create_dir_all(destination.join(rel)).map_err(|e| e.to_string())?;
        }
    }
    for file in files {
        catalog::assert_real_path(&file, false)?;
        let rel = file.strip_prefix(source).map_err(|e| e.to_string())?;
        let target = destination.join(rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::copy(&file, &target).map_err(|e| e.to_string())?;
        if let Ok(m) = fs::metadata(&file) {
            let _ = fs::set_permissions(&target, m.permissions());
        }
    }
    Ok(())
}

struct Transfer {
    destination: PathBuf,
    meta: PathBuf,
    stage: PathBuf,
    backup: PathBuf,
    existing: bool,
    local_digest: String,
    meta_digest: String,
    metadata_only: bool,
    created: Vec<PathBuf>,
    moved_payload: bool,
    moved_meta: bool,
    installed_payload: bool,
    installed_meta: bool,
}

impl Transfer {
    fn mkdirs(&mut self, path: &Path) -> Result<(), String> {
        catalog::assert_real_path(path, true)?;
        let mut missing = Vec::new();
        let mut cur = path;
        while !cur.exists() {
            missing.push(cur.to_path_buf());
            let Some(p) = cur.parent() else { break };
            cur = p;
        }
        for dir in missing.into_iter().rev() {
            fs::create_dir(&dir).map_err(|e| e.to_string())?;
            self.created.push(dir);
        }
        Ok(())
    }

    fn validate_local(&self) -> Result<(), String> {
        catalog::assert_real_path(&self.destination, true)?;
        catalog::assert_real_path(&self.meta, true)?;
        if self.existing {
            if digest(&self.destination)? != self.local_digest
                || file_hash(&self.meta)? != self.meta_digest
            {
                return Err("本地文件或元数据已变更，请重新检查上游".into());
            }
        } else if self.destination.exists()
            || self.meta.parent().is_some_and(Path::exists)
        {
            return Err("预览后又创建了同名资源或来源目录，请重新检查上游".into());
        }
        Ok(())
    }

    fn install(&mut self) -> Result<(), String> {
        self.validate_local()?;
        if !self.metadata_only {
            if let Some(p) = self.destination.parent().map(Path::to_path_buf) {
                self.mkdirs(&p)?;
            }
        }
        if let Some(p) = self.meta.parent().map(Path::to_path_buf) {
            self.mkdirs(&p)?;
        }
        fs::create_dir_all(&self.backup).map_err(|e| e.to_string())?;
        if self.existing {
            if !self.metadata_only {
                fs::rename(&self.destination, self.backup.join("payload"))
                    .map_err(|e| e.to_string())?;
                self.moved_payload = true;
            }
            fs::rename(&self.meta, self.backup.join("meta.toml")).map_err(|e| e.to_string())?;
            self.moved_meta = true;
        }
        if !self.metadata_only {
            fs::rename(self.stage.join("payload"), &self.destination)
                .map_err(|e| e.to_string())?;
            self.installed_payload = true;
        }
        fs::rename(self.stage.join("meta.toml"), &self.meta).map_err(|e| e.to_string())?;
        self.installed_meta = true;
        Ok(())
    }

    fn rollback(&mut self) -> Result<(), String> {
        if self.installed_meta {
            fs::rename(&self.meta, self.stage.join("meta.toml")).map_err(|e| e.to_string())?;
        }
        if self.installed_payload {
            fs::rename(&self.destination, self.stage.join("payload"))
                .map_err(|e| e.to_string())?;
        }
        if self.moved_meta {
            fs::rename(self.backup.join("meta.toml"), &self.meta).map_err(|e| e.to_string())?;
        }
        if self.moved_payload {
            fs::rename(self.backup.join("payload"), &self.destination)
                .map_err(|e| e.to_string())?;
        }
        for dir in self.created.iter().rev() {
            let _ = fs::remove_dir(dir);
        }
        Ok(())
    }
}

fn prepare_transfers(
    root: &Path,
    cache: &Path,
    backup: &Path,
    download: &Path,
    entries: &[&EvaluatedEntry],
) -> Result<Vec<Transfer>, String> {
    let stage_root = cache.join("stage");
    let mut transfers = Vec::with_capacity(entries.len());
    for entry in entries {
        let (kind, slug) = parse_asset_key(&entry.row.asset_id)?;
        let meta = meta_path(root, &entry.row.asset_id)?;
        let existing = entry.row.status != "new";
        let metadata_only = entry.row.sync_metadata;
        let (destination, mut metadata) = if existing {
            require_file(&meta)?;
            let raw_text = fs::read_to_string(&meta).map_err(|e| e.to_string())?;
            let val: toml::Value = toml::from_str(&raw_text).map_err(|e| e.to_string())?;
            let tbl = val
                .as_table()
                .ok_or_else(|| "meta.toml 格式无效".to_string())?;
            let parsed = parse_asset_metadata(tbl, kind)?;
            let physical = parsed
                .stored_source()
                .ok_or_else(|| "本地资源位置已变化，请重新检查上游".to_string())?;
            let dest = upstream_path(root, physical, kind)?;
            (dest, canonicalize_meta_table(tbl, kind)?)
        } else {
            let dest = upstream_path(root, &entry.source, kind)?;
            let mut tbl = toml::map::Map::new();
            tbl.insert("category".into(), toml::Value::String("未分类".into()));
            tbl.insert("tags".into(), toml::Value::Array(Vec::new()));
            tbl.insert("imported_scope".into(), toml::Value::String(String::new()));
            (dest, tbl)
        };
        if entry.restore_alias {
            metadata.insert(
                "install_name".into(),
                toml::Value::String(entry.row.name.clone()),
            );
        }
        metadata.insert("upstream".into(), upstream_to_toml(&entry.source));

        let staged = stage_root.join(&slug);
        fs::create_dir(&staged).map_err(|e| e.to_string())?;
        let remote = if entry.row.path.is_empty() {
            download.to_path_buf()
        } else {
            download.join(&entry.row.path)
        };
        let fingerprint_dir = if !metadata_only {
            let staged_payload = staged.join("payload");
            copy_payload(&remote, &staged_payload)?;
            staged_payload
        } else {
            remote
        };
        if digest(&fingerprint_dir)? != entry.remote_digest {
            return Err("预览文件内容已变化，请重新检查上游".into());
        }
        let meta_str = toml::to_string(&toml::Value::Table(metadata)).map_err(|e| e.to_string())?;
        let newer = if entry.updated_at.is_empty() {
            None
        } else {
            Some(entry.updated_at.as_str())
        };
        atomic_write(&staged.join("meta.toml"), meta_str.as_bytes(), newer)?;

        let transfer = Transfer {
            destination,
            meta,
            stage: staged,
            backup: backup.join(&slug),
            existing,
            local_digest: entry.local_digest.clone(),
            meta_digest: entry.meta_digest.clone(),
            metadata_only,
            created: Vec::new(),
            moved_payload: false,
            moved_meta: false,
            installed_payload: false,
            installed_meta: false,
        };
        transfer.validate_local()?;
        transfers.push(transfer);
    }
    Ok(transfers)
}

fn read_preview_record(cache: &Path) -> Result<PreviewRecord, String> {
    let manifest = cache.join("preview.json");
    if !manifest.is_file() {
        return Err("上游预览已失效，请重新检查上游".into());
    }
    require_file(&manifest)?;
    let raw = fs::read_to_string(&manifest).map_err(|_| "无法读取上游预览记录，请重新检查上游".to_string())?;
    let record: PreviewRecord = serde_json::from_str(&raw)
        .map_err(|_| "无法读取上游预览记录，请重新检查上游".to_string())?;
    let cache_name = cache
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    if record.version != 1
        || record.token != cache_name
        || !matches!(record.group.kind.as_str(), "skill" | "subagent")
    {
        return Err("上游预览记录已失效，请重新检查上游".into());
    }
    Ok(record)
}

pub fn discard(root: &Path, token: &str) -> Result<serde_json::Value, String> {
    let root = check_root(root)?;
    let cache = cache_dir(&root, token)?;
    if !cache.exists() {
        return Ok(serde_json::json!({ "discarded": false }));
    }
    read_preview_record(&cache)?;
    if cache.join("stage").exists() {
        return Err("该预览含有未完成的应用记录，请先检查本地备份".into());
    }
    fs::remove_dir_all(&cache).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "discarded": true }))
}

pub fn apply(
    root: &Path,
    token: &str,
    keys: &[String],
    download_override: Option<&Path>,
) -> Result<serde_json::Value, String> {
    let root = check_root(root)?;
    let cache = cache_dir(&root, token)?;
    let record = read_preview_record(&cache)?;
    if now_secs() - record.created > PREVIEW_TTL {
        return Err("上游预览已过期，请重新检查上游".into());
    }
    group_info(
        &root,
        &record.group.provider,
        &record.group.repo,
        &record.group.channel,
        &record.group.git_ref,
        &record.group.kind,
    )?;
    if keys.is_empty() {
        return Err("请先选择需要导入或更新的资源".into());
    }
    let unique_keys: BTreeSet<&String> = keys.iter().collect();
    if unique_keys.len() != keys.len() {
        return Err("所选资源重复，请重新选择".into());
    }
    let dl = download_override
        .map(Path::to_path_buf)
        .unwrap_or_else(|| cache.join("download"));
    let state = evaluate(
        &root,
        &dl,
        &record.group,
        &record.revision,
        record.paths.as_deref(),
        None,
    )?;
    if state != record.state {
        return Err("本地资源或预览文件已发生变化，请重新检查上游".into());
    }
    let by_key: HashMap<&str, &EvaluatedEntry> =
        state.iter().map(|e| (e.row.key.as_str(), e)).collect();
    let mut selected = Vec::with_capacity(keys.len());
    for k in keys {
        let Some(&entry) = by_key.get(k.as_str()) else {
            return Err("所选资源存在不可应用的操作，请重新选择".into());
        };
        if !is_writable(&entry.row) {
            return Err("所选资源存在不可应用的操作，请重新选择".into());
        }
        selected.push(entry);
    }

    let backup = repo_path(&root, &[".local", BACKUPS_DIR, token])?;
    let stage = cache.join("stage");
    if backup.exists() || stage.exists() {
        return Err("该预览已使用，请重新检查上游".into());
    }
    fs::create_dir(&stage).map_err(|_| "该预览已在应用中，请重新检查上游".to_string())?;

    let mut started: Vec<Transfer> = Vec::new();
    let mut backup_created = false;

    let install_res = (|| -> Result<usize, String> {
        let transfers = prepare_transfers(&root, &cache, &backup, &dl, &selected)?;
        fs::create_dir_all(&backup).map_err(|e| e.to_string())?;
        backup_created = true;
        let mut backup_json = serde_json::to_value(&record).map_err(|e| e.to_string())?;
        backup_json["applied_keys"] = serde_json::json!(keys);
        fs::write(
            backup.join("preview.json"),
            serde_json::to_string(&backup_json).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;

        let mut synced = 0usize;
        for mut transfer in transfers {
            let meta_only = transfer.metadata_only;
            let res = transfer.install();
            started.push(transfer);
            res?;
            if meta_only {
                synced += 1;
            }
        }
        let (refreshed_assets, issues) = inventory(&root)?;
        if !issues.is_empty() {
            let first3: Vec<&str> = issues.iter().take(3).map(String::as_str).collect();
            return Err(format!("更新后资源库校验失败：{}", first3.join("；")));
        }
        for asset in &refreshed_assets {
            if asset.kind == "subagent" {
                let src = root.join(&asset.source);
                if src.is_file() {
                    catalog::refresh_materialized_subagent(&root, &asset.slug, &asset.name, &src);
                }
            }
        }
        Ok(synced)
    })();

    match install_res {
        Ok(synced) => {
            let total = started.len();
            let _ = fs::remove_dir_all(&cache);
            let rel_backup = to_posix_rel(backup.strip_prefix(&root).unwrap_or(&backup));
            Ok(serde_json::json!({
                "applied": total - synced,
                "synced": synced,
                "backup": rel_backup,
            }))
        }
        Err(err) => {
            let mut failures = Vec::new();
            for transfer in started.iter_mut().rev() {
                if let Err(re) = transfer.rollback() {
                    failures.push(re);
                }
            }
            if !failures.is_empty() {
                let rel = to_posix_rel(backup.strip_prefix(&root).unwrap_or(&backup));
                return Err(format!(
                    "恢复资源时发生错误，保留备份 {rel}：{}",
                    failures.join("；")
                ));
            }
            let _ = fs::remove_dir_all(&stage);
            if backup_created {
                let _ = fs::remove_dir_all(&backup);
            }
            Err(err)
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn attach(
    hub: &Hub,
    asset_id: &str,
    provider: &str,
    kind: &str,
    repo: &str,
    git_ref: &str,
    channel: &str,
    path: &str,
    updated_at: &str,
) -> Result<catalog::AssetDetail, String> {
    let root = &hub.root;
    let asset_detail = detail(root, asset_id)?;
    let asset = &asset_detail.asset;
    if kind != asset.kind || asset.upstream.is_some() || asset.updated_at != updated_at {
        return Err("只能关联类型一致、尚未记录上游且未发生变更的本地资源".into());
    }
    if asset.kind == "subagent" && provider != "github" {
        return Err("Subagent 上游仅支持 GitHub".into());
    }
    let src = root.join(&asset.source);
    let meta_file = meta_path(root, &asset.id)?;
    let original = fs::read(&meta_file).map_err(|e| e.to_string())?;
    let raw_str = String::from_utf8(original.clone()).map_err(|e| e.to_string())?;
    let raw_val: toml::Value = toml::from_str(&raw_str).map_err(|e| e.to_string())?;
    let raw_tbl = raw_val
        .as_table()
        .ok_or_else(|| "meta.toml 格式无效".to_string())?;
    let parsed_raw = parse_asset_metadata(raw_tbl, &asset.kind)?;
    let already_managed = parsed_raw.stored_source().is_some();
    if !already_managed {
        let db = hub.open_database()?;
        if links::is_linked(&db, &asset.id)? {
            return Err("请先移除这项资源的受管链接，避免移动源文件导致断链".into());
        }
    }

    let coord = UpstreamMeta {
        provider: provider.into(),
        repo: repo.into(),
        channel: if channel.is_empty() {
            "default".into()
        } else {
            channel.into()
        },
        path: path.into(),
        revision: String::new(),
        git_ref: git_ref.into(),
        digest: String::new(),
        modified: false,
    };
    upstream_parts(&coord)?;
    check_upstream_kind(&asset.kind, &coord)?;
    let dest = if already_managed {
        src.clone()
    } else {
        upstream_path(root, &coord, &asset.kind)?
    };

    let (assets, issues) = inventory(root)?;
    if !issues.is_empty() {
        return Err("请先处理资源清单中的错误".into());
    }
    let dest_id = path_identity(&dest);
    let coord_gk = group_tuple(&coord.provider, &coord.repo, &coord.channel);
    let coord_path_id = path_identity(Path::new(&coord.path));

    for other in &assets {
        if other.id == asset.id {
            continue;
        }
        if other.kind == asset.kind && other.name.eq_ignore_ascii_case(&asset.name) {
            return Err(format!("已存在同名资源 {}，请使用已登记的资源", other.id));
        }
        if !already_managed {
            let other_id = path_identity(&root.join(&other.source));
            if paths_overlap(&dest_id, &other_id) {
                return Err("该上游路径与已登记的资源重叠，请使用其他组别".into());
            }
        }
        if let Some(ref oc) = other.upstream {
            if other.kind == asset.kind {
                if group_tuple(&oc.provider, &oc.repo, &oc.channel) == coord_gk
                    && (oc.git_ref != coord.git_ref
                        || oc.repo != coord.repo
                        || oc.channel != coord.channel)
                {
                    return Err("同一组别的来源名称、大小写与跟踪分支必须一致".into());
                }
                if oc.provider == coord.provider
                    && oc.repo.eq_ignore_ascii_case(&coord.repo)
                    && path_identity(Path::new(&oc.path)) == coord_path_id
                {
                    return Err("该上游路径已经登记，请使用已有资源".into());
                }
            }
        }
    }

    let mut data = canonicalize_meta_table(raw_tbl, &asset.kind)?;
    data.remove("group");
    data.insert("upstream".into(), upstream_to_toml(&coord));
    let new_meta_bytes = toml::to_string(&toml::Value::Table(data))
        .map_err(|e| e.to_string())?
        .into_bytes();

    if !already_managed {
        if dest.exists() {
            return Err("该位置已有文件，无法关联".into());
        }
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        upstream_path(root, &coord, &asset.kind)?;
        fs::rename(&src, &dest).map_err(|e| e.to_string())?;
    }

    if let Err(e) = atomic_write(&meta_file, &new_meta_bytes, Some(&asset.updated_at)) {
        if !already_managed {
            let _ = fs::rename(&dest, &src);
        }
        let _ = atomic_write(&meta_file, &original, None);
        return Err(e);
    }
    detail(root, &asset.id)
}

#[allow(clippy::too_many_arguments)]
pub fn run_batch(
    root: &Path,
    provider: &str,
    repo: &str,
    git_ref: &str,
    channels: &[String],
    apply_changes: bool,
    kind: &str,
    asset_ids: Option<&[String]>,
    workspace_lock: Option<&WorkspaceLock>,
) -> Result<serde_json::Value, String> {
    let root = check_root(root)?;
    let norm_channels: BTreeSet<String> = channels.iter().map(|c| normalized(c)).collect();
    if channels.is_empty() || norm_channels.len() != channels.len() {
        return Err("请选择互不重复的来源分组".into());
    }

    let mut results: Vec<serde_json::Value> = channels
        .iter()
        .map(|ch| {
            serde_json::json!({
                "channel": ch,
                "items": [],
                "applied": 0,
                "synced": 0,
            })
        })
        .collect();
    let idx_by_channel: HashMap<String, usize> = channels
        .iter()
        .enumerate()
        .map(|(i, c)| (c.clone(), i))
        .collect();

    let mut groups: Vec<(String, GroupSpec, Vec<String>, Vec<Asset>)> = Vec::new();
    {
        let _guard = match workspace_lock {
            Some(l) => Some(l.acquire()?),
            None => None,
        };
        let assets = checked_inventory(&root)?;
        for ch in channels {
            let step = (|| -> Result<(GroupSpec, Vec<String>, Vec<Asset>), String> {
                let mut g = group_info(&root, provider, repo, ch, git_ref, kind)?;
                let matching: Vec<Asset> =
                    matching_assets(&assets, &g).into_iter().cloned().collect();
                if matching.is_empty() {
                    return Err("该来源组尚未登记资源".into());
                }
                let recorded = matching[0].upstream.as_ref().unwrap();
                if matching
                    .iter()
                    .any(|a| a.upstream.as_ref().unwrap().git_ref != git_ref)
                {
                    return Err("来源组的跟踪分支或版本已变更，请重新检查上游".into());
                }
                g.repo = recorded.repo.clone();
                g.channel = recorded.channel.clone();
                let paths: BTreeSet<String> = matching
                    .iter()
                    .map(|a| a.upstream.as_ref().unwrap().path.clone())
                    .collect();
                Ok((g, paths.into_iter().collect(), matching))
            })();
            match step {
                Ok((g, p, m)) => groups.push((ch.clone(), g, p, m)),
                Err(e) => {
                    let i = idx_by_channel[ch];
                    results[i]["error"] = serde_json::Value::String(e);
                }
            }
        }
    }

    let selected: Option<BTreeSet<String>> =
        asset_ids.map(|ids| ids.iter().cloned().collect());
    if let Some(ref sel) = selected {
        let registered: BTreeSet<String> = groups
            .iter()
            .flat_map(|(_, _, _, m)| m.iter().map(|a| a.id.clone()))
            .collect();
        if sel.is_empty() || !sel.is_subset(&registered) {
            return Err("所选资源的上游分组已变更，请重新检查".into());
        }
    }

    if groups.is_empty() {
        return Ok(serde_json::json!({
            "revision": "",
            "groups": results,
        }));
    }

    let all_paths: Vec<String> = groups
        .iter()
        .flat_map(|(_, _, gp, _)| gp.iter().cloned())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let canonical_repo = groups[0].1.repo.clone();
    let previews_root = repo_path(&root, &[".local", PREVIEWS_DIR])?;
    fs::create_dir_all(&previews_root).map_err(|e| e.to_string())?;
    let scratch = tempfile::Builder::new()
        .prefix(".batch-")
        .tempdir_in(&previews_root)
        .map_err(|e| e.to_string())?;
    let download = scratch.path().join("download");
    fs::create_dir(&download).map_err(|e| e.to_string())?;
    let revision =
        upstream_fetch::fetch(provider, &canonical_repo, git_ref, &download, Some(&all_paths))?;
    if revision.trim().is_empty() {
        return Err("上游未返回有效版本".into());
    }

    {
        let _guard = match workspace_lock {
            Some(l) => Some(l.acquire()?),
            None => None,
        };
        let current = checked_inventory(&root)?;
        for (ch, group, group_paths, original) in groups {
            let i = idx_by_channel[&ch];
            let mut cache: Option<PathBuf> = None;
            let step = (|| -> Result<(), String> {
                let now_matching: Vec<Asset> =
                    matching_assets(&current, &group).into_iter().cloned().collect();
                if now_matching != original {
                    return Err("本地资源已发生变化，请重新检查上游".into());
                }
                if !apply_changes {
                    let state = evaluate(
                        &root,
                        &download,
                        &group,
                        &revision,
                        Some(&group_paths),
                        Some(&current),
                    )?;
                    let items: Vec<PreviewRow> = state.into_iter().map(|e| e.row).collect();
                    results[i]["items"] =
                        serde_json::to_value(items).map_err(|e| e.to_string())?;
                    return Ok(());
                }

                let token = Uuid::new_v4().simple().to_string();
                let cdir = cache_dir(&root, &token)?;
                fs::create_dir(&cdir).map_err(|e| e.to_string())?;
                cache = Some(cdir.clone());
                let prev = record_preview(
                    &root,
                    &cdir,
                    &group,
                    &revision,
                    Some(group_paths),
                    Some(&current),
                    Some(&download),
                )?;
                let rows: Vec<PreviewRow> = serde_json::from_value(prev["items"].clone())
                    .map_err(|e| e.to_string())?;
                let keys: Vec<String> = rows
                    .iter()
                    .filter(|r| {
                        r.status != "new"
                            && is_writable(r)
                            && selected
                                .as_ref()
                                .map(|s| s.contains(&r.asset_id))
                                .unwrap_or(true)
                    })
                    .map(|r| r.key.clone())
                    .collect();
                results[i]["items"] = prev["items"].clone();
                if !keys.is_empty() {
                    let completed = apply(&root, &token, &keys, Some(&download))?;
                    results[i]["applied"] = completed["applied"].clone();
                    results[i]["synced"] = completed["synced"].clone();
                }
                Ok(())
            })();
            if let Err(e) = step {
                results[i]["error"] = serde_json::Value::String(e);
            }
            if let Some(cdir) = cache {
                if cdir.exists() && !cdir.join("stage").exists() {
                    let _ = fs::remove_dir_all(&cdir);
                }
            }
        }
    }

    Ok(serde_json::json!({
        "revision": revision,
        "groups": results,
    }))
}

pub fn change_resource_group(
    root: &Path,
    requested_assets: &[(String, String)],
    action: &str,
    group: &str,
    repo: Option<&str>,
    git_ref: Option<&str>,
) -> Result<serde_json::Value, String> {
    let root = check_root(root)?;
    let group = group.trim();
    if group.chars().count() > 64 || group.chars().any(|c| (c as u32) < 32) {
        return Err("资源分组最多 64 个字符且不能含有控制字符".into());
    }
    if !matches!(action, "local" | "fork") {
        return Err("不支持的资源分组操作".into());
    }
    let ids: Vec<&str> = requested_assets.iter().map(|(id, _)| id.as_str()).collect();
    let id_set: BTreeSet<&str> = ids.iter().copied().collect();
    if ids.is_empty() || id_set.len() != ids.len() {
        return Err("请选择互不重复的资源".into());
    }

    let current_list = checked_inventory(&root)?;
    let current: HashMap<&str, &Asset> = current_list.iter().map(|a| (a.id.as_str(), a)).collect();
    let mut selected: Vec<Asset> = Vec::with_capacity(requested_assets.len());
    for (id, ver) in requested_assets {
        let Some(&asset) = current.get(id.as_str()) else {
            return Err("资源已发生变化，请重新打开分组设置".into());
        };
        if asset.updated_at != *ver {
            return Err("资源已发生变化，请重新打开分组设置".into());
        }
        selected.push(asset.clone());
    }

    let mut others: Vec<(String, UpstreamMeta, String)> = current_list
        .iter()
        .filter(|a| !id_set.contains(a.id.as_str()) && a.upstream.is_some())
        .map(|a| (a.kind.clone(), a.upstream.clone().unwrap(), a.id.clone()))
        .collect();

    let fork_repo = repo.unwrap_or("").trim();
    let fork_ref = git_ref.unwrap_or("").trim();
    let fork_channel = if action == "fork" {
        upstream_fetch::check_github_repo(fork_repo)?;
        upstream_fetch::check_github_ref(fork_ref)?;
        let ch = check_slug(if group.is_empty() { "default" } else { group })?;
        let mut source_repos = BTreeSet::new();
        for a in &selected {
            let Some(orig) = a.upstream.as_ref().or(a.managed_source.as_ref()) else {
                return Err("请先将所选资源关联到同一个 GitHub 仓库".into());
            };
            if orig.provider != "github" {
                return Err("请先将所选资源关联到同一个 GitHub 仓库".into());
            }
            source_repos.insert(normalized(&orig.repo));
        }
        if source_repos.len() != 1 {
            return Err("切换 fork 时请选择来自同一个 GitHub 仓库的资源".into());
        }
        if source_repos.contains(&normalized(fork_repo)) {
            return Err("目标 fork 仓库必须与当前来源不同".into());
        }
        ch
    } else {
        String::new()
    };

    struct PendingMetaChange {
        asset: Asset,
        meta: PathBuf,
        original: Vec<u8>,
        replacement: Vec<u8>,
    }
    let mut changes: Vec<PendingMetaChange> = Vec::new();

    for asset in &selected {
        let meta = meta_path(&root, &asset.id)?;
        require_file(&meta)?;
        let original = fs::read(&meta).map_err(|e| e.to_string())?;
        let raw_str = String::from_utf8(original.clone()).map_err(|e| e.to_string())?;
        let raw_val: toml::Value = toml::from_str(&raw_str).map_err(|e| e.to_string())?;
        let raw_tbl = raw_val
            .as_table()
            .ok_or_else(|| "meta.toml 格式无效".to_string())?;
        let mut metadata = canonicalize_meta_table(raw_tbl, &asset.kind)?;
        if metadata.contains_key("upstream") && !metadata.contains_key("managed_source") {
            if let Some(u) = metadata.get("upstream").cloned() {
                metadata.insert("managed_source".into(), u);
            }
        }
        if action == "local" {
            metadata.remove("upstream");
            if !group.is_empty() {
                metadata.insert("group".into(), toml::Value::String(group.into()));
            } else {
                metadata.remove("group");
            }
        } else {
            let source = asset
                .upstream
                .as_ref()
                .or(asset.managed_source.as_ref())
                .unwrap();
            let target = UpstreamMeta {
                provider: "github".into(),
                repo: fork_repo.into(),
                channel: fork_channel.clone(),
                path: source.path.clone(),
                revision: String::new(),
                git_ref: fork_ref.into(),
                digest: String::new(),
                modified: false,
            };
            upstream_parts(&target)?;
            check_upstream_kind(&asset.kind, &target)?;
            for (okind, other, oid) in &others {
                if okind != &asset.kind
                    || other.provider != target.provider
                    || normalized(&other.repo) != normalized(&target.repo)
                {
                    continue;
                }
                if normalized(&other.path) == normalized(&target.path) {
                    return Err(format!("目标仓库已有对应资源 {oid}"));
                }
                if normalized(&other.channel) == normalized(&target.channel) {
                    if other.repo != target.repo
                        || other.channel != target.channel
                        || other.git_ref != target.git_ref
                    {
                        return Err("目标分组已使用其他跟踪分支或分组拼写".into());
                    }
                    if asset.kind == "skill"
                        && paths_overlap(
                            &path_identity(Path::new(&other.path)),
                            &path_identity(Path::new(&target.path)),
                        )
                    {
                        return Err(format!("目标分组的上游路径与 {oid} 重叠"));
                    }
                }
            }
            others.push((asset.kind.clone(), target.clone(), asset.id.clone()));
            metadata.insert("upstream".into(), upstream_to_toml(&target));
            metadata.remove("group");
        }
        if &metadata != raw_tbl {
            let replacement = toml::to_string(&toml::Value::Table(metadata))
                .map_err(|e| e.to_string())?
                .into_bytes();
            changes.push(PendingMetaChange {
                asset: asset.clone(),
                meta,
                original,
                replacement,
            });
        }
    }

    if changes.is_empty() {
        return Ok(serde_json::json!({
            "updated": 0,
            "backup": "",
            "assets": selected,
        }));
    }

    let backup_token = Uuid::new_v4().simple().to_string();
    let backup = repo_path(&root, &[".local", "resource-group-backups", &backup_token])?;
    fs::create_dir_all(&backup).map_err(|e| e.to_string())?;
    let mut started: Vec<&PendingMetaChange> = Vec::new();

    let apply_res = (|| -> Result<Vec<Asset>, String> {
        for ch in &changes {
            let saved = backup.join(&ch.asset.id).join("meta.toml");
            if let Some(p) = saved.parent() {
                fs::create_dir_all(p).map_err(|e| e.to_string())?;
            }
            fs::write(&saved, &ch.original).map_err(|e| e.to_string())?;
        }
        for ch in &changes {
            if detail(&root, &ch.asset.id)?.asset.updated_at != ch.asset.updated_at
                || fs::read(&ch.meta).map_err(|e| e.to_string())? != ch.original
            {
                return Err("资源已发生变化，请重新打开分组设置".into());
            }
            started.push(ch);
            atomic_write(&ch.meta, &ch.replacement, Some(&ch.asset.updated_at))?;
        }
        let latest_list = checked_inventory(&root)?;
        let latest: HashMap<&str, &Asset> =
            latest_list.iter().map(|a| (a.id.as_str(), a)).collect();
        let mut out = Vec::with_capacity(selected.len());
        for a in &selected {
            let now = latest
                .get(a.id.as_str())
                .ok_or_else(|| "资源分组更新后丢失".to_string())?;
            if now.source != a.source {
                return Err("资源分组切换意外改变了本地路径".into());
            }
            out.push((*now).clone());
        }
        Ok(out)
    })();

    match apply_res {
        Ok(out_assets) => {
            let rel_backup = to_posix_rel(backup.strip_prefix(&root).unwrap_or(&backup));
            Ok(serde_json::json!({
                "updated": changes.len(),
                "backup": rel_backup,
                "assets": out_assets,
            }))
        }
        Err(err) => {
            let mut failures = Vec::new();
            for ch in started.into_iter().rev() {
                if let Err(re) = atomic_write(&ch.meta, &ch.original, None) {
                    failures.push(re);
                }
            }
            if !failures.is_empty() {
                let rel = to_posix_rel(backup.strip_prefix(&root).unwrap_or(&backup));
                return Err(format!(
                    "恢复资源分组时发生错误，保留备份 {rel}：{}",
                    failures.join("；")
                ));
            }
            let _ = fs::remove_dir_all(&backup);
            Err(err)
        }
    }
}
