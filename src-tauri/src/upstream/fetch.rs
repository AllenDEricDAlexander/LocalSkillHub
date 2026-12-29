use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;
use unicode_normalization::UnicodeNormalization;
use url::Url;
use zip::ZipArchive;

use crate::catalog::{is_reserved_windows_name, is_symlink_meta};

const GITHUB_URL: &str = "https://github.com";
const GITHUB_ARCHIVES: &str = "https://codeload.github.com";
const SKILLHUB_URL: &str = "https://api.skillhub.cn";

const ALLOWED_HOSTS: &[&str] = &[
    "github.com",
    "codeload.github.com",
    "api.skillhub.cn",
    "skillhub-1388575217.cos.accelerate.myqcloud.com",
    "skillhub-1388575217.cos.ap-guangzhou.myqcloud.com",
];

static IDENTIFIER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$").unwrap());
static VERSION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$").unwrap());
/// Supports both Git SHA-1 (40 hex chars) and Git SHA-256 (64 hex chars) object formats.
static COMMIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$").unwrap());
static HEX_OID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[a-f0-9]{40}|[a-f0-9]{64})$").unwrap());
static REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9_./-]{0,255}$").unwrap());
static UNPORTABLE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"[<>:"\\|?*\x00-\x1f\x7f]"#).unwrap());

const MAX_ARCHIVE: u64 = 256 * 1024 * 1024;
const MAX_TREE: u64 = 512 * 1024 * 1024;
const MAX_FILE: u64 = 100 * 1024 * 1024;
const MAX_ENTRIES: usize = 100_000;
const MAX_METADATA: u64 = 16 * 1024 * 1024;
const CHUNK_SIZE: usize = 64 * 1024;

pub fn validate_url(raw: &str) -> Result<Url, String> {
    let parsed =
        Url::parse(raw).map_err(|_| "上游请求仅允许 GitHub 和 SkillHub 的官方 HTTPS 地址".to_string())?;
    let host_ok = parsed
        .host_str()
        .is_some_and(|h| ALLOWED_HOSTS.contains(&h));
    let valid = parsed.scheme() == "https"
        && host_ok
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && matches!(parsed.port(), None | Some(443))
        && parsed.fragment().is_none();
    if !valid {
        return Err("上游请求仅允许 GitHub 和 SkillHub 的官方 HTTPS 地址".into());
    }
    Ok(parsed)
}

fn read_response<W: Write>(raw_url: &str, target: &mut W, limit: u64, accept: &str) -> Result<(), String> {
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(Duration::from_secs(20))
        .timeout_read(Duration::from_secs(45))
        .user_agent("LocalSkillHub/1.0")
        .build();

    let mut current = validate_url(raw_url)?;
    let mut hops = 0usize;
    let resp = loop {
        match agent
            .get(current.as_str())
            .set("Accept", accept)
            .call()
        {
            Ok(r) => {
                let status = r.status();
                if matches!(status, 301 | 302 | 303 | 307 | 308) {
                    hops += 1;
                    if hops > 10 {
                        return Err("上游重定向次数过多".into());
                    }
                    let loc = r
                        .header("Location")
                        .ok_or_else(|| "上游返回无效重定向".to_string())?;
                    let next = current
                        .join(loc)
                        .map_err(|_| "上游请求仅允许 GitHub 和 SkillHub 的官方 HTTPS 地址".to_string())?;
                    current = validate_url(next.as_str())?;
                    continue;
                }
                break r;
            }
            Err(ureq::Error::Status(code, _)) => {
                return Err(format!(
                    "获取上游资源失败，HTTP {code}（请检查仓库、版本和访问权限）"
                ));
            }
            Err(ureq::Error::Transport(_)) => {
                return Err("无法连接上游，请检查网络后重试".into());
            }
        }
    };

    validate_url(resp.get_url())?;
    if let Some(cl) = resp.header("Content-Length") {
        if let Ok(declared) = cl.parse::<u64>() {
            if declared > limit {
                return Err("上游响应超过下载大小限制".into());
            }
        }
    }
    let mut reader = resp.into_reader();
    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut total: u64 = 0;
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|_| "无法连接上游，请检查网络后重试".to_string())?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > limit {
            return Err("上游响应超过下载大小限制".into());
        }
        target.write_all(&buf[..n]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn read_bytes(url: &str, accept: &str) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    read_response(url, &mut buf, MAX_METADATA, accept)?;
    Ok(buf)
}

