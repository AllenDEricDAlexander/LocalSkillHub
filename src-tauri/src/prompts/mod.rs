use chrono::{DateTime, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::UNIX_EPOCH;
use uuid::Uuid;

use crate::catalog::{self, is_link, is_symlink_meta};
use crate::config::tool_profiles::{is_valid_tool, label, TOOLS};
use crate::config::TargetInfo;
use crate::ops::Hub;

const PROMPT_BACKUPS_DIR: &str = "prompt-backups";

static INLINE_SECRETS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----\r?\n[A-Za-z0-9+/]{32}|\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b|\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{40,}\b",
    )
    .unwrap()
});

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PromptTargetSummary {
    pub id: String,
    pub name: String,
    pub path: Option<String>,
    pub bound: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PromptToolItem {
    pub tool: String,
    pub name: String,
    pub file_name: String,
    pub hub_path: String,
    pub target_path: String,
    pub shared_with: Vec<String>,
    pub state: String,
    pub is_linked: bool,
    pub hub_exists: bool,
    pub disk_exists: bool,
    pub hub_content: String,
    pub disk_content: String,
    pub hub_updated_at: Option<String>,
    pub disk_updated_at: Option<String>,
    pub note: String,
}

fn global_prompt_rel(tool: &str) -> &'static str {
    match tool {
        "claude" => "CLAUDE.md",
        "gemini" => "GEMINI.md",
        "agy" => "GEMINI.md",
        "grok" => "GROK.md",
        "copilot" => "copilot-instructions.md",
        _ => "AGENTS.md",
    }
}

fn project_prompt_rel(tool: &str) -> &'static str {
    match tool {
        "claude" => "CLAUDE.md",
        "gemini" => "GEMINI.md",
        "grok" => "GROK.md",
        "copilot" => ".github/copilot-instructions.md",
        "workbuddy" => ".codebuddy/AGENTS.md",
        _ => "AGENTS.md",
    }
}

fn tool_prompt_note(tool: &str, is_global: bool) -> &'static str {
    match (tool, is_global) {
        ("claude", true) => "Claude Code 全局默认指令文件（~/.claude/CLAUDE.md），每次会话自动加载。",
        ("claude", false) => "Claude Code 项目级默认指令文件（<项目>/CLAUDE.md）。",
        ("codex", true) => "Codex 全局默认指令文件（~/.codex/AGENTS.md），对所有工作区生效。",
        ("codex", false) => "Codex 项目根指令文件（<项目>/AGENTS.md）。",
        ("gemini", true) => "Gemini CLI 用户级默认提示词（~/.gemini/GEMINI.md）。",
        ("gemini", false) => "Gemini CLI 项目级默认提示词（<项目>/GEMINI.md）。",
        ("agy", true) => "Antigravity 全局默认规则提示词（~/.gemini/config/GEMINI.md）。",
        ("agy", false) => "Antigravity 工作区级指令文件（<项目>/AGENTS.md）。",
        ("grok", true) => "Grok CLI 用户级默认提示词（~/.grok/GROK.md）。",
        ("grok", false) => "Grok CLI 项目级默认提示词（<项目>/GROK.md）。",
        ("copilot", true) => "Copilot CLI 全局自定义指令（~/.copilot/copilot-instructions.md）。",
        ("copilot", false) => "GitHub Copilot 项目级指令（<项目>/.github/copilot-instructions.md）。",
        ("opencode", true) => "OpenCode 全局默认提示词（~/.config/opencode/AGENTS.md）。",
        ("pi", true) => "Pi 全局默认提示词（~/.pi/agent/AGENTS.md）。",
        ("omp", true) => "omp 全局默认提示词（遵循当前 OMP/PI profile 目录下的 AGENTS.md）。",
        ("workbuddy", false) => "WorkBuddy 项目级默认提示词（<项目>/.codebuddy/AGENTS.md）。",
        (_, true) => "该工具全局配置目录下的默认提示词文件（AGENTS.md）。",
        (_, false) => "该工具在项目根目录读取的默认提示词文件（AGENTS.md）。",
    }
}

