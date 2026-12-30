use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::catalog::{
    self, has_parent_dir_component, is_blocked_name, is_ignored_name, is_link, is_symlink_meta,
};
use crate::config::device_id::platform_name;
use crate::config::tool_profiles::user_home_dir;
use crate::config::write_toml_table;
use crate::mcp::{self, McpSecretsStore, MCP_SECRETS_FILE};
use crate::ops::Hub;
use crate::plugins;
use crate::prompts;
use crate::workspace;

const MAX_ARCHIVE_ENTRIES: usize = 20_000;
const MAX_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;
const BUNDLE_FORMAT: &str = "localskillhub-bundle";
const BUNDLE_VERSION: u32 = 1;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BundleCounts {
    pub skills: usize,
    pub subagents: usize,
    pub mcp_servers: usize,
    pub plugins: usize,
    pub prompts: usize,
    pub projects: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BundleManifest {
    pub format: String,
    pub version: u32,
    pub exported_at: String,
    pub platform: String,
    pub includes_secrets: bool,
    pub includes_devices: bool,
    pub counts: BundleCounts,
}

pub fn init_local_workspace(raw_path: &Path) -> Result<PathBuf, String> {
    let abs = catalog::absolute_path(raw_path);
    if !abs.is_absolute() || has_parent_dir_component(&abs) || abs.parent().is_none() {
        return Err("请选择有效的本地目录作为资源库根目录".into());
    }
    let home = dunce::canonicalize(user_home_dir()).unwrap_or_else(|_| user_home_dir());
    if abs == home {
        return Err("不能直接将系统用户主目录作为资源库根目录，请新建或选择独立子目录".into());
    }
    for anc in abs.ancestors() {
        if let Ok(meta) = fs::symlink_metadata(anc) {
            if is_symlink_meta(&meta) {
                return Err(format!("资源库路径不能包含符号链接：{}", anc.display()));
            }
        }
    }
    if abs.exists() && !abs.is_dir() {
        return Err("所选路径不是目录".into());
    }
    fs::create_dir_all(abs.join("library").join("skill")).map_err(|e| e.to_string())?;
    workspace::validate(&abs)
}

pub fn init_workspace_from_bundle(
    target_dir: &Path,
    zip_path: &Path,
    import_secrets: bool,
) -> Result<PathBuf, String> {
    let root = init_local_workspace(target_dir)?;
    let hub = Hub::new(&root, None);
    let _guard = hub.lock.acquire()?;
    import_bundle(&hub, zip_path, "replace", true, import_secrets)?;
    workspace::validate(&root)
}

fn collect_tree_files(base: &Path, rel_prefix: &str, out: &mut Vec<(String, PathBuf)>) -> Result<(), String> {
    if !base.exists() {
        return Ok(());
    }
    if is_link(base) || !base.is_dir() {
        return Err(format!("拒绝打包软链接或非目录路径：{}", base.display()));
    }
    let mut stack = vec![base.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let mut entries: Vec<PathBuf> = fs::read_dir(&cur)
            .map_err(|e| e.to_string())?
            .flatten()
            .map(|e| e.path())
            .collect();
        entries.sort();
        for p in entries {
            if is_ignored_name(&p) || is_blocked_name(&p) {
                continue;
            }
            let meta = fs::symlink_metadata(&p).map_err(|e| e.to_string())?;
            if is_symlink_meta(&meta) {
                return Err(format!("资源库包含非法软链接，请先清理：{}", p.display()));
            }
            if meta.is_dir() {
                stack.push(p);
            } else if meta.is_file() {
                let sub = p.strip_prefix(base).map_err(|e| e.to_string())?;
                let rel = format!("{rel_prefix}/{}", catalog::to_posix_rel(sub));
                out.push((rel, p));
            }
        }
    }
    Ok(())
}

fn compute_workspace_counts(hub: &Hub) -> Result<BundleCounts, String> {
    let (assets, _) = catalog::inventory(&hub.root)?;
    let skills = assets.iter().filter(|a| a.kind == "skill").count();
    let subagents = assets.iter().filter(|a| a.kind == "subagent").count();
    let mcp_servers = mcp::count_servers(&hub.root);
    let plugins_count = plugins::count_plugins(&hub.root);
    let prompts_count = prompts::count_managed_prompts(&hub.root);
    let projects = hub
        .config
        .targets(false, None)
        .map(|t| t.into_iter().filter(|x| x.id != "global").count())
        .unwrap_or(0);
    Ok(BundleCounts {
        skills,
        subagents,
        mcp_servers,
        plugins: plugins_count,
        prompts: prompts_count,
        projects,
    })
}

pub fn export_bundle(
    hub: &Hub,
    raw_output: &Path,
    include_secrets: bool,
    include_devices: bool,
) -> Result<Value, String> {
    let mut out_path = catalog::absolute_path(raw_output);
    if out_path.extension().and_then(|s| s.to_str()) != Some("zip") {
        out_path.set_extension("zip");
    }
    if !out_path.is_absolute() || has_parent_dir_component(&out_path) {
        return Err("导出文件路径无效".into());
    }
    for protected in ["library", "targets", ".git"] {
        if out_path.starts_with(hub.root.join(protected)) {
            return Err("请将迁移包导出到资源库管理目录之外的位置".into());
        }
    }
    let parent = out_path
        .parent()
        .ok_or_else(|| "导出文件缺少父目录".to_string())?;
    for anc in parent.ancestors() {
        if let Ok(meta) = fs::symlink_metadata(anc) {
            if is_symlink_meta(&meta) {
                return Err(format!("拒绝写入包含软链接的导出目录：{}", anc.display()));
            }
        }
    }
    if !parent.exists() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let mut files = Vec::new();
    collect_tree_files(&hub.root.join("library"), "library", &mut files)?;
    collect_tree_files(&hub.root.join("targets"), "targets", &mut files)?;
    if !include_devices {
        files.retain(|(rel, _)| rel != "targets/devices.toml");
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));

    let secrets_file = hub.config.local.join(MCP_SECRETS_FILE);
    let actual_secrets = include_secrets && secrets_file.is_file() && !is_link(&secrets_file);

    let counts = compute_workspace_counts(hub)?;
    let manifest = BundleManifest {
        format: BUNDLE_FORMAT.into(),
        version: BUNDLE_VERSION,
        exported_at: Utc::now().to_rfc3339(),
        platform: platform_name().to_string(),
        includes_secrets: actual_secrets,
        includes_devices: include_devices && files.iter().any(|(r, _)| r == "targets/devices.toml"),
        counts,
    };

    let tmp_zip = parent.join(format!(
        ".lsh-export-{}.zip.tmp",
        Uuid::new_v4().simple()
    ));
    let write_res = (|| -> Result<u64, String> {
        let f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_zip)
            .map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            if actual_secrets {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&tmp_zip, fs::Permissions::from_mode(0o600));
            }
        }
        let mut zw = ZipWriter::new(f);
        let opts = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .unix_permissions(0o644);

        let manifest_bytes =
            serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
        zw.start_file("manifest.json", opts)
            .map_err(|e| e.to_string())?;
        zw.write_all(&manifest_bytes).map_err(|e| e.to_string())?;

        for (rel, disk_path) in &files {
            let bytes = fs::read(disk_path).map_err(|e| e.to_string())?;
            zw.start_file(rel, opts).map_err(|e| e.to_string())?;
            zw.write_all(&bytes).map_err(|e| e.to_string())?;
        }

        if actual_secrets {
            let sec_opts = SimpleFileOptions::default()
                .compression_method(CompressionMethod::Deflated)
                .unix_permissions(0o600);
            let sec_bytes = fs::read(&secrets_file).map_err(|e| e.to_string())?;
            zw.start_file("secrets/mcp-secrets.toml", sec_opts)
                .map_err(|e| e.to_string())?;
            zw.write_all(&sec_bytes).map_err(|e| e.to_string())?;
        }

        let finished = zw.finish().map_err(|e| e.to_string())?;
        finished.sync_all().map_err(|e| e.to_string())?;
        let size = finished.metadata().map(|m| m.len()).unwrap_or(0);
        Ok(size)
    })();

    let bytes_written = match write_res {
        Ok(sz) => sz,
        Err(e) => {
            let _ = fs::remove_file(&tmp_zip);
            return Err(e);
        }
    };

    if is_link(&out_path) {
        let _ = fs::remove_file(&out_path);
        return Err("导出目标路径不能是符号链接".into());
    }
    if let Err(e) = fs::rename(&tmp_zip, &out_path) {
        let _ = fs::remove_file(&tmp_zip);
        return Err(e.to_string());
    }

    Ok(json!({
        "path": out_path.to_string_lossy(),
        "bytes": bytes_written,
        "files": files.len() + 1 + usize::from(actual_secrets),
        "manifest": manifest,
    }))
}