fn is_valid_ident(value: &str) -> bool {
    let stem = value.split('.').next().unwrap_or("").to_uppercase();
    IDENTIFIER_RE.is_match(value) && !value.ends_with('.') && !is_reserved_windows_name(&stem)
}

pub fn check_github_repo(repo: &str) -> Result<(&str, &str), String> {
    let parts: Vec<&str> = repo.split('/').collect();
    if parts.len() != 2
        || !parts.iter().all(|p| is_valid_ident(p))
        || parts[1].to_ascii_lowercase().ends_with(".git")
    {
        return Err("GitHub 来源请填写 owner/repo 格式的仓库标识".into());
    }
    Ok((parts[0], parts[1]))
}

pub fn check_skillhub_repo(repo: &str) -> Result<(&str, &str), String> {
    let parts: Vec<&str> = repo.split('/').collect();
    if parts.len() == 1 && is_valid_ident(parts[0]) {
        return Ok(("", parts[0]));
    }
    if parts.len() == 2
        && parts[0].starts_with('@')
        && is_valid_ident(&parts[0][1..])
        && is_valid_ident(parts[1])
    {
        return Ok((&parts[0][1..], parts[1]));
    }
    Err("SkillHub 来源请填写 slug 或 @namespace/slug 格式的技能标识".into())
}

pub fn check_github_ref(git_ref: &str) -> Result<(), String> {
    if !git_ref.is_empty()
        && (!REF_RE.is_match(git_ref)
            || git_ref
                .split('/')
                .any(|p| p.is_empty() || p == "." || p == ".." || p.ends_with(".lock"))
            || git_ref.contains("..")
            || git_ref.ends_with('.'))
    {
        return Err("GitHub 分支、标签或提交号无效".into());
    }
    Ok(())
}

fn check_skillhub_version(ver: &str) -> Result<String, String> {
    if !VERSION_RE.is_match(ver) || ver.contains("..") {
        return Err("SkillHub 版本号无效".into());
    }
    Ok(ver.to_string())
}

/// Parse smart-HTTP git-upload-pack v0 ref advertisement (supports both 40-char SHA-1 and 64-char SHA-256).
pub fn parse_git_refs(data: &[u8]) -> Result<HashMap<String, String>, String> {
    let mut refs = HashMap::new();
    let mut offset = 0usize;
    while offset < data.len() {
        if offset + 4 > data.len() {
            return Err("GitHub 返回不完整的版本信息".into());
        }
        let hex_str = std::str::from_utf8(&data[offset..offset + 4])
            .map_err(|_| "GitHub 返回无法识别的版本信息".to_string())?;
        let length = usize::from_str_radix(hex_str, 16)
            .map_err(|_| "GitHub 返回无法识别的版本信息".to_string())?;
        offset += 4;
        if length == 0 {
            continue;
        }
        if length < 4 || offset + length - 4 > data.len() {
            return Err("GitHub 返回无效的版本信息".into());
        }
        let payload = &data[offset..offset + length - 4];
        offset += length - 4;
        let before_nul = payload.split(|&b| b == 0).next().unwrap_or(payload);
        let trimmed = before_nul.strip_suffix(b"\n").unwrap_or(before_nul);
        if let Ok(line) = std::str::from_utf8(trimmed) {
            if let Some((sha, name)) = line.split_once(' ') {
                if HEX_OID_RE.is_match(sha) && !name.is_empty() {
                    refs.insert(name.to_string(), sha.to_string());
                }
            }
        }
    }
    Ok(refs)
}

fn is_zero_oid(rev: &str) -> bool {
    !rev.is_empty() && rev.bytes().all(|b| b == b'0')
}