fn hub_prompt_file(root: &Path, target_id: &str, tool: &str) -> Result<(PathBuf, String), String> {
    if !is_valid_tool(tool) {
        return Err(format!("未知工具：{tool}"));
    }
    let fname = format!("{tool}.md");
    let (path, rel) = if target_id == "global" {
        let p = catalog::repo_path(root, &["library", "prompts", "global", &fname])?;
        (p, format!("library/prompts/global/{fname}"))
    } else {
        let pid = crate::config::check_project_id(target_id)?;
        let p = catalog::repo_path(root, &["library", "prompts", "projects", &pid, &fname])?;
        (p, format!("library/prompts/projects/{pid}/{fname}"))
    };
    Ok((path, rel))
}

fn resolve_target(hub: &Hub, target_id: &str) -> Result<(TargetInfo, Vec<PromptTargetSummary>), String> {
    let targets = hub.config.targets(false, None)?;
    let summaries: Vec<PromptTargetSummary> = targets
        .iter()
        .map(|t| PromptTargetSummary {
            id: t.id.clone(),
            name: t.name.clone(),
            path: t.path.clone(),
            bound: t.id == "global" || t.path.as_deref().is_some_and(|p| !p.trim().is_empty()),
        })
        .collect();
    let target = targets
        .into_iter()
        .find(|t| t.id == target_id)
        .ok_or_else(|| format!("找不到目标作用域：{target_id}"))?;
    Ok((target, summaries))
}

fn disk_prompt_path(
    target: &TargetInfo,
    tool: &str,
    homes: &BTreeMap<String, PathBuf>,
) -> (Option<PathBuf>, String, String) {
    let rel = if target.id == "global" {
        global_prompt_rel(tool)
    } else {
        project_prompt_rel(tool)
    };
    let file_name = Path::new(rel)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| rel.to_string());

    if target.id == "global" {
        if let Some(home) = homes.get(tool) {
            let full = home.join(rel);
            let disp = full.to_string_lossy().to_string();
            return (Some(full), disp, file_name);
        }
        return (None, format!("<未配置 {tool} 全局目录>/{rel}"), file_name);
    }

    if let Some(ref raw_proj) = target.path {
        let trimmed = raw_proj.trim();
        if !trimmed.is_empty() {
            let base = PathBuf::from(trimmed);
            let full = rel.split('/').fold(base, |acc, part| acc.join(part));
            let disp = full.to_string_lossy().to_string();
            return (Some(full), disp, file_name);
        }
    }
    (None, format!("<项目未绑定本机目录>/{rel}"), file_name)
}

fn format_mtime(path: &Path) -> Option<String> {
    let mtime = fs::metadata(path).and_then(|m| m.modified()).ok()?;
    if mtime == UNIX_EPOCH {
        return None;
    }
    let dt: DateTime<Utc> = mtime.into();
    Some(dt.to_rfc3339())
}

fn normalize_newlines(s: &str) -> String {
    s.replace("\r\n", "\n")
}

