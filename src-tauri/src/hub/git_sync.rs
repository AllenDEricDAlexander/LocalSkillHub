use regex::bytes::Regex as BytesRegex;
use regex::Regex;
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::LazyLock;
use url::Url;

use super::catalog::is_symlink_meta;
use super::config::write_toml_table;

const MANAGED: &[&str] = &["library", "targets"];
const DEVICES_PATH: &str = "targets/devices.toml";

const CACHE_NAMES: &[&str] = &[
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
    ".coverage",
];

const PRIVATE_NAMES: &[&str] = &[
    ".git",
    ".svn",
    ".hg",
    ".env",
    ".ssh",
    ".aws",
    ".gnupg",
    ".netrc",
    ".npmrc",
    ".credentials",
    ".kube",
    ".pypirc",
    ".gitconfig",
    "auth.json",
    "token.json",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "credentials.json",
    "credentials.toml",
    "secrets.json",
    "secrets.toml",
];

static URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"[a-zA-Z][a-zA-Z0-9+.-]*://[^\s<>"']+"#).unwrap());
static TOKEN_KV_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(password|passwd|token|authorization)([=:]\s*)\S+").unwrap()
});
static SECRETS_RE: LazyLock<BytesRegex> = LazyLock::new(|| {
    BytesRegex::new(
        r"-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----\r?\n[A-Za-z0-9+/]{32}|\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b|\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{40,}\b",
    )
    .unwrap()
});

fn safe_url(raw: &str) -> String {
    if !raw.contains("://") {
        return raw.to_string();
    }
    match Url::parse(raw) {
        Ok(mut u) => {
            let _ = u.set_username("");
            let _ = u.set_password(None);
            u.set_query(None);
            u.set_fragment(None);
            u.to_string()
        }
        Err(_) => "[已隐藏远端地址]".into(),
    }
}