fn github_latest(repo: &str, git_ref: &str) -> Result<String, String> {
    let (owner, name) = check_github_repo(repo)?;
    check_github_ref(git_ref)?;
    if COMMIT_RE.is_match(git_ref) {
        let lowered = git_ref.to_ascii_lowercase();
        if is_zero_oid(&lowered) {
            return Err("GitHub 分支、标签或提交号无效".into());
        }
        return Ok(lowered);
    }
    let url = format!("{GITHUB_URL}/{owner}/{name}.git/info/refs?service=git-upload-pack");
    let raw = read_bytes(&url, "application/x-git-upload-pack-advertisement")?;
    let refs = parse_git_refs(&raw)?;
    let revision = if git_ref.is_empty() || git_ref == "HEAD" {
        refs.get("HEAD").cloned()
    } else if git_ref.starts_with("refs/tags/") {
        refs.get(&format!("{git_ref}^{{}}"))
            .or_else(|| refs.get(git_ref))
            .cloned()
    } else if git_ref.starts_with("refs/heads/") {
        refs.get(git_ref).cloned()
    } else {
        let candidates = [
            format!("refs/heads/{git_ref}"),
            format!("refs/tags/{git_ref}^{{}}"),
            format!("refs/tags/{git_ref}"),
        ];
        candidates.iter().find_map(|k| refs.get(k).cloned())
    };
    let Some(rev) = revision.filter(|r| !is_zero_oid(r)) else {
        return Err("GitHub 仓库中找不到指定的分支或标签".into());
    };
    Ok(rev)
}

fn skillhub_latest(repo: &str, git_ref: &str) -> Result<String, String> {
    let (namespace, slug) = check_skillhub_repo(repo)?;
    if !git_ref.is_empty() {
        return check_skillhub_version(git_ref);
    }
    let url = if !namespace.is_empty() {
        let coord = format!("@{namespace}/{slug}");
        let encoded = utf8_percent_encode(&coord, NON_ALPHANUMERIC);
        format!("{SKILLHUB_URL}/api/v1/skills/resolve?coordinate={encoded}")
    } else {
        let encoded = utf8_percent_encode(slug, NON_ALPHANUMERIC);
        format!("{SKILLHUB_URL}/api/v1/skills/{encoded}")
    };
    let bytes = read_bytes(&url, "application/json")?;
    let payload: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|_| "SkillHub 未返回有效的最新版本信息".to_string())?;
    let ver = payload
        .get("latestVersion")
        .and_then(|v| v.get("version"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| "SkillHub 未返回有效的最新版本信息".to_string())?;
    check_skillhub_version(ver)
}

pub fn latest(provider: &str, repo: &str, git_ref: &str) -> Result<String, String> {
    match provider {
        "github" => github_latest(repo, git_ref),
        "skillhub" => skillhub_latest(repo, git_ref),
        _ => Err("仅支持 GitHub 和 SkillHub 上游来源".into()),
    }
}

fn split_archive_parts(mut name: &str, archive: bool) -> Result<Vec<String>, String> {
    if archive && name.ends_with('/') {
        name = &name[..name.len() - 1];
    }
    let parts: Vec<&str> = name.split('/').collect();
    if parts
        .iter()
        .any(|p| p.is_empty() || *p == "." || *p == ".." || p.contains('\0') || p.contains('\\'))
    {
        return Err("上游包含不安全的路径".into());
    }
    Ok(parts.into_iter().map(String::from).collect())
}

fn check_portable_parts(parts: &[String]) -> Result<(), String> {
    for part in parts {
        let stem = part.split('.').next().unwrap_or("").to_uppercase();
        if UNPORTABLE_RE.is_match(part)
            || part.ends_with(' ')
            || part.ends_with('.')
            || is_reserved_windows_name(&stem)
            || part.eq_ignore_ascii_case(".git")
        {
            return Err("上游包含非跨平台安全的文件名或 Git 内部目录".into());
        }
    }
    Ok(())
}

fn parse_selected_paths(paths: Option<&[String]>) -> Result<Vec<Vec<String>>, String> {
    let Some(list) = paths else {
        return Ok(Vec::new());
    };
    let mut out = Vec::with_capacity(list.len());
    for p in list {
        let parts = if p.is_empty() || p == "." {
            Vec::new()
        } else {
            split_archive_parts(p, false)?
        };
        check_portable_parts(&parts)?;
        out.push(parts);
    }
    Ok(out)
}