fn validate_archive_rel_path(raw: &str) -> Result<String, String> {
    let norm = raw.replace('\\', "/");
    let trimmed = norm.trim_matches('/');
    if trimmed.is_empty()
        || norm.starts_with('/')
        || norm.contains(':')
        || norm.contains('\0')
    {
        return Err(format!("迁移包包含非法路径：{raw}"));
    }
    for part in trimmed.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return Err(format!("迁移包包含越界路径：{raw}"));
        }
    }
    if trimmed != "manifest.json"
        && trimmed != "secrets/mcp-secrets.toml"
        && !trimmed.starts_with("library/")
        && !trimmed.starts_with("targets/")
    {
        return Err(format!("迁移包包含不受支持的文件路径：{trimmed}"));
    }
    let p = Path::new(trimmed);
    for comp in p.components() {
        if let Component::Normal(os) = comp {
            let seg = Path::new(os);
            if is_blocked_name(seg) {
                return Err(format!("迁移包包含受阻断的敏感文件：{trimmed}"));
            }
        }
    }
    Ok(trimmed.to_string())
}

struct ParsedArchiveSummary {
    manifest: BundleManifest,
    skills: BTreeSet<String>,
    subagents: BTreeSet<String>,
    mcp_servers: BTreeSet<String>,
    plugins: BTreeSet<String>,
    prompts: BTreeSet<String>,
    projects: BTreeSet<String>,
    has_secrets: bool,
    file_count: usize,
    total_bytes: u64,
}