fn atomic_write_regular(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("无效路径：{}", path.display()))?;
    for anc in parent.ancestors() {
        if let Ok(meta) = fs::symlink_metadata(anc) {
            if is_symlink_meta(&meta) {
                return Err(format!("拒绝写入包含软链接的父级目录：{}", anc.display()));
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
    if is_link(path) {
        let _ = fs::remove_file(path);
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}

fn backup_disk_prompt(hub: &Hub, target_id: &str, tool: &str, path: &Path) -> Result<(), String> {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return Ok(());
    };
    if is_symlink_meta(&meta) || !meta.is_file() {
        return Ok(());
    }
    hub.config.ensure_safe()?;
    let dir = hub
        .config
        .local
        .join(PROMPT_BACKUPS_DIR)
        .join(target_id)
        .join(tool);
    if is_link(&dir) {
        return Err("提示词备份目录不能是符号链接".into());
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = Utc::now().format("%Y%m%dT%H%M%SZ");
    let fname = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "PROMPT.md".into());
    let dest = dir.join(format!("{stamp}-{}-{fname}.bak", Uuid::new_v4().simple()));
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    atomic_write_regular(&dest, &bytes)
}

fn inspect_disk_prompt(
    disk_path: &Path,
    hub_file: &Path,
) -> Result<(bool, bool, String, Option<String>, Option<String>), String> {
    let Ok(meta) = fs::symlink_metadata(disk_path) else {
        return Ok((false, false, String::new(), None, None));
    };
    if meta.is_dir() {
        return Ok((
            false,
            false,
            String::new(),
            None,
            Some("目标路径当前是目录而非 Markdown 文件".into()),
        ));
    }
    let mut is_linked_to_hub = false;
    if is_symlink_meta(&meta) {
        if let Ok(raw_target) = fs::read_link(disk_path) {
            let resolved = if raw_target.is_absolute() {
                raw_target
            } else {
                disk_path
                    .parent()
                    .unwrap_or_else(|| Path::new("/"))
                    .join(raw_target)
            };
            if dunce::canonicalize(&resolved).ok() == dunce::canonicalize(hub_file).ok()
                && hub_file.is_file()
            {
                is_linked_to_hub = true;
            }
        }
    }
    if !disk_path.is_file() {
        if is_symlink_meta(&meta) {
            return Ok((
                false,
                false,
                String::new(),
                None,
                Some("目标路径存在失效的符号链接".into()),
            ));
        }
        return Ok((false, false, String::new(), None, None));
    }
    let bytes = fs::read(disk_path).map_err(|e| e.to_string())?;
    let content = match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(_) => {
            return Ok((
                true,
                false,
                String::new(),
                format_mtime(disk_path),
                Some("目标提示词文件不是有效的 UTF-8 文本".into()),
            ));
        }
    };
    Ok((
        true,
        is_linked_to_hub,
        content,
        format_mtime(disk_path),
        None,
    ))
}

pub fn status(hub: &Hub, target_id: &str) -> Result<Value, String> {
    let tid = if target_id.trim().is_empty() {
        "global"
    } else {
        target_id.trim()
    };
    let (target, summaries) = resolve_target(hub, tid)?;
    let homes = hub.config.homes()?;
    let is_global = target.id == "global";
    let bound = is_global || target.path.as_deref().is_some_and(|p| !p.trim().is_empty());

    let mut path_map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut resolved_paths: BTreeMap<String, (Option<PathBuf>, String, String)> = BTreeMap::new();
    for tool in TOOLS {
        let info = disk_prompt_path(&target, tool, &homes);
        if info.0.is_some() {
            let key = if cfg!(windows) {
                info.1.to_lowercase()
            } else {
                info.1.clone()
            };
            path_map.entry(key).or_default().push(tool.to_string());
        }
        resolved_paths.insert(tool.to_string(), info);
    }

    let mut items = Vec::with_capacity(TOOLS.len());
    let mut managed_count = 0usize;
    let mut synced_count = 0usize;
    let mut outdated_count = 0usize;
    let mut disk_only_count = 0usize;

    let ordered_tools = hub
        .config
        .order()
        .map(|o| o.tools)
        .unwrap_or_else(|_| TOOLS.iter().map(|t| (*t).to_string()).collect());

    for tool_str in &ordered_tools {
        let tool = tool_str.as_str();
        let (hub_file, hub_rel) = hub_prompt_file(&hub.root, &target.id, tool)?;
        let (disk_opt, disp_path, file_name) = resolved_paths.remove(tool).unwrap();
        let path_key = if cfg!(windows) {
            disp_path.to_lowercase()
        } else {
            disp_path.clone()
        };
        let shared_with: Vec<String> = if disk_opt.is_some() {
            path_map
                .get(&path_key)
                .map(|list| {
                    list.iter()
                        .filter(|t| t.as_str() != tool)
                        .cloned()
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let (hub_exists, hub_content, hub_updated_at) = if hub_file.exists() {
            if is_link(&hub_file) || !hub_file.is_file() {
                return Err(format!("资源库提示词文件不能为软链接或目录：{hub_rel}"));
            }
            let text = fs::read_to_string(&hub_file).map_err(|e| e.to_string())?;
            (true, text, format_mtime(&hub_file))
        } else {
            (false, String::new(), None)
        };

        if hub_exists {
            managed_count += 1;
        }

        let (disk_exists, is_linked, disk_content, disk_updated_at, disk_err) =
            if let Some(ref dp) = disk_opt {
                inspect_disk_prompt(dp, &hub_file)?
            } else {
                (false, false, String::new(), None, None)
            };

        let state = if let Some(_) = disk_err {
            "conflict"
        } else if !bound || disk_opt.is_none() {
            if hub_exists {
                "unbound"
            } else {
                "empty"
            }
        } else if hub_exists && disk_exists {
            if is_linked || normalize_newlines(&hub_content) == normalize_newlines(&disk_content) {
                synced_count += 1;
                "synced"
            } else {
                outdated_count += 1;
                "outdated"
            }
        } else if hub_exists && !disk_exists {
            outdated_count += 1;
            "hub_only"
        } else if !hub_exists && disk_exists {
            disk_only_count += 1;
            "disk_only"
        } else {
            "empty"
        };

        let mut note = tool_prompt_note(tool, is_global).to_string();
        if let Some(err_msg) = disk_err {
            note = format!("{err_msg} · {note}");
        }

        items.push(PromptToolItem {
            tool: tool.to_string(),
            name: label(tool).to_string(),
            file_name,
            hub_path: hub_rel,
            target_path: disp_path,
            shared_with,
            state: state.to_string(),
            is_linked,
            hub_exists,
            disk_exists,
            hub_content,
            disk_content,
            hub_updated_at,
            disk_updated_at,
            note,
        });
    }

    Ok(json!({
        "target_id": target.id,
        "target_name": target.name,
        "target_path": target.path,
        "bound": bound,
        "targets": summaries,
        "managed_count": managed_count,
        "synced_count": synced_count,
        "outdated_count": outdated_count,
        "disk_only_count": disk_only_count,
        "tools": items,
    }))
}

pub fn save(
    hub: &Hub,
    target_id: &str,
    tool: &str,
    content: &str,
    sync_to_disk: bool,
) -> Result<Value, String> {
    let tid = if target_id.trim().is_empty() {
        "global"
    } else {
        target_id.trim()
    };
    if !is_valid_tool(tool) {
        return Err(format!("未知工具：{tool}"));
    }
    if INLINE_SECRETS_RE.is_match(content) {
        return Err("提示词正文包含疑似私钥或明文 API Token，请勿将密钥直接写入默认提示词".into());
    }
    let (target, _) = resolve_target(hub, tid)?;
    let (hub_file, _) = hub_prompt_file(&hub.root, &target.id, tool)?;
    let normalized = normalize_newlines(content);
    atomic_write_regular(&hub_file, normalized.as_bytes())?;

    if sync_to_disk {
        let homes = hub.config.homes()?;
        let (disk_opt, _, _) = disk_prompt_path(&target, tool, &homes);
        if let Some(dp) = disk_opt {
            if let Ok(meta) = fs::symlink_metadata(&dp) {
                if meta.is_dir() {
                    return Err(format!("目标路径是目录，无法写入提示词文件：{}", dp.display()));
                }
            }
            let existing = fs::read_to_string(&dp).ok().map(|s| normalize_newlines(&s));
            if existing.as_deref() != Some(normalized.as_str()) || is_link(&dp) {
                backup_disk_prompt(hub, &target.id, tool, &dp)?;
                atomic_write_regular(&dp, normalized.as_bytes())?;
            }
        }
    }
    status(hub, &target.id)
}

pub fn import_from_disk(
    hub: &Hub,
    target_id: &str,
    tool: Option<&str>,
    overwrite: bool,
) -> Result<Value, String> {
    let tid = if target_id.trim().is_empty() {
        "global"
    } else {
        target_id.trim()
    };
    let (target, _) = resolve_target(hub, tid)?;
    let homes = hub.config.homes()?;
    let selected: Vec<&str> = match tool.map(str::trim).filter(|s| !s.is_empty()) {
        Some(t) => {
            if !is_valid_tool(t) {
                return Err(format!("未知工具：{t}"));
            }
            vec![t]
        }
        None => TOOLS.to_vec(),
    };

    let mut imported = 0usize;
    let single = selected.len() == 1;
    for t in selected {
        let (hub_file, _) = hub_prompt_file(&hub.root, &target.id, t)?;
        if hub_file.exists() && !overwrite && !single {
            continue;
        }
        let (disk_opt, _, _) = disk_prompt_path(&target, t, &homes);
        let Some(dp) = disk_opt else {
            if single {
                return Err("当前目标尚未绑定本机目录，无法从本机导入".into());
            }
            continue;
        };
        if !dp.is_file() {
            if single {
                return Err(format!("本机未找到 {} 的提示词文件：{}", label(t), dp.display()));
            }
            continue;
        }
        let raw = fs::read_to_string(&dp)
            .map_err(|_| format!("提示词文件不是有效 UTF-8 文本：{}", dp.display()))?;
        if INLINE_SECRETS_RE.is_match(&raw) {
            if single {
                return Err("本机提示词文件包含疑似私钥或明文 API Token，请先清理后再导入资源库".into());
            }
            continue;
        }
        let normalized = normalize_newlines(&raw);
        atomic_write_regular(&hub_file, normalized.as_bytes())?;
        imported += 1;
    }

    let mut res = status(hub, &target.id)?;
    res["imported"] = json!(imported);
    Ok(res)
}

pub fn sync_to_disk(hub: &Hub, target_id: &str, tool: Option<&str>) -> Result<Value, String> {
    let tid = if target_id.trim().is_empty() {
        "global"
    } else {
        target_id.trim()
    };
    let (target, _) = resolve_target(hub, tid)?;
    let homes = hub.config.homes()?;
    let selected: Vec<&str> = match tool.map(str::trim).filter(|s| !s.is_empty()) {
        Some(t) => {
            if !is_valid_tool(t) {
                return Err(format!("未知工具：{t}"));
            }
            vec![t]
        }
        None => TOOLS.to_vec(),
    };

    let mut synced = 0usize;
    let single = selected.len() == 1;
    for t in selected {
        let (hub_file, _) = hub_prompt_file(&hub.root, &target.id, t)?;
        if !hub_file.is_file() {
            if single {
                return Err(format!("{} 尚未在资源库中保存默认提示词", label(t)));
            }
            continue;
        }
        let (disk_opt, _, _) = disk_prompt_path(&target, t, &homes);
        let Some(dp) = disk_opt else {
            if single {
                return Err("当前目标尚未绑定本机目录，无法同步写入".into());
            }
            continue;
        };
        if let Ok(meta) = fs::symlink_metadata(&dp) {
            if meta.is_dir() {
                if single {
                    return Err(format!("目标路径是目录，无法覆盖：{}", dp.display()));
                }
                continue;
            }
        }
        let content = normalize_newlines(&fs::read_to_string(&hub_file).map_err(|e| e.to_string())?);
        let existing = fs::read_to_string(&dp).ok().map(|s| normalize_newlines(&s));
        if existing.as_deref() != Some(content.as_str()) || is_link(&dp) {
            backup_disk_prompt(hub, &target.id, t, &dp)?;
            atomic_write_regular(&dp, content.as_bytes())?;
            synced += 1;
        }
    }

    let mut res = status(hub, &target.id)?;
    res["synced"] = json!(synced);
    Ok(res)
}

pub fn remove(
    hub: &Hub,
    target_id: &str,
    tool: &str,
    remove_disk: bool,
) -> Result<Value, String> {
    let tid = if target_id.trim().is_empty() {
        "global"
    } else {
        target_id.trim()
    };
    if !is_valid_tool(tool) {
        return Err(format!("未知工具：{tool}"));
    }
    let (target, _) = resolve_target(hub, tid)?;
    let (hub_file, _) = hub_prompt_file(&hub.root, &target.id, tool)?;
    if hub_file.is_file() {
        fs::remove_file(&hub_file).map_err(|e| e.to_string())?;
    }
    if remove_disk {
        let homes = hub.config.homes()?;
        let (disk_opt, _, _) = disk_prompt_path(&target, tool, &homes);
        if let Some(dp) = disk_opt {
            if let Ok(meta) = fs::symlink_metadata(&dp) {
                if meta.is_file() || is_symlink_meta(&meta) {
                    backup_disk_prompt(hub, &target.id, tool, &dp)?;
                    fs::remove_file(&dp).map_err(|e| e.to_string())?;
                }
            }
        }
    }
    status(hub, &target.id)
}

pub fn count_managed_prompts(root: &Path) -> usize {
    let mut count = 0usize;
    let base = root.join("library").join("prompts");
    if !base.is_dir() || is_link(&base) {
        return 0;
    }
    let global_dir = base.join("global");
    if global_dir.is_dir() && !is_link(&global_dir) {
        if let Ok(entries) = fs::read_dir(&global_dir) {
            count += entries
                .flatten()
                .filter(|e| {
                    e.path().is_file()
                        && e.path().extension().and_then(|s| s.to_str()) == Some("md")
                })
                .count();
        }
    }
    let projects_dir = base.join("projects");
    if projects_dir.is_dir() && !is_link(&projects_dir) {
        if let Ok(pdirs) = fs::read_dir(&projects_dir) {
            for pd in pdirs.flatten() {
                if pd.path().is_dir() && !is_link(&pd.path()) {
                    if let Ok(entries) = fs::read_dir(pd.path()) {
                        count += entries
                            .flatten()
                            .filter(|e| {
                                e.path().is_file()
                                    && e.path().extension().and_then(|s| s.to_str()) == Some("md")
                            })
                            .count();
                    }
                }
            }
        }
    }
    count
}