fn check_destination(destination: &Path) -> Result<(), String> {
    if !destination.is_absolute() || crate::catalog::has_parent_dir_component(destination) {
        return Err("上游快照目标必须使用有效的绝对路径".into());
    }
    let mut ancestors: Vec<&Path> = destination.ancestors().collect();
    ancestors.reverse();
    for part in ancestors {
        if let Ok(meta) = fs::symlink_metadata(part) {
            if is_symlink_meta(&meta) || !meta.is_dir() {
                return Err("上游快照目标不能通过链接或非目录路径写入".into());
            }
        }
    }
    if destination.exists() {
        if let Ok(mut rd) = fs::read_dir(destination) {
            if rd.next().is_some() {
                return Err("上游快照目标目录必须为空".into());
            }
        }
    }
    Ok(())
}

fn extract_archive(
    file: File,
    destination: &Path,
    provider: &str,
    paths: Option<&[String]>,
) -> Result<(), String> {
    let mut zip =
        ZipArchive::new(file).map_err(|_| "上游压缩包无法完整解压，请检查资源".to_string())?;
    let len = zip.len();
    if len == 0 || len > MAX_ENTRIES {
        return Err("上游压缩包为空或包含过多文件".into());
    }

    struct RawItem {
        index: usize,
        original: Vec<String>,
        is_dir: bool,
        unix_mode: Option<u32>,
        size: u64,
        compressed_size: u64,
    }
    let mut items = Vec::with_capacity(len);
    let mut top = HashSet::new();
    for i in 0..len {
        let entry = zip
            .by_index_raw(i)
            .map_err(|_| "上游压缩包无法完整解压，请检查资源".to_string())?;
        let orig = split_archive_parts(entry.name(), true)?;
        top.insert(orig[0].clone());
        items.push(RawItem {
            index: i,
            original: orig,
            is_dir: entry.is_dir(),
            unix_mode: entry.unix_mode(),
            size: entry.size(),
            compressed_size: entry.compressed_size(),
        });
    }

    let mut wrapper = String::new();
    if provider == "github" {
        if top.len() != 1 || items.iter().any(|it| it.original.len() == 1 && !it.is_dir) {
            return Err("GitHub 压缩包结构无效".into());
        }
        wrapper = top.into_iter().next().unwrap();
    } else if top.len() == 1
        && items
            .iter()
            .any(|it| it.original.len() == 2 && it.original[1] == "SKILL.md")
    {
        wrapper = top.into_iter().next().unwrap();
    }

    let has_desired = paths.is_some();
    let desired = parse_selected_paths(paths)?;
    let mut seen: HashMap<Vec<String>, (Vec<String>, bool)> = HashMap::new();
    let mut explicit: HashSet<Vec<String>> = HashSet::new();
    let mut selected: Vec<(usize, Vec<String>, bool, u32)> = Vec::new();
    let mut total: u64 = 0;

    for item in items {
        let parts: Vec<String> = if !wrapper.is_empty() {
            item.original[1..].to_vec()
        } else {
            item.original
        };
        if parts.is_empty() {
            if !item.is_dir {
                return Err("上游压缩包顶层结构无效".into());
            }
            continue;
        }
        if has_desired && !desired.is_empty() {
            let matched = desired
                .iter()
                .any(|d| parts.len() >= d.len() && parts[..d.len()] == d[..]);
            if !matched {
                continue;
            }
        }
        check_portable_parts(&parts)?;
        if let Some(um) = item.unix_mode {
            let fmt = um & 0o170000;
            if !matches!(fmt, 0 | 0o100000 | 0o040000) || (fmt == 0o040000 && !item.is_dir) {
                return Err("上游压缩包包含符号链接或特殊文件".into());
            }
        }
        for count in 1..=parts.len() {
            let exact = parts[..count].to_vec();
            let folded: Vec<String> = exact
                .iter()
                .map(|p| p.nfc().collect::<String>().to_lowercase())
                .collect();
            let is_d = count < parts.len() || item.is_dir;
            if let Some(prev) = seen.get(&folded) {
                if prev != &(exact.clone(), is_d) {
                    return Err("上游压缩包存在路径冲突或文件名大小写冲突".into());
                }
            }
            seen.insert(folded, (exact, is_d));
        }
        if !explicit.insert(parts.clone()) {
            return Err("上游压缩包重复包含同一路径".into());
        }
        if !item.is_dir {
            total += item.size;
            if item.size > MAX_FILE
                || total > MAX_TREE
                || (item.size > 2 * 1024 * 1024
                    && item.size > 1000 * item.compressed_size.max(1))
            {
                return Err("上游压缩包解压大小或压缩比超过限制".into());
            }
        }
        let exec_mode = if item.unix_mode.unwrap_or(0) & 0o111 != 0 {
            0o755
        } else {
            0o644
        };
        selected.push((item.index, parts, item.is_dir, exec_mode));
    }

    if selected.is_empty() && (!has_desired || desired.is_empty()) {
        return Err("上游快照没有有效内容".into());
    }

    for (idx, parts, is_dir, mode) in selected {
        let mut target = destination.to_path_buf();
        for p in &parts {
            target.push(p);
        }
        if is_dir {
            fs::create_dir_all(&target)
                .map_err(|_| "上游压缩包无法完整解压，请检查资源".to_string())?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|_| "上游压缩包无法完整解压，请检查资源".to_string())?;
        }
        let mut entry = zip
            .by_index(idx)
            .map_err(|_| "上游压缩包无法完整解压，请检查资源".to_string())?;
        let mut out = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|_| "上游压缩包无法完整解压，请检查资源".to_string())?;
        io::copy(&mut entry, &mut out)
            .map_err(|_| "上游压缩包无法完整解压，请检查资源".to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&target, fs::Permissions::from_mode(mode));
        }
        #[cfg(not(unix))]
        let _ = mode;
    }
    Ok(())
}