fn inspect_zip(zip_path: &Path) -> Result<ParsedArchiveSummary, String> {
    let ext_zip = catalog::external_path(zip_path)?;
    catalog::require_file(&ext_zip)?;
    let file = File::open(&ext_zip).map_err(|e| format!("无法打开迁移包：{e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("ZIP 格式无效：{e}"))?;

    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err("迁移包文件数量超过安全上限".into());
    }

    let mut total_bytes = 0u64;
    let mut file_count = 0usize;
    let mut manifest_opt: Option<BundleManifest> = None;
    let mut skills = BTreeSet::new();
    let mut subagents = BTreeSet::new();
    let mut mcp_servers = BTreeSet::new();
    let mut plugins_set = BTreeSet::new();
    let mut prompts_set = BTreeSet::new();
    let mut projects = BTreeSet::new();
    let mut has_secrets = false;
    let mut has_devices = false;

    for idx in 0..archive.len() {
        let mut entry = archive.by_index(idx).map_err(|e| e.to_string())?;
        if let Some(mode) = entry.unix_mode() {
            if (mode & 0o170000) == 0o120000 {
                return Err(format!("迁移包不能包含符号链接条目：{}", entry.name()));
            }
        }
        if entry.is_dir() {
            continue;
        }
        let rel = validate_archive_rel_path(entry.name())?;
        if is_ignored_name(Path::new(&rel)) {
            continue;
        }
        total_bytes = total_bytes.saturating_add(entry.size());
        if total_bytes > MAX_ARCHIVE_BYTES {
            return Err("迁移包解压体积超过 256 MB 安全上限".into());
        }
        file_count += 1;

        if rel == "manifest.json" {
            let mut buf = Vec::new();
            entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
            let parsed: BundleManifest = serde_json::from_slice(&buf)
                .map_err(|e| format!("manifest.json 无效：{e}"))?;
            if parsed.format != BUNDLE_FORMAT {
                return Err("该压缩包不是有效的 LocalSkillHub 迁移包".into());
            }
            manifest_opt = Some(parsed);
            continue;
        }
        if rel == "secrets/mcp-secrets.toml" {
            has_secrets = true;
            continue;
        }
        if rel == "targets/devices.toml" {
            has_devices = true;
        }

        let parts: Vec<&str> = rel.split('/').collect();
        match parts.as_slice() {
            ["library", "skill", slug, "meta.toml"] => {
                skills.insert((*slug).to_string());
            }
            ["library", "subagent", slug, "meta.toml"] => {
                subagents.insert((*slug).to_string());
            }
            ["library", "mcp", slug, "mcp.toml"] => {
                mcp_servers.insert((*slug).to_string());
            }
            ["library", "plugin", slug, "meta.toml"] => {
                plugins_set.insert((*slug).to_string());
            }
            ["library", "prompts", "global", fname] if fname.ends_with(".md") => {
                prompts_set.insert(format!("global/{}", fname.trim_end_matches(".md")));
            }
            ["library", "prompts", "projects", pid, fname] if fname.ends_with(".md") => {
                prompts_set.insert(format!("{pid}/{}", fname.trim_end_matches(".md")));
            }
            ["targets", "projects", fname] if fname.ends_with(".toml") => {
                projects.insert(fname.trim_end_matches(".toml").to_string());
            }
            _ => {}
        }
    }

    let counts = BundleCounts {
        skills: skills.len(),
        subagents: subagents.len(),
        mcp_servers: mcp_servers.len(),
        plugins: plugins_set.len(),
        prompts: prompts_set.len(),
        projects: projects.len(),
    };

    if file_count == 0 {
        return Err("迁移包为空".into());
    }

    let manifest = match manifest_opt {
        Some(mut m) => {
            m.includes_secrets = has_secrets;
            m.includes_devices = has_devices;
            m.counts = counts;
            m
        }
        None => {
            // Also accept a manual zip containing library/ and/or targets/
            if skills.is_empty()
                && subagents.is_empty()
                && mcp_servers.is_empty()
                && plugins_set.is_empty()
                && prompts_set.is_empty()
            {
                return Err("压缩包中未识别到 LocalSkillHub 资源目录 (library/)".into());
            }
            BundleManifest {
                format: BUNDLE_FORMAT.into(),
                version: BUNDLE_VERSION,
                exported_at: String::new(),
                platform: "Unknown".into(),
                includes_secrets: has_secrets,
                includes_devices: has_devices,
                counts,
            }
        }
    };

    Ok(ParsedArchiveSummary {
        manifest,
        skills,
        subagents,
        mcp_servers,
        plugins: plugins_set,
        prompts: prompts_set,
        projects,
        has_secrets,
        file_count,
        total_bytes,
    })
}

pub fn preview_bundle(hub: Option<&Hub>, zip_path: &Path) -> Result<Value, String> {
    let summary = inspect_zip(zip_path)?;
    let mut conflicts = Vec::new();

    if let Some(h) = hub {
        let (assets, _) = catalog::inventory(&h.root)?;
        for a in assets {
            if a.kind == "skill" && summary.skills.contains(&a.slug) {
                conflicts.push(format!("skill/{}", a.slug));
            } else if a.kind == "subagent" && summary.subagents.contains(&a.slug) {
                conflicts.push(format!("subagent/{}", a.slug));
            }
        }
        for srv in mcp::list_servers(&h.root).unwrap_or_default() {
            if summary.mcp_servers.contains(&srv.slug) {
                conflicts.push(format!("mcp/{}", srv.slug));
            }
        }
        for plg in plugins::list_plugins(&h.root).unwrap_or_default() {
            if summary.plugins.contains(&plg.slug) {
                conflicts.push(format!("plugin/{}", plg.slug));
            }
        }
        for pr in &summary.prompts {
            let prompt_file = if let Some(tool) = pr.strip_prefix("global/") {
                h.root
                    .join("library/prompts/global")
                    .join(format!("{tool}.md"))
            } else if let Some((pid, tool)) = pr.split_once('/') {
                h.root
                    .join("library/prompts/projects")
                    .join(pid)
                    .join(format!("{tool}.md"))
            } else {
                continue;
            };
            if prompt_file.is_file() {
                conflicts.push(format!("prompt/{pr}"));
            }
        }
        if let Ok(targets) = h.config.targets(false, None) {
            for t in targets {
                if t.id != "global" && summary.projects.contains(&t.id) {
                    conflicts.push(format!("project/{}", t.id));
                }
            }
        }
    }
    conflicts.sort();

    Ok(json!({
        "path": zip_path.to_string_lossy(),
        "files": summary.file_count,
        "bytes": summary.total_bytes,
        "manifest": summary.manifest,
        "conflicts": conflicts,
    }))
}

fn extract_zip_to_staging(zip_path: &Path, staging: &Path) -> Result<(), String> {
    let ext_zip = catalog::external_path(zip_path)?;
    let file = File::open(&ext_zip).map_err(|e| e.to_string())?;
    let mut archive = ZipArchive::new(file).map_err(|e| e.to_string())?;
    let mut total = 0u64;

    for idx in 0..archive.len() {
        let mut entry = archive.by_index(idx).map_err(|e| e.to_string())?;
        if let Some(mode) = entry.unix_mode() {
            if (mode & 0o170000) == 0o120000 {
                return Err(format!("迁移包包含非法符号链接：{}", entry.name()));
            }
        }
        if entry.is_dir() {
            continue;
        }
        let rel = validate_archive_rel_path(entry.name())?;
        if is_ignored_name(Path::new(&rel)) {
            continue;
        }
        let dest = rel
            .split('/')
            .fold(staging.to_path_buf(), |acc, part| acc.join(part));
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut out = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&dest)
            .map_err(|e| e.to_string())?;
        let mut buf = [0u8; 16 * 1024];
        loop {
            let n = entry.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            total = total.saturating_add(n as u64);
            if total > MAX_ARCHIVE_BYTES {
                return Err("迁移包解压体积超过 256 MB 安全上限".into());
            }
            out.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        }
        out.sync_all().map_err(|e| e.to_string())?;
    }
    fs::create_dir_all(staging.join("library").join("skill")).map_err(|e| e.to_string())?;
    Ok(())
}