fn diagnostic(raw: &[u8]) -> String {
    let scrubbed = SECRETS_RE.replace_all(raw, &b"[REDACTED]"[..]);
    let text = String::from_utf8_lossy(&scrubbed);
    let url_clean = URL_RE.replace_all(&text, |caps: &regex::Captures<'_>| safe_url(&caps[0]));
    let kv_clean = TOKEN_KV_RE.replace_all(&url_clean, "${1}${2}[已隐藏]");
    let trimmed = kv_clean.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() > 1500 {
        chars[chars.len() - 1500..].iter().collect()
    } else {
        trimmed.to_string()
    }
}

fn git_path_env() -> String {
    let cur = env::var("PATH").unwrap_or_default();
    if !cfg!(target_os = "macos") {
        return cur;
    }
    let sep = ':';
    let mut parts: Vec<String> = cur
        .split(sep)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    for extra in [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ] {
        if !parts.iter().any(|p| p == extra) {
            parts.push(extra.to_string());
        }
    }
    parts.join(":")
}

fn find_git(search_path: &str) -> Option<PathBuf> {
    let sep = if cfg!(windows) { ';' } else { ':' };
    let names = if cfg!(windows) {
        &["git.exe", "git"][..]
    } else {
        &["git"][..]
    };
    for dir in search_path.split(sep).filter(|s| !s.is_empty()) {
        for name in names {
            let candidate = Path::new(dir).join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn run_git(
    root: &Path,
    args: &[&str],
    allow_failure: bool,
    remote: bool,
    input_data: Option<&[u8]>,
) -> Result<Output, String> {
    let path_env = git_path_env();
    let Some(exe) = find_git(&path_env) else {
        return Err("无法执行 Git，请检查 Git 是否已安装及仓库路径".into());
    };
    let mut cmd = Command::new(exe);
    cmd.arg("--literal-pathspecs")
        .args(args)
        .current_dir(root)
        .env("PATH", path_env)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for key in [
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_NAMESPACE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ] {
        cmd.env_remove(key);
    }
    if remote && env::var_os("GIT_SSH_COMMAND").is_none() {
        cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
    }
    if input_data.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }

    let mut child = cmd
        .spawn()
        .map_err(|_| "无法执行 Git，请检查 Git 是否已安装及仓库路径".to_string())?;
    if let Some(bytes) = input_data {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(bytes);
        }
    }
    let output = child
        .wait_with_output()
        .map_err(|_| "无法执行 Git，请检查 Git 是否已安装及仓库路径".to_string())?;
    if !output.status.success() && !allow_failure {
        let raw = if !output.stderr.is_empty() {
            &output.stderr
        } else {
            &output.stdout
        };
        let detail = diagnostic(raw);
        let cmd_name = args.first().copied().unwrap_or("command");
        return Err(if detail.is_empty() {
            format!("Git {cmd_name} 失败")
        } else {
            format!("Git {cmd_name} 失败：{detail}")
        });
    }
    Ok(output)
}

fn git_optional(root: &Path, args: &[&str]) -> String {
    match run_git(root, args, true, false, None) {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout).trim().to_string(),
        _ => String::new(),
    }
}

fn require_repo(root: &Path) -> Result<(), String> {
    let top = git_optional(root, &["rev-parse", "--show-toplevel"]);
    if top.is_empty() {
        return Err("当前目录尚未初始化为独立 Git 仓库".into());
    }
    let top_canon = dunce::canonicalize(&top).unwrap_or_else(|_| PathBuf::from(&top));
    let root_canon = dunce::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    if top_canon != root_canon {
        return Err("当前目录尚未初始化为独立 Git 仓库".into());
    }
    Ok(())
}

fn branch(root: &Path) -> String {
    git_optional(root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
}

fn head(root: &Path) -> String {
    git_optional(root, &["rev-parse", "--verify", "HEAD"])
}

fn remote_url(root: &Path) -> String {
    git_optional(root, &["remote", "get-url", "origin"])
}

fn remote_head(root: &Path, br: &str) -> String {
    if br.is_empty() {
        String::new()
    } else {
        git_optional(root, &["rev-parse", "--verify", &format!("refs/remotes/origin/{br}")])
    }
}

fn is_managed(path: &str) -> bool {
    path.starts_with("library/") || path.starts_with("targets/")
}

fn is_cache_path(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
    for win in parts.windows(2) {
        if win[0] == "impeccable" && win[1] == ".runtime" {
            return true;
        }
    }
    for part in parts {
        let lower = part.to_lowercase();
        if CACHE_NAMES.contains(&lower.as_str())
            || lower.ends_with(".pyc")
            || lower.ends_with(".pyo")
        {
            return true;
        }
    }
    false
}

fn ignored_payloads(root: &Path) -> Result<Vec<String>, String> {
    let out = run_git(
        root,
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "-z",
            "--",
            "library",
            "targets",
        ],
        false,
        false,
        None,
    )?;
    let mut list = Vec::new();
    for entry in out.stdout.split(|&b| b == 0) {
        if entry.is_empty() {
            continue;
        }
        let p = String::from_utf8_lossy(entry).to_string();
        if !is_cache_path(&p) {
            list.push(p);
        }
    }
    Ok(list)
}

fn fetch_origin(root: &Path) -> Result<(), String> {
    run_git(
        root,
        &[
            "fetch",
            "--prune",
            "--no-tags",
            "--no-recurse-submodules",
            "origin",
            "+refs/heads/*:refs/remotes/origin/*",
        ],
        false,
        true,
        None,
    )?;
    Ok(())
}

type ChangeTuple = (String, String, Option<String>);

fn changes(root: &Path) -> Result<Vec<ChangeTuple>, String> {
    let out = run_git(
        root,
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        false,
        false,
        None,
    )?;
    let parts: Vec<&[u8]> = out.stdout.split(|&b| b == 0).collect();
    let mut res = Vec::new();
    let mut idx = 0;
    while idx < parts.len() && !parts[idx].is_empty() {
        let entry = parts[idx];
        if entry.len() < 3 {
            idx += 1;
            continue;
        }
        let change = String::from_utf8_lossy(&entry[..2]).to_string();
        let path = String::from_utf8_lossy(&entry[3..]).to_string();
        idx += 1;
        let original = if change.contains('R') || change.contains('C') {
            let orig = parts
                .get(idx)
                .map(|b| String::from_utf8_lossy(b).to_string());
            idx += 1;
            orig
        } else {
            None
        };
        if change == "??" && is_managed(&path) && is_cache_path(&path) {
            continue;
        }
        res.push((change, path, original));
    }
    Ok(res)
}

fn is_managed_change(c: &ChangeTuple) -> bool {
    is_managed(&c.1) && c.2.as_deref().map(is_managed).unwrap_or(true)
}

fn only_devices_dirty(root: &Path, list: &[ChangeTuple]) -> bool {
    if list.is_empty() {
        return true;
    }
    for (change, path, orig) in list {
        if path != DEVICES_PATH || orig.is_some() {
            return false;
        }
        if change.chars().any(|ch| matches!(ch, 'U' | 'D' | 'R' | 'C')) {
            return false;
        }
    }
    let f = root.join(DEVICES_PATH);
    fs::symlink_metadata(&f)
        .map(|m| !is_symlink_meta(&m) && m.is_file())
        .unwrap_or(false)
}

fn parse_devices_bytes(raw: &[u8]) -> Option<BTreeMap<String, toml::Value>> {
    let text = std::str::from_utf8(raw).ok()?;
    let val: toml::Value = toml::from_str(text).ok()?;
    let tbl = val.as_table()?;
    let Some(devs_val) = tbl.get("devices") else {
        return Some(BTreeMap::new());
    };
    let devs = devs_val.as_table()?;
    let mut map = BTreeMap::new();
    for (k, v) in devs {
        if !v.is_table() {
            return None;
        }
        map.insert(k.clone(), v.clone());
    }
    Some(map)
}

fn write_devices_atomic(path: &Path, devices: &BTreeMap<String, toml::Value>) -> Result<(), String> {
    let mut devs_tbl = toml::map::Map::new();
    for (k, v) in devices {
        devs_tbl.insert(k.clone(), v.clone());
    }
    let mut root_tbl = toml::map::Map::new();
    root_tbl.insert("devices".into(), toml::Value::Table(devs_tbl));
    write_toml_table(path, &root_tbl)
}

fn counts(root: &Path, local: &str, remote: &str) -> Result<(i64, i64), String> {
    if !local.is_empty() && !remote.is_empty() {
        let out = run_git(
            root,
            &["rev-list", "--left-right", "--count", &format!("{local}...{remote}")],
            false,
            false,
            None,
        )?;
        let text = String::from_utf8_lossy(&out.stdout);
        let mut iter = text.split_whitespace();
        let a = iter.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        let b = iter.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        return Ok((a, b));
    }
    let tip = if !local.is_empty() { local } else { remote };
    let count = if tip.is_empty() {
        0
    } else {
        let out = run_git(root, &["rev-list", "--count", tip], false, false, None)?;
        String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse()
            .unwrap_or(0)
    };
    Ok(if !local.is_empty() {
        (count, 0)
    } else {
        (0, count)
    })
}

fn commits_between(root: &Path, local: &str, remote: &str) -> Result<Vec<String>, String> {
    if local.is_empty() || local == remote {
        return Ok(Vec::new());
    }
    let mut args = vec!["rev-list".to_string(), local.to_string()];
    if !remote.is_empty() {
        args.push(format!("^{remote}"));
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = run_git(root, &refs, false, false, None)?;
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect())
}

fn validate_path(path: &str) -> Result<(), String> {
    if is_cache_path(path) {
        return Err(format!(
            "待发布数据包含缓存，请先通过 Git 忽略或移除：{path}"
        ));
    }
    for part in path.split('/').filter(|p| !p.is_empty()) {
        let lower = part.to_lowercase();
        if PRIVATE_NAMES.contains(&lower.as_str())
            || (lower.starts_with(".env.")
                && !matches!(
                    lower.as_str(),
                    ".env.example" | ".env.sample" | ".env.template"
                ))
            || [".key", ".pem", ".p12", ".pfx", ".kdbx"]
                .iter()
                .any(|ext| lower.ends_with(ext))
        {
            return Err(format!("待发布数据包含可能的凭证或私钥文件：{path}"));
        }
    }
    Ok(())
}

fn validate_tree_entry(path: &str, mode: &str) -> Result<(), String> {
    validate_path(path)?;
    if !matches!(mode, "100644" | "100755") {
        return Err(format!(
            "仓库资源必须使用普通文件，不能发布软链接或嵌套 Git 仓库：{path}"
        ));
    }
    Ok(())
}

fn validate_worktree_entry(root: &Path, path: &str) -> Result<(), String> {
    let mut entry = root.to_path_buf();
    for part in path.split('/').filter(|p| !p.is_empty()) {
        entry.push(part);
        match fs::symlink_metadata(&entry) {
            Ok(meta) => {
                if is_symlink_meta(&meta) {
                    return Err(format!(
                        "仓库资源必须使用普通文件，不能发布软链接或重解析点：{path}"
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.to_string()),
        }
    }
    validate_path(path)
}

fn check_blobs(root: &Path, objects: &BTreeMap<String, String>) -> Result<(), String> {
    if objects.is_empty() {
        return Ok(());
    }
    for (oid, path) in objects {
        let out = run_git(root, &["cat-file", "blob", oid], false, false, None)?;
        if SECRETS_RE.is_match(&out.stdout) {
            return Err(format!("待发布数据包含疑似凭证或私钥：{path}"));
        }
    }
    Ok(())
}

fn commit_objects(
    root: &Path,
    local: &str,
    remote: &str,
    inspect: bool,
) -> Result<BTreeMap<String, String>, String> {
    let mut objects = BTreeMap::new();
    for commit in commits_between(root, local, remote)? {
        let out = run_git(
            root,
            &[
                "diff-tree",
                "--root",
                "-r",
                "-m",
                "--no-abbrev",
                "--no-commit-id",
                "--no-renames",
                "--raw",
                "-z",
                &commit,
            ],
            false,
            false,
            None,
        )?;
        let entries: Vec<&[u8]> = out.stdout.split(|&b| b == 0).collect();
        let mut idx = 0;
        while idx + 1 < entries.len() && !entries[idx].is_empty() {
            let header_str = String::from_utf8_lossy(entries[idx]);
            let fields: Vec<&str> = header_str.split_whitespace().collect();
            let path = String::from_utf8_lossy(entries[idx + 1]).to_string();
            idx += 2;
            if !is_managed(&path) {
                return Err(
                    "待推送提交包含资源库之外的文件，请先通过 Git 单独完成程序代码的发布".into(),
                );
            }
            if inspect && fields.len() >= 4 && fields[1] != "000000" {
                validate_tree_entry(&path, fields[1])?;
                objects.insert(fields[3].to_string(), path);
            }
        }
    }
    Ok(objects)
}

pub fn status(root: &Path) -> serde_json::Value {
    let mut state = serde_json::json!({
        "branch": "",
        "remote": "",
        "upstream": "",
        "head": "",
        "ahead": 0,
        "behind": 0,
        "changes": [],
        "other_changes": 0,
        "can_push": false,
        "can_pull": false,
        "message": "",
    });
    if let Err(e) = require_repo(root) {
        state["message"] = serde_json::Value::String(e);
        return state;
    }

    let br = branch(root);
    let local = head(root);
    let remote = remote_url(root);
    let remote_tip = remote_head(root, &br);
    let all_changes = match changes(root) {
        Ok(c) => c,
        Err(e) => {
            state["message"] = serde_json::Value::String(e);
            return state;
        }
    };
    let managed: Vec<&ChangeTuple> = all_changes.iter().filter(|c| is_managed_change(c)).collect();
    let pullable = only_devices_dirty(root, &all_changes);
    let (ahead, behind) = counts(root, &local, &remote_tip).unwrap_or((0, 0));
    let other_changes = all_changes.len() - managed.len();
    let head_short: String = local.chars().take(7).collect();
    let upstream_ref = git_optional(
        root,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
    );

    let mut can_pull = !br.is_empty() && !remote.is_empty() && pullable && ahead == 0;
    if !br.is_empty() && !remote.is_empty() && pullable && remote_tip.is_empty() {
        can_pull = true;
    }
    let mut can_push = false;
    let message = if br.is_empty() || remote.is_empty() {
        "请切换至本地分支并配置 origin 远端".to_string()
    } else if other_changes > 0 {
        "工作区存在资源库之外的变更，请先通过 Git 处理".to_string()
    } else if behind > 0 {
        "远端包含新提交，请先拉取或解决分叉".to_string()
    } else {
        match ignored_payloads(root).and_then(|ign| {
            if let Some(first) = ign.first() {
                return Err(format!("资源文件被 Git 忽略，请检查忽略规则：{first}"));
            }
            commit_objects(root, &local, &remote_tip, false)?;
            Ok(())
        }) {
            Ok(()) => {
                can_push = !managed.is_empty() || ahead > 0;
                "本地状态已读取，远端状态以上次 fetch 为准".to_string()
            }
            Err(e) => e,
        }
    };

    let changes_json: Vec<serde_json::Value> = managed
        .iter()
        .map(|(st, p, _)| serde_json::json!({ "path": p, "status": st }))
        .collect();

    serde_json::json!({
        "branch": br,
        "remote": safe_url(&remote),
        "upstream": upstream_ref,
        "head": head_short,
        "ahead": ahead,
        "behind": behind,
        "changes": changes_json,
        "other_changes": other_changes,
        "can_push": can_push,
        "can_pull": can_pull,
        "message": message,
    })
}

fn require_branch_remote(root: &Path) -> Result<String, String> {
    require_repo(root)?;
    let br = branch(root);
    if br.is_empty() || remote_url(root).is_empty() {
        return Err("请切换至本地分支并配置 origin 远端".into());
    }
    Ok(br)
}

pub fn fetch(root: &Path) -> Result<serde_json::Value, String> {
    require_branch_remote(root)?;
    fetch_origin(root)?;
    Ok(status(root))
}

pub fn pull(root: &Path) -> Result<serde_json::Value, String> {
    let br = require_branch_remote(root)?;
    let cur_changes = changes(root)?;
    let devices_file = root.join(DEVICES_PATH);
    let mut saved_bytes: Option<Vec<u8>> = None;
    let mut local_devices: Option<BTreeMap<String, toml::Value>> = None;
    let mut head_devices: BTreeMap<String, toml::Value> = BTreeMap::new();
    let mut in_head = false;

    if !cur_changes.is_empty() {
        if !only_devices_dirty(root, &cur_changes) {
            return Err("工作区存在未提交的变更，请先处理后拉取".into());
        }
        let bytes = fs::read(&devices_file).map_err(|e| e.to_string())?;
        let Some(parsed) = parse_devices_bytes(&bytes) else {
            return Err("工作区存在未提交的变更，请先处理后拉取".into());
        };
        saved_bytes = Some(bytes);
        local_devices = Some(parsed);
        let head_cat = run_git(
            root,
            &["show", &format!("HEAD:{DEVICES_PATH}")],
            true,
            false,
            None,
        )?;
        if head_cat.status.success() {
            in_head = true;
            head_devices = parse_devices_bytes(&head_cat.stdout).unwrap_or_default();
        }
    }

    fetch_origin(root)?;
    let after_fetch_changes = changes(root)?;
    if br != branch(root)
        || (saved_bytes.is_none() && !after_fetch_changes.is_empty())
        || (saved_bytes.is_some()
            && (!only_devices_dirty(root, &after_fetch_changes)
                || fs::read(&devices_file).ok().as_ref() != saved_bytes.as_ref()))
    {
        return Err("拉取期间工作区已变化，请重新操作".into());
    }

    let tip = remote_head(root, &br);
    if tip.is_empty() {
        return Err(format!("origin 中不存在分支 {br}"));
    }

    if let (Some(saved), Some(local_devs)) = (saved_bytes, local_devices) {
        let merge_step = (|| -> Result<(), String> {
            if in_head {
                run_git(
                    root,
                    &["checkout", "HEAD", "--", DEVICES_PATH],
                    false,
                    false,
                    None,
                )?;
            } else {
                let _ = run_git(
                    root,
                    &["rm", "--cached", "-f", "--ignore-unmatch", "--", DEVICES_PATH],
                    true,
                    false,
                    None,
                );
                let _ = fs::remove_file(&devices_file);
            }
            if !changes(root)?.is_empty() {
                return Err("拉取期间工作区已变化，请重新操作".into());
            }
            run_git(root, &["merge", "--ff-only", &tip], false, false, None)?;
            Ok(())
        })();

        if let Err(e) = merge_step {
            if let Some(parent) = devices_file.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::write(&devices_file, &saved);
            return Err(e);
        }

        let pulled_devices = if devices_file.is_file() {
            fs::read(&devices_file)
                .ok()
                .and_then(|b| parse_devices_bytes(&b))
                .unwrap_or_default()
        } else {
            BTreeMap::new()
        };
        let mut merged_devices = pulled_devices.clone();
        for k in head_devices.keys() {
            if !local_devs.contains_key(k) && pulled_devices.get(k) == head_devices.get(k) {
                merged_devices.remove(k);
            }
        }
        for (k, v) in local_devs {
            if head_devices.get(&k) != Some(&v) {
                merged_devices.insert(k, v);
            }
        }
        if merged_devices != pulled_devices {
            write_devices_atomic(&devices_file, &merged_devices)?;
        }
    } else {
        run_git(root, &["merge", "--ff-only", &tip], false, false, None)?;
    }
    Ok(status(root))
}

fn staged_objects(root: &Path) -> Result<BTreeMap<String, String>, String> {
    let out = run_git(
        root,
        &["diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z"],
        false,
        false,
        None,
    )?;
    let raw: Vec<&[u8]> = out.stdout.split(|&b| b == 0).collect();
    let mut objects = BTreeMap::new();
    let mut idx = 0;
    while idx + 1 < raw.len() && !raw[idx].is_empty() {
        let header_str = String::from_utf8_lossy(raw[idx]);
        let fields: Vec<&str> = header_str.split_whitespace().collect();
        let path = String::from_utf8_lossy(raw[idx + 1]).to_string();
        idx += 2;
        if !is_managed(&path) {
            return Err("暂存区存在资源库之外的文件，请先通过 Git 处理".into());
        }
        if fields.len() >= 4 && fields[1] != "000000" {
            validate_tree_entry(&path, fields[1])?;
            objects.insert(fields[3].to_string(), path);
        }
    }
    Ok(objects)
}

pub fn publish(root: &Path, message: &str) -> Result<serde_json::Value, String> {
    let br = require_branch_remote(root)?;
    if message.trim().is_empty() || message.contains('\0') {
        return Err("请填写有效的提交说明".into());
    }
    let push_urls: Vec<String> = git_optional(root, &["remote", "get-url", "--push", "--all", "origin"])
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    if push_urls != vec![remote_url(root)] {
        return Err("origin 的读取与推送地址不同，无法验证待推送历史，请通过 Git 处理".into());
    }
    if changes(root)?.iter().any(|c| !is_managed_change(c)) {
        return Err("工作区存在资源库之外的变更，请先通过 Git 处理".into());
    }

    fetch_origin(root)?;
    let remote_tip = remote_head(root, &br);
    let local = head(root);
    if counts(root, &local, &remote_tip)?.1 > 0 {
        return Err("远端包含新提交，请先拉取或解决分叉".into());
    }
    let committed = commit_objects(root, &local, &remote_tip, true)?;
    check_blobs(root, &committed)?;

    let cur_changes = changes(root)?;
    if branch(root) != br || cur_changes.iter().any(|c| !is_managed_change(c)) {
        return Err("发布期间工作区已变化，请重新检查".into());
    }
    if cur_changes
        .iter()
        .any(|(ch, _, _)| ch.contains('U') || ch == "AA" || ch == "DD")
    {
        return Err("工作区存在合并冲突，请先解决".into());
    }
    let ignored = ignored_payloads(root)?;
    if let Some(first) = ignored.first() {
        return Err(format!("资源文件被 Git 忽略，请检查忽略规则：{first}"));
    }

    if !cur_changes.is_empty() {
        let mut unstaged = BTreeSet::new();
        let mut paths = BTreeSet::new();
        for (ch, path, old) in &cur_changes {
            validate_worktree_entry(root, path)?;
            if ch.chars().nth(1) != Some(' ') {
                unstaged.insert(path.clone());
            }
            paths.insert(path.clone());
            if let Some(o) = old {
                paths.insert(o.clone());
            }
        }
        if !unstaged.is_empty() {
            let mut nul_buf = Vec::new();
            for p in &unstaged {
                nul_buf.extend_from_slice(p.as_bytes());
                nul_buf.push(0);
            }
            run_git(
                root,
                &["add", "--all", "--pathspec-from-file=-", "--pathspec-file-nul"],
                false,
                false,
                Some(&nul_buf),
            )?;
        }
        let staged_objs = staged_objects(root)?;
        check_blobs(root, &staged_objs)?;
        let staged_diff = run_git(root, &["diff", "--cached", "--quiet"], true, false, None)?;
        match staged_diff.status.code() {
            Some(0) => {}
            Some(1) => {
                let mut nul_buf = Vec::new();
                for p in &paths {
                    nul_buf.extend_from_slice(p.as_bytes());
                    nul_buf.push(0);
                }
                run_git(
                    root,
                    &[
                        "commit",
                        "--only",
                        "-m",
                        message.trim(),
                        "--pathspec-from-file=-",
                        "--pathspec-file-nul",
                    ],
                    false,
                    false,
                    Some(&nul_buf),
                )?;
            }
            _ => return Err("无法检查 Git 暂存区".into()),
        }
    }

    let new_local = head(root);
    let to_push = commit_objects(root, &new_local, &remote_tip, true)?;
    check_blobs(root, &to_push)?;
    if branch(root) != br {
        return Err("发布期间分支已变化，请重新检查".into());
    }
    if !new_local.is_empty() && new_local != remote_tip {
        run_git(
            root,
            &[
                "push",
                "--no-follow-tags",
                "--recurse-submodules=no",
                "origin",
                &format!("{new_local}:refs/heads/{br}"),
            ],
            false,
            true,
            None,
        )?;
        let cached = remote_head(root, &br);
        if cached == remote_tip && cached != new_local {
            let _ = run_git(
                root,
                &[
                    "update-ref",
                    &format!("refs/remotes/origin/{br}"),
                    &new_local,
                    &cached,
                ],
                true,
                false,
                None,
            );
        }
        if !remote_head(root, &br).is_empty() {
            let _ = run_git(
                root,
                &["branch", "--set-upstream-to", &format!("origin/{br}"), "--", &br],
                true,
                false,
                None,
            );
        }
    }
    let _ = MANAGED;
    Ok(status(root))
}