pub fn fetch(
    provider: &str,
    repo: &str,
    git_ref: &str,
    destination: &Path,
    paths: Option<&[String]>,
) -> Result<String, String> {
    let destination = crate::catalog::absolute_path(destination);
    check_destination(&destination)?;
    parse_selected_paths(paths)?;
    let revision = latest(provider, repo, git_ref)?;
    let url = if provider == "github" {
        let (owner, name) = check_github_repo(repo)?;
        format!("{GITHUB_ARCHIVES}/{owner}/{name}/zip/{revision}")
    } else {
        let (namespace, slug) = check_skillhub_repo(repo)?;
        let slug_enc = utf8_percent_encode(slug, NON_ALPHANUMERIC);
        let ver_enc = utf8_percent_encode(&revision, NON_ALPHANUMERIC);
        if !namespace.is_empty() {
            let ns_enc = utf8_percent_encode(namespace, NON_ALPHANUMERIC);
            format!(
                "{SKILLHUB_URL}/api/v1/download?slug={slug_enc}&version={ver_enc}&namespace={ns_enc}"
            )
        } else {
            format!("{SKILLHUB_URL}/api/v1/download?slug={slug_enc}&version={ver_enc}")
        }
    };

    let parent = destination
        .parent()
        .ok_or_else(|| "缺少快照目标父目录".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = tempfile::Builder::new()
        .prefix(".upstream-fetch-")
        .tempdir_in(parent)
        .map_err(|e| e.to_string())?;
    let staging = tmp.path().join("contents");
    fs::create_dir(&staging).map_err(|e| e.to_string())?;
    let archive_path = tmp.path().join("archive.zip");
    let mut archive_file = File::options()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&archive_path)
        .map_err(|e| e.to_string())?;
    read_response(
        &url,
        &mut archive_file,
        MAX_ARCHIVE,
        "application/zip, application/octet-stream",
    )?;
    archive_file
        .seek(SeekFrom::Start(0))
        .map_err(|e| e.to_string())?;
    extract_archive(archive_file, &staging, provider, paths)?;

    check_destination(&destination)?;
    let existed = destination.exists();
    if existed {
        fs::remove_dir(&destination).map_err(|e| e.to_string())?;
    }
    if let Err(_e) = fs::rename(&staging, &destination) {
        if existed && !destination.exists() {
            let _ = fs::create_dir(&destination);
        }
        return Err("上游快照写入失败，请检查目录权限".into());
    }
    Ok(revision)
}