fn copy_tree_recursive(src: &Path, dst: &Path, overwrite: bool) -> Result<usize, String> {
    if !src.exists() {
        return Ok(0);
    }
    let mut copied = 0usize;
    if src.is_file() {
        if dst.exists() && !overwrite {
            return Ok(0);
        }
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::copy(src, dst).map_err(|e| e.to_string())?;
        return Ok(1);
    }
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let sp = entry.path();
        let dp = dst.join(entry.file_name());
        if sp.is_dir() {
            copied += copy_tree_recursive(&sp, &dp, overwrite)?;
        } else if sp.is_file() {
            if dp.exists() && !overwrite {
                continue;
            }
            fs::copy(&sp, &dp).map_err(|e| e.to_string())?;
            copied += 1;
        }
    }
    Ok(copied)
}

fn backup_existing_workspace(hub: &Hub) -> Result<PathBuf, String> {
    let stamp = Utc::now().format("%Y%m%dT%H%M%SZ");
    let backup_dir = hub
        .config
        .local
        .join("bundle-backups")
        .join(format!("{stamp}-{}", Uuid::new_v4().simple()));
    fs::create_dir_all(&backup_dir).map_err(|e| e.to_string())?;
    for folder in ["library", "targets"] {
        let src = hub.root.join(folder);
        if src.is_dir() {
            copy_tree_recursive(&src, &backup_dir.join(folder), true)?;
        }
    }
    Ok(backup_dir)
}

fn merge_toml_string_arrays(
    dst_tbl: &mut toml::map::Map<String, toml::Value>,
    src_tbl: &toml::map::Map<String, toml::Value>,
    section_key: &str,
) {
    let Some(src_sec) = src_tbl.get(section_key).and_then(toml::Value::as_table) else {
        return;
    };
    let mut merged_sec = dst_tbl
        .get(section_key)
        .and_then(toml::Value::as_table)
        .cloned()
        .unwrap_or_default();

    for (k, v) in src_sec {
        let Some(src_arr) = v.as_array() else {
            continue;
        };
        let mut set: BTreeSet<String> = merged_sec
            .get(k)
            .and_then(toml::Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        for item in src_arr {
            if let Some(s) = item.as_str() {
                set.insert(s.to_string());
            }
        }
        merged_sec.insert(
            k.clone(),
            toml::Value::Array(set.into_iter().map(toml::Value::String).collect()),
        );
    }
    dst_tbl.insert(section_key.into(), toml::Value::Table(merged_sec));
}

fn merge_target_manifest_file(dst: &Path, src: &Path) -> Result<(), String> {
    if !src.is_file() {
        return Ok(());
    }
    if !dst.is_file() {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::copy(src, dst).map_err(|e| e.to_string())?;
        return Ok(());
    }
    let src_val: toml::Value =
        toml::from_str(&fs::read_to_string(src).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    let dst_val: toml::Value =
        toml::from_str(&fs::read_to_string(dst).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    let (Some(src_tbl), Some(mut dst_tbl)) = (src_val.as_table(), dst_val.as_table().cloned())
    else {
        return Ok(());
    };
    merge_toml_string_arrays(&mut dst_tbl, src_tbl, "assignments");
    merge_toml_string_arrays(&mut dst_tbl, src_tbl, "group_assignments");
    merge_toml_string_arrays(&mut dst_tbl, src_tbl, "global");

    if let Some(src_projs) = src_tbl.get("projects").and_then(toml::Value::as_table) {
        let mut dst_projs = dst_tbl
            .get("projects")
            .and_then(toml::Value::as_table)
            .cloned()
            .unwrap_or_default();
        for (pid, pval) in src_projs {
            if let Some(src_pt) = pval.as_table() {
                let mut dst_pt = dst_projs
                    .get(pid)
                    .and_then(toml::Value::as_table)
                    .cloned()
                    .unwrap_or_default();
                for (tool, arr) in src_pt {
                    if let Some(sa) = arr.as_array() {
                        let mut set: BTreeSet<String> = dst_pt
                            .get(tool)
                            .and_then(toml::Value::as_array)
                            .map(|a| {
                                a.iter()
                                    .filter_map(|x| x.as_str().map(String::from))
                                    .collect()
                            })
                            .unwrap_or_default();
                        for x in sa {
                            if let Some(s) = x.as_str() {
                                set.insert(s.to_string());
                            }
                        }
                        dst_pt.insert(
                            tool.clone(),
                            toml::Value::Array(set.into_iter().map(toml::Value::String).collect()),
                        );
                    }
                }
                dst_projs.insert(pid.clone(), toml::Value::Table(dst_pt));
            }
        }
        dst_tbl.insert("projects".into(), toml::Value::Table(dst_projs));
    }

    write_toml_table(dst, &dst_tbl)
}

pub fn import_bundle(
    hub: &Hub,
    zip_path: &Path,
    mode: &str,
    overwrite_conflicts: bool,
    import_secrets: bool,
) -> Result<Value, String> {
    if !matches!(mode, "merge" | "replace") {
        return Err(format!("不支持的导入模式：{mode}"));
    }
    let summary = inspect_zip(zip_path)?;
    hub.config.ensure_safe()?;
    if !hub.config.local.exists() {
        fs::create_dir_all(&hub.config.local).map_err(|e| e.to_string())?;
    }

    let staging = tempfile::Builder::new()
        .prefix("bundle-staging-")
        .tempdir_in(&hub.config.local)
        .map_err(|e| e.to_string())?;
    extract_zip_to_staging(zip_path, staging.path())?;

    // Pre-validate staged catalog before touching workspace
    let (_, staged_issues) = catalog::inventory(staging.path())?;
    if !staged_issues.is_empty() {
        return Err(format!(
            "迁移包内存在校验未通过的资源：{}",
            staged_issues.join("；")
        ));
    }

    let backup_dir = backup_existing_workspace(hub)?;
    let mut skipped = Vec::new();
    let mut imported_items = 0usize;

    if mode == "replace" {
        let live_lib = hub.root.join("library");
        let live_targets = hub.root.join("targets");
        if live_lib.exists() {
            fs::remove_dir_all(&live_lib).map_err(|e| e.to_string())?;
        }
        if live_targets.exists() {
            fs::remove_dir_all(&live_targets).map_err(|e| e.to_string())?;
        }
        copy_tree_recursive(&staging.path().join("library"), &live_lib, true)?;
        fs::create_dir_all(live_lib.join("skill")).map_err(|e| e.to_string())?;
        if staging.path().join("targets").is_dir() {
            copy_tree_recursive(&staging.path().join("targets"), &live_targets, true)?;
        }
        imported_items = summary.file_count;

        if import_secrets && summary.has_secrets {
            let staged_sec = staging.path().join("secrets/mcp-secrets.toml");
            if staged_sec.is_file() {
                if let Ok(raw) = fs::read_to_string(&staged_sec) {
                    if let Ok(parsed) = toml::from_str::<McpSecretsStore>(&raw) {
                        mcp::save_secrets(&hub.config.local, &parsed)?;
                    }
                }
            }
        }
    } else {
        // Merge mode
        for upstream_dir in ["github", "skillhub"] {
            let s_up = staging.path().join("library").join(upstream_dir);
            if s_up.is_dir() {
                imported_items += copy_tree_recursive(
                    &s_up,
                    &hub.root.join("library").join(upstream_dir),
                    overwrite_conflicts,
                )?;
            }
        }

        for kind_dir in ["skill", "subagent", "mcp", "plugin"] {
            let s_base = staging.path().join("library").join(kind_dir);
            if !s_base.is_dir() {
                continue;
            }
            let d_base = hub.root.join("library").join(kind_dir);
            fs::create_dir_all(&d_base).map_err(|e| e.to_string())?;
            for entry in fs::read_dir(&s_base).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                let slug = entry.file_name().to_string_lossy().to_string();
                if slug.starts_with('.') {
                    continue;
                }
                let dst_item = d_base.join(&slug);
                if dst_item.exists() {
                    if !overwrite_conflicts {
                        skipped.push(format!("{kind_dir}/{slug}"));
                        continue;
                    }
                    fs::remove_dir_all(&dst_item).map_err(|e| e.to_string())?;
                }
                copy_tree_recursive(&entry.path(), &dst_item, true)?;
                imported_items += 1;
            }
        }

        // Prompts
        let s_prompts = staging.path().join("library/prompts");
        if s_prompts.is_dir() {
            imported_items += copy_tree_recursive(
                &s_prompts,
                &hub.root.join("library/prompts"),
                overwrite_conflicts,
            )?;
        }

        // Tags union
        let s_tags = staging.path().join("library/tags.toml");
        let d_tags = hub.root.join("library/tags.toml");
        if s_tags.is_file() {
            if !d_tags.is_file() {
                fs::copy(&s_tags, &d_tags).map_err(|e| e.to_string())?;
            } else {
                merge_target_manifest_file(&d_tags, &s_tags).ok();
            }
        }

        // Targets merge
        for manifest_rel in ["global.toml", "mcp.toml", "plugins.toml"] {
            let s_f = staging.path().join("targets").join(manifest_rel);
            let d_f = hub.root.join("targets").join(manifest_rel);
            merge_target_manifest_file(&d_f, &s_f)?;
        }
        let s_order = staging.path().join("targets/order.toml");
        let d_order = hub.root.join("targets/order.toml");
        if s_order.is_file() && (!d_order.is_file() || overwrite_conflicts) {
            if let Some(parent) = d_order.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            fs::copy(&s_order, &d_order).map_err(|e| e.to_string())?;
        }

        let s_projs = staging.path().join("targets/projects");
        if s_projs.is_dir() {
            let d_projs = hub.root.join("targets/projects");
            fs::create_dir_all(&d_projs).map_err(|e| e.to_string())?;
            for entry in fs::read_dir(&s_projs).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                let fname = entry.file_name();
                let d_f = d_projs.join(&fname);
                if !d_f.exists() {
                    fs::copy(entry.path(), &d_f).map_err(|e| e.to_string())?;
                } else if overwrite_conflicts {
                    merge_target_manifest_file(&d_f, &entry.path())?;
                } else {
                    merge_target_manifest_file(&d_f, &entry.path())?;
                }
            }
        }

        // Devices merge (keep current entries, add missing remote device entries)
        let s_dev = staging.path().join("targets/devices.toml");
        let d_dev = hub.root.join("targets/devices.toml");
        if s_dev.is_file() {
            if !d_dev.is_file() {
                if let Some(parent) = d_dev.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                fs::copy(&s_dev, &d_dev).map_err(|e| e.to_string())?;
            } else if let (Ok(s_raw), Ok(d_raw)) =
                (fs::read_to_string(&s_dev), fs::read_to_string(&d_dev))
            {
                if let (Ok(sv), Ok(dv)) =
                    (toml::from_str::<toml::Value>(&s_raw), toml::from_str::<toml::Value>(&d_raw))
                {
                    if let (Some(st), Some(mut dt)) =
                        (sv.get("devices").and_then(toml::Value::as_table), dv.as_table().cloned())
                    {
                        let mut merged_devs = dt
                            .get("devices")
                            .and_then(toml::Value::as_table)
                            .cloned()
                            .unwrap_or_default();
                        for (k, v) in st {
                            if !merged_devs.contains_key(k) {
                                merged_devs.insert(k.clone(), v.clone());
                            }
                        }
                        dt.insert("devices".into(), toml::Value::Table(merged_devs));
                        let _ = write_toml_table(&d_dev, &dt);
                    }
                }
            }
        }

        // Optional MCP secrets merge
        if import_secrets && summary.has_secrets {
            let staged_sec = staging.path().join("secrets/mcp-secrets.toml");
            if staged_sec.is_file() {
                if let Ok(raw) = fs::read_to_string(&staged_sec) {
                    if let Ok(incoming) = toml::from_str::<McpSecretsStore>(&raw) {
                        let mut cur = mcp::load_secrets(&hub.config.local);
                        for (slug, sec) in incoming.servers {
                            let target_sec = cur.servers.entry(slug).or_default();
                            for (ek, ev) in sec.env {
                                if overwrite_conflicts || !target_sec.env.contains_key(&ek) {
                                    target_sec.env.insert(ek, ev);
                                }
                            }
                            for (hk, hv) in sec.headers {
                                if overwrite_conflicts || !target_sec.headers.contains_key(&hk) {
                                    target_sec.headers.insert(hk, hv);
                                }
                            }
                        }
                        mcp::save_secrets(&hub.config.local, &cur)?;
                    }
                }
            }
        }
    }

    Ok(json!({
        "mode": mode,
        "imported": imported_items,
        "skipped": skipped,
        "backup_dir": backup_dir.to_string_lossy(),
        "manifest": summary.manifest,
    }))
}
