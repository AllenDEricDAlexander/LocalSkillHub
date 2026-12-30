use chrono::{DateTime, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map as JsonMap, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::UNIX_EPOCH;
use uuid::Uuid;

use crate::catalog::{self, check_slug, is_link, is_symlink_meta};
use crate::config::tool_profiles::{is_valid_tool, label, TOOLS};
use crate::config::{check_project_id, write_toml_table, TargetInfo};
use crate::ops::Hub;

pub const MCP_SECRETS_FILE: &str = "mcp-secrets.toml";
const MCP_STATE_FILE: &str = "mcp-state.json";
const MCP_BACKUPS_DIR: &str = "mcp-backups";

static SECRET_VALUE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-(?:proj-|svcacct-|ant-)?[A-Za-z0-9_-]{24,}|Bearer\s+[A-Za-z0-9._-]{16,}",
    )
    .unwrap()
});

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServer {
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// "stdio" | "http" | "sse"
    pub transport: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub secret_env: Vec<String>,
    #[serde(default)]
    pub secret_headers: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServerView {
    #[serde(flatten)]
    pub server: McpServer,
    pub secret_env_status: BTreeMap<String, bool>,
    pub secret_header_status: BTreeMap<String, bool>,
    pub missing_secrets: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct McpSecretsStore {
    #[serde(default)]
    pub servers: BTreeMap<String, McpServerSecrets>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct McpServerSecrets {
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct McpManagedState {
    #[serde(default)]
    targets: BTreeMap<String, BTreeMap<String, Vec<String>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpSaveInput {
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub transport: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub secret_env: Vec<String>,
    #[serde(default)]
    pub secret_headers: Vec<String>,
    #[serde(default)]
    pub secret_env_values: BTreeMap<String, String>,
    #[serde(default)]
    pub secret_header_values: BTreeMap<String, String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpDiscoveredItem {
    pub source_tool: String,
    pub source_tool_name: String,
    pub config_path: String,
    pub name: String,
    pub suggested_slug: String,
    pub transport: String,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub url: String,
    pub env_keys: Vec<String>,
    pub header_keys: Vec<String>,
    pub secret_keys: Vec<String>,
    pub already_managed: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct McpImportSelection {
    pub source_tool: String,
    pub name: String,
    #[serde(default)]
    pub slug: Option<String>,
}

#[derive(Debug, Clone)]
struct RawParsedServer {
    name: String,
    transport: String,
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
    url: String,
    env: BTreeMap<String, String>,
    headers: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConfigFormat {
    JsonMcpServers,
    JsonGeminiMcpServers,
    JsonOpenCodeMcp,
    TomlCodexMcpServers,
    YamlHermesMcpServers,
}

fn is_env_placeholder(val: &str) -> bool {
    let t = val.trim();
    (t.starts_with("${") && t.ends_with('}'))
        || (t.starts_with('$') && t.len() > 1 && t[1..].chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
}

fn looks_like_secret(key: &str, val: &str) -> bool {
    let trimmed = val.trim();
    if trimmed.is_empty() || is_env_placeholder(trimmed) {
        return false;
    }
    if SECRET_VALUE_RE.is_match(trimmed) {
        return true;
    }
    let upper = key.to_ascii_uppercase();
    [
        "TOKEN",
        "SECRET",
        "PASSWORD",
        "PASSWD",
        "API_KEY",
        "APIKEY",
        "ACCESS_KEY",
        "PRIVATE_KEY",
        "AUTHORIZATION",
        "CREDENTIAL",
        "BEARER",
        "COOKIE",
    ]
    .iter()
    .any(|kw| upper.contains(kw))
}

fn slugify(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches(|c: char| c == '-' || c == '.').to_string();
    if trimmed.is_empty() {
        "mcp-server".into()
    } else if trimmed.len() > 64 {
        trimmed[..64].trim_end_matches('.').to_string()
    } else {
        trimmed
    }
}

fn atomic_write_bytes(path: &Path, bytes: &[u8], secret_perms: bool) -> Result<(), String> {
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
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if secret_perms {
                let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
            } else if let Ok(meta) = fs::metadata(path) {
                let _ = fs::set_permissions(&tmp, meta.permissions());
            }
        }
        #[cfg(not(unix))]
        {
            let _ = secret_perms;
        }
        f.write_all(bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}

pub fn load_secrets(local_dir: &Path) -> McpSecretsStore {
    let p = local_dir.join(MCP_SECRETS_FILE);
    if is_link(&p) || !p.is_file() {
        return McpSecretsStore::default();
    }
    fs::read_to_string(&p)
        .ok()
        .and_then(|s| toml::from_str::<McpSecretsStore>(&s).ok())
        .unwrap_or_default()
}

pub fn save_secrets(local_dir: &Path, store: &McpSecretsStore) -> Result<(), String> {
    if is_link(local_dir) {
        return Err("拒绝写入符号链接 .local 目录".into());
    }
    if !local_dir.exists() {
        fs::create_dir_all(local_dir).map_err(|e| e.to_string())?;
    }
    let text = toml::to_string_pretty(store).map_err(|e| e.to_string())?;
    atomic_write_bytes(&local_dir.join(MCP_SECRETS_FILE), text.as_bytes(), true)
}

fn load_managed_state(local_dir: &Path) -> McpManagedState {
    let p = local_dir.join(MCP_STATE_FILE);
    if is_link(&p) || !p.is_file() {
        return McpManagedState::default();
    }
    fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str::<McpManagedState>(&s).ok())
        .unwrap_or_default()
}

fn save_managed_state(local_dir: &Path, state: &McpManagedState) -> Result<(), String> {
    let text = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    atomic_write_bytes(
        &local_dir.join(MCP_STATE_FILE),
        format!("{text}\n").as_bytes(),
        false,
    )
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

pub fn list_servers(root: &Path) -> Result<Vec<McpServer>, String> {
    let base = catalog::repo_path(root, &["library", "mcp"])?;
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
        let slug = check_slug(&name)?;
        slugs.push(slug);
    }
    slugs.sort();

    let mut out = Vec::with_capacity(slugs.len());
    for slug in slugs {
        let file = catalog::repo_path(root, &["library", "mcp", &slug, "mcp.toml"])?;
        catalog::require_file(&file)?;
        let raw = fs::read_to_string(&file).map_err(|e| e.to_string())?;
        let mut srv: McpServer =
            toml::from_str(&raw).map_err(|e| format!("mcp/{slug}/mcp.toml: {e}"))?;
        srv.slug = slug;
        if srv.updated_at.is_empty() {
            srv.updated_at = format_mtime(&file);
        }
        out.push(srv);
    }
    if let Ok(ord) = crate::config::order::read_order(root) {
        ord.sort_by_slug(&mut out, &ord.mcp, |s| s.slug.as_str());
    }
    Ok(out)
}

pub fn count_servers(root: &Path) -> usize {
    list_servers(root).map(|v| v.len()).unwrap_or(0)
}

fn build_server_view(srv: McpServer, secrets: &McpSecretsStore) -> McpServerView {
    let sec = secrets.servers.get(&srv.slug);
    let mut env_status = BTreeMap::new();
    let mut header_status = BTreeMap::new();
    let mut missing = Vec::new();
    for k in &srv.secret_env {
        let ok = sec
            .and_then(|s| s.env.get(k))
            .is_some_and(|v| !v.trim().is_empty())
            || std::env::var(k).ok().is_some_and(|v| !v.trim().is_empty());
        env_status.insert(k.clone(), ok);
        if !ok {
            missing.push(format!("env:{k}"));
        }
    }
    for k in &srv.secret_headers {
        let ok = sec
            .and_then(|s| s.headers.get(k))
            .is_some_and(|v| !v.trim().is_empty());
        header_status.insert(k.clone(), ok);
        if !ok {
            missing.push(format!("header:{k}"));
        }
    }
    McpServerView {
        server: srv,
        secret_env_status: env_status,
        secret_header_status: header_status,
        missing_secrets: missing,
    }
}

fn assignments_file(root: &Path) -> Result<PathBuf, String> {
    catalog::repo_path(root, &["targets", "mcp.toml"])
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
    let val: toml::Value = toml::from_str(&raw).map_err(|e| format!("targets/mcp.toml: {e}"))?;
    let tbl = val
        .as_table()
        .ok_or_else(|| "targets/mcp.toml 格式无效".to_string())?;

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

fn tool_config_spec(
    target: &TargetInfo,
    tool: &str,
    homes: &BTreeMap<String, PathBuf>,
    user_home: &Path,
) -> (Option<PathBuf>, String, ConfigFormat, Vec<PathBuf>) {
    let is_global = target.id == "global";
    if is_global {
        let Some(th) = homes.get(tool) else {
            return (
                None,
                format!("<未配置 {tool} 全局目录>"),
                ConfigFormat::JsonMcpServers,
                Vec::new(),
            );
        };
        let (primary, fmt, extra_scans) = match tool {
            "claude" => {
                // Claude Code stores user-scope mcpServers in ~/.claude.json (parent of ~/.claude)
                let base = th.parent().unwrap_or(user_home);
                let p = base.join(".claude.json");
                (p, ConfigFormat::JsonMcpServers, vec![th.join("mcp.json")])
            }
            "codex" => (th.join("config.toml"), ConfigFormat::TomlCodexMcpServers, Vec::new()),
            "gemini" => (th.join("settings.json"), ConfigFormat::JsonGeminiMcpServers, Vec::new()),
            "agy" => (th.join("mcp_config.json"), ConfigFormat::JsonMcpServers, Vec::new()),
            "opencode" => (th.join("opencode.json"), ConfigFormat::JsonOpenCodeMcp, Vec::new()),
            "copilot" => (th.join("mcp-config.json"), ConfigFormat::JsonMcpServers, Vec::new()),
            "hermes" => (th.join("config.yaml"), ConfigFormat::YamlHermesMcpServers, Vec::new()),
            "grok" => (
                th.join("mcp.json"),
                ConfigFormat::JsonMcpServers,
                vec![th.join("user-settings.json")],
            ),
            "workbuddy" => (
                th.join("mcp.json"),
                ConfigFormat::JsonMcpServers,
                vec![user_home.join(".codebuddy").join("mcp.json")],
            ),
            _ => (th.join("mcp.json"), ConfigFormat::JsonMcpServers, Vec::new()),
        };
        let disp = primary.to_string_lossy().to_string();
        return (Some(primary), disp, fmt, extra_scans);
    }

    let (rel, fmt) = match tool {
        "claude" => (".mcp.json", ConfigFormat::JsonMcpServers),
        "codex" => (".codex/config.toml", ConfigFormat::TomlCodexMcpServers),
        "gemini" => (".gemini/settings.json", ConfigFormat::JsonGeminiMcpServers),
        "agy" => (".agents/mcp_config.json", ConfigFormat::JsonMcpServers),
        "opencode" => ("opencode.json", ConfigFormat::JsonOpenCodeMcp),
        "copilot" => (".copilot/mcp-config.json", ConfigFormat::JsonMcpServers),
        "grok" => (".grok/mcp.json", ConfigFormat::JsonMcpServers),
        "openclaw" => (".openclaw/mcp.json", ConfigFormat::JsonMcpServers),
        "hermes" => (".hermes/mcp.json", ConfigFormat::JsonMcpServers),
        "pi" => (".pi/mcp.json", ConfigFormat::JsonMcpServers),
        "omp" => (".omp/mcp.json", ConfigFormat::JsonMcpServers),
        "minimax" => (".minimax/mcp.json", ConfigFormat::JsonMcpServers),
        "kimi" => (".kimi/mcp.json", ConfigFormat::JsonMcpServers),
        "deepseek" => (".dsh/mcp.json", ConfigFormat::JsonMcpServers),
        "workbuddy" => (".codebuddy/mcp.json", ConfigFormat::JsonMcpServers),
        _ => (".mcp.json", ConfigFormat::JsonMcpServers),
    };

    if let Some(ref raw_proj) = target.path {
        let trimmed = raw_proj.trim();
        if !trimmed.is_empty() {
            let full = rel
                .split('/')
                .fold(PathBuf::from(trimmed), |acc, part| acc.join(part));
            let disp = full.to_string_lossy().to_string();
            return (Some(full), disp, fmt, Vec::new());
        }
    }
    (None, format!("<项目未绑定本机目录>/{rel}"), fmt, Vec::new())
}

fn parse_json_str_map(val: Option<&Value>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    if let Some(obj) = val.and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                out.insert(k.clone(), s.to_string());
            }
        }
    }
    out
}

fn parse_servers_from_file(path: &Path, fmt: ConfigFormat) -> Result<Vec<RawParsedServer>, String> {
    if !path.is_file() || is_link(path) {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }

    match fmt {
        ConfigFormat::JsonMcpServers | ConfigFormat::JsonGeminiMcpServers => {
            let root: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            let Some(servers) = root.get("mcpServers").and_then(Value::as_object) else {
                return Ok(Vec::new());
            };
            let mut list = Vec::new();
            for (name, entry) in servers {
                let Some(obj) = entry.as_object() else {
                    continue;
                };
                let http_url = obj.get("httpUrl").and_then(Value::as_str).unwrap_or("");
                let raw_url = obj.get("url").and_then(Value::as_str).unwrap_or("");
                let raw_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
                let cmd = obj.get("command").and_then(Value::as_str).unwrap_or("").to_string();
                let args: Vec<String> = obj
                    .get("args")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                let cwd = obj
                    .get("cwd")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(String::from);
                let env = parse_json_str_map(obj.get("env"));
                let headers = parse_json_str_map(obj.get("headers"));

                let (transport, url) = if !http_url.is_empty() {
                    ("http".to_string(), http_url.to_string())
                } else if !raw_url.is_empty() {
                    let tp = if raw_type == "sse"
                        || (fmt == ConfigFormat::JsonGeminiMcpServers && http_url.is_empty())
                        || raw_url.ends_with("/sse")
                    {
                        "sse"
                    } else {
                        "http"
                    };
                    (tp.to_string(), raw_url.to_string())
                } else {
                    ("stdio".to_string(), String::new())
                };
                if transport == "stdio" && cmd.trim().is_empty() {
                    continue;
                }
                list.push(RawParsedServer {
                    name: name.clone(),
                    transport,
                    command: cmd,
                    args,
                    cwd,
                    url,
                    env,
                    headers,
                });
            }
            Ok(list)
        }
        ConfigFormat::JsonOpenCodeMcp => {
            let root: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            let mut list = Vec::new();
            if let Some(mcp_obj) = root.get("mcp").and_then(Value::as_object) {
                for (name, entry) in mcp_obj {
                    let Some(obj) = entry.as_object() else {
                        continue;
                    };
                    let tp = obj.get("type").and_then(Value::as_str).unwrap_or("");
                    if tp == "remote" || obj.get("url").is_some() {
                        let url = obj.get("url").and_then(Value::as_str).unwrap_or("").to_string();
                        if url.is_empty() {
                            continue;
                        }
                        list.push(RawParsedServer {
                            name: name.clone(),
                            transport: "http".into(),
                            command: String::new(),
                            args: Vec::new(),
                            cwd: None,
                            url,
                            env: BTreeMap::new(),
                            headers: parse_json_str_map(obj.get("headers")),
                        });
                    } else if let Some(cmd_arr) = obj.get("command").and_then(Value::as_array) {
                        let parts: Vec<String> = cmd_arr
                            .iter()
                            .filter_map(|v| v.as_str().map(String::from))
                            .collect();
                        if let Some((first, rest)) = parts.split_first() {
                            list.push(RawParsedServer {
                                name: name.clone(),
                                transport: "stdio".into(),
                                command: first.clone(),
                                args: rest.to_vec(),
                                cwd: obj.get("cwd").and_then(Value::as_str).map(String::from),
                                url: String::new(),
                                env: parse_json_str_map(obj.get("environment").or_else(|| obj.get("env"))),
                                headers: BTreeMap::new(),
                            });
                        }
                    }
                }
            }
            if root.get("mcpServers").is_some() {
                if let Ok(extra) = parse_servers_from_file(path, ConfigFormat::JsonMcpServers) {
                    for item in extra {
                        if !list.iter().any(|x| x.name == item.name) {
                            list.push(item);
                        }
                    }
                }
            }
            Ok(list)
        }
        ConfigFormat::TomlCodexMcpServers => {
            let root: toml::Value = toml::from_str(&raw).map_err(|e| e.to_string())?;
            let Some(servers) = root.get("mcp_servers").and_then(toml::Value::as_table) else {
                return Ok(Vec::new());
            };
            let mut list = Vec::new();
            for (name, entry) in servers {
                let Some(tbl) = entry.as_table() else {
                    continue;
                };
                let url = tbl
                    .get("url")
                    .and_then(toml::Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let cmd = tbl
                    .get("command")
                    .and_then(toml::Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let args: Vec<String> = tbl
                    .get("args")
                    .and_then(toml::Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                let cwd = tbl
                    .get("cwd")
                    .and_then(toml::Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(String::from);
                let mut env = BTreeMap::new();
                if let Some(et) = tbl.get("env").and_then(toml::Value::as_table) {
                    for (k, v) in et {
                        if let Some(s) = v.as_str() {
                            env.insert(k.clone(), s.to_string());
                        }
                    }
                }
                let mut headers = BTreeMap::new();
                if let Some(ht) = tbl
                    .get("http_headers")
                    .or_else(|| tbl.get("headers"))
                    .and_then(toml::Value::as_table)
                {
                    for (k, v) in ht {
                        if let Some(s) = v.as_str() {
                            headers.insert(k.clone(), s.to_string());
                        }
                    }
                }
                if let Some(bearer_var) = tbl.get("bearer_token_env_var").and_then(toml::Value::as_str) {
                    if !bearer_var.trim().is_empty() && !headers.contains_key("Authorization") {
                        headers.insert("Authorization".into(), format!("Bearer ${{{bearer_var}}}"));
                    }
                }
                let transport = if !url.is_empty() {
                    if url.ends_with("/sse") {
                        "sse"
                    } else {
                        "http"
                    }
                } else if !cmd.is_empty() {
                    "stdio"
                } else {
                    continue;
                };
                list.push(RawParsedServer {
                    name: name.clone(),
                    transport: transport.into(),
                    command: cmd,
                    args,
                    cwd,
                    url,
                    env,
                    headers,
                });
            }
            Ok(list)
        }
        ConfigFormat::YamlHermesMcpServers => {
            let root: serde_yaml::Value = serde_yaml::from_str(&raw).map_err(|e| e.to_string())?;
            let Some(map) = root.as_mapping() else {
                return Ok(Vec::new());
            };
            let servers_val = map
                .get(serde_yaml::Value::String("mcp_servers".into()))
                .or_else(|| map.get(serde_yaml::Value::String("mcpServers".into())));
            let Some(servers) = servers_val.and_then(serde_yaml::Value::as_mapping) else {
                return Ok(Vec::new());
            };
            let mut list = Vec::new();
            for (nk, entry) in servers {
                let Some(name) = nk.as_str() else {
                    continue;
                };
                let Some(obj) = entry.as_mapping() else {
                    continue;
                };
                let get_str = |key: &str| -> String {
                    obj.get(serde_yaml::Value::String(key.into()))
                        .and_then(serde_yaml::Value::as_str)
                        .unwrap_or("")
                        .to_string()
                };
                let url = get_str("url");
                let cmd = get_str("command");
                let args: Vec<String> = obj
                    .get(serde_yaml::Value::String("args".into()))
                    .and_then(serde_yaml::Value::as_sequence)
                    .map(|seq| {
                        seq.iter()
                            .filter_map(|v| v.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                let cwd = obj
                    .get(serde_yaml::Value::String("cwd".into()))
                    .and_then(serde_yaml::Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(String::from);
                let mut env = BTreeMap::new();
                if let Some(em) = obj
                    .get(serde_yaml::Value::String("env".into()))
                    .and_then(serde_yaml::Value::as_mapping)
                {
                    for (ek, ev) in em {
                        if let (Some(ks), Some(vs)) = (ek.as_str(), ev.as_str()) {
                            env.insert(ks.to_string(), vs.to_string());
                        }
                    }
                }
                let mut headers = BTreeMap::new();
                if let Some(hm) = obj
                    .get(serde_yaml::Value::String("headers".into()))
                    .and_then(serde_yaml::Value::as_mapping)
                {
                    for (hk, hv) in hm {
                        if let (Some(ks), Some(vs)) = (hk.as_str(), hv.as_str()) {
                            headers.insert(ks.to_string(), vs.to_string());
                        }
                    }
                }
                let transport = if !url.is_empty() {
                    "http"
                } else if !cmd.is_empty() {
                    "stdio"
                } else {
                    continue;
                };
                list.push(RawParsedServer {
                    name: name.to_string(),
                    transport: transport.into(),
                    command: cmd,
                    args,
                    cwd,
                    url,
                    env,
                    headers,
                });
            }
            Ok(list)
        }
    }
}

fn resolved_env_and_headers(
    srv: &McpServer,
    secrets: &McpSecretsStore,
) -> (BTreeMap<String, String>, BTreeMap<String, String>) {
    let mut env = srv.env.clone();
    let mut headers = srv.headers.clone();
    let sec = secrets.servers.get(&srv.slug);
    for k in &srv.secret_env {
        if let Some(val) = sec.and_then(|s| s.env.get(k)).filter(|v| !v.is_empty()) {
            env.insert(k.clone(), val.clone());
        } else if let Ok(os_val) = std::env::var(k) {
            if !os_val.is_empty() {
                env.insert(k.clone(), os_val);
            }
        }
    }
    for k in &srv.secret_headers {
        if let Some(val) = sec.and_then(|s| s.headers.get(k)).filter(|v| !v.is_empty()) {
            headers.insert(k.clone(), val.clone());
        }
    }
    (env, headers)
}

fn backup_config(hub: &Hub, target_id: &str, tool: &str, path: &Path) -> Result<(), String> {
    if !path.is_file() || is_link(path) {
        return Ok(());
    }
    hub.config.ensure_safe()?;
    let dir = hub
        .config
        .local
        .join(MCP_BACKUPS_DIR)
        .join(target_id)
        .join(tool);
    if is_link(&dir) {
        return Err("MCP 配置备份目录不能是符号链接".into());
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = Utc::now().format("%Y%m%dT%H%M%SZ");
    let fname = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "mcp.bak".into());
    let dest = dir.join(format!("{stamp}-{}-{fname}.bak", Uuid::new_v4().simple()));
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    atomic_write_bytes(&dest, &bytes, true)
}

fn write_merged_config(
    hub: &Hub,
    target_id: &str,
    tool: &str,
    path: &Path,
    fmt: ConfigFormat,
    desired: &[&McpServer],
    prev_managed: &[String],
    secrets: &McpSecretsStore,
) -> Result<Vec<String>, String> {
    if is_link(path) {
        return Err(format!("目标配置文件是符号链接，拒绝修改：{}", path.display()));
    }
    if desired.is_empty() && prev_managed.is_empty() && !path.exists() {
        return Ok(Vec::new());
    }

    let desired_names: Vec<String> = desired.iter().map(|s| s.name.clone()).collect();
    let to_remove: BTreeSet<&str> = prev_managed
        .iter()
        .map(String::as_str)
        .filter(|old| !desired_names.iter().any(|cur| cur == old))
        .collect();

    match fmt {
        ConfigFormat::JsonMcpServers | ConfigFormat::JsonGeminiMcpServers => {
            let mut root_obj: JsonMap<String, Value> = if path.is_file() {
                let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
                if raw.trim().is_empty() {
                    JsonMap::new()
                } else {
                    serde_json::from_str::<Value>(&raw)
                        .map_err(|e| format!("解析 {} 失败：{e}", path.display()))?
                        .as_object()
                        .cloned()
                        .ok_or_else(|| format!("{} 顶层必须是 JSON 对象", path.display()))?
                }
            } else {
                JsonMap::new()
            };

            let mut servers_map = root_obj
                .get("mcpServers")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();

            for old_name in &to_remove {
                servers_map.remove(*old_name);
            }

            for srv in desired {
                let (env, headers) = resolved_env_and_headers(srv, secrets);
                let mut entry = JsonMap::new();
                if srv.transport == "stdio" {
                    if tool == "claude" {
                        entry.insert("type".into(), json!("stdio"));
                    }
                    entry.insert("command".into(), json!(srv.command));
                    if !srv.args.is_empty() {
                        entry.insert("args".into(), json!(srv.args));
                    }
                    if let Some(ref cwd) = srv.cwd {
                        if !cwd.trim().is_empty() {
                            entry.insert("cwd".into(), json!(cwd));
                        }
                    }
                    if !env.is_empty() {
                        entry.insert("env".into(), serde_json::to_value(env).unwrap_or(json!({})));
                    }
                } else {
                    if fmt == ConfigFormat::JsonGeminiMcpServers {
                        if srv.transport == "sse" {
                            entry.insert("url".into(), json!(srv.url));
                        } else {
                            entry.insert("httpUrl".into(), json!(srv.url));
                        }
                    } else {
                        if tool == "claude" {
                            entry.insert(
                                "type".into(),
                                json!(if srv.transport == "sse" { "sse" } else { "http" }),
                            );
                        }
                        entry.insert("url".into(), json!(srv.url));
                    }
                    if !headers.is_empty() {
                        entry.insert(
                            "headers".into(),
                            serde_json::to_value(headers).unwrap_or(json!({})),
                        );
                    }
                }
                servers_map.insert(srv.name.clone(), Value::Object(entry));
            }

            root_obj.insert("mcpServers".into(), Value::Object(servers_map));
            let serialized =
                serde_json::to_string_pretty(&Value::Object(root_obj)).map_err(|e| e.to_string())?
                    + "\n";
            if path.is_file() && fs::read_to_string(path).ok().as_deref() == Some(serialized.as_str())
            {
                return Ok(desired_names);
            }
            backup_config(hub, target_id, tool, path)?;
            atomic_write_bytes(path, serialized.as_bytes(), false)?;
            Ok(desired_names)
        }
        ConfigFormat::JsonOpenCodeMcp => {
            let mut root_obj: JsonMap<String, Value> = if path.is_file() {
                let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
                if raw.trim().is_empty() {
                    JsonMap::new()
                } else {
                    serde_json::from_str::<Value>(&raw)
                        .map_err(|e| format!("解析 {} 失败：{e}", path.display()))?
                        .as_object()
                        .cloned()
                        .ok_or_else(|| format!("{} 顶层必须是 JSON 对象", path.display()))?
                }
            } else {
                JsonMap::new()
            };

            let mut mcp_map = root_obj
                .get("mcp")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();

            for old_name in &to_remove {
                mcp_map.remove(*old_name);
            }
            for srv in desired {
                let (env, headers) = resolved_env_and_headers(srv, secrets);
                let mut entry = JsonMap::new();
                if srv.transport == "stdio" {
                    entry.insert("type".into(), json!("local"));
                    let mut cmd_vec = vec![srv.command.clone()];
                    cmd_vec.extend(srv.args.iter().cloned());
                    entry.insert("command".into(), json!(cmd_vec));
                    if !env.is_empty() {
                        entry.insert(
                            "environment".into(),
                            serde_json::to_value(env).unwrap_or(json!({})),
                        );
                    }
                    entry.insert("enabled".into(), json!(true));
                } else {
                    entry.insert("type".into(), json!("remote"));
                    entry.insert("url".into(), json!(srv.url));
                    if !headers.is_empty() {
                        entry.insert(
                            "headers".into(),
                            serde_json::to_value(headers).unwrap_or(json!({})),
                        );
                    }
                    entry.insert("enabled".into(), json!(true));
                }
                mcp_map.insert(srv.name.clone(), Value::Object(entry));
            }
            root_obj.insert("mcp".into(), Value::Object(mcp_map));
            let serialized =
                serde_json::to_string_pretty(&Value::Object(root_obj)).map_err(|e| e.to_string())?
                    + "\n";
            if path.is_file() && fs::read_to_string(path).ok().as_deref() == Some(serialized.as_str())
            {
                return Ok(desired_names);
            }
            backup_config(hub, target_id, tool, path)?;
            atomic_write_bytes(path, serialized.as_bytes(), false)?;
            Ok(desired_names)
        }
        ConfigFormat::TomlCodexMcpServers => {
            let mut root_tbl: toml::map::Map<String, toml::Value> = if path.is_file() {
                let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
                if raw.trim().is_empty() {
                    toml::map::Map::new()
                } else {
                    toml::from_str::<toml::Value>(&raw)
                        .map_err(|e| format!("解析 {} 失败：{e}", path.display()))?
                        .as_table()
                        .cloned()
                        .ok_or_else(|| format!("{} 顶层必须是 TOML 表", path.display()))?
                }
            } else {
                toml::map::Map::new()
            };

            let mut servers_tbl = root_tbl
                .get("mcp_servers")
                .and_then(toml::Value::as_table)
                .cloned()
                .unwrap_or_default();

            for old_name in &to_remove {
                servers_tbl.remove(*old_name);
            }
            for srv in desired {
                let (env, headers) = resolved_env_and_headers(srv, secrets);
                let mut entry = toml::map::Map::new();
                if srv.transport == "stdio" {
                    entry.insert("command".into(), toml::Value::String(srv.command.clone()));
                    if !srv.args.is_empty() {
                        entry.insert(
                            "args".into(),
                            toml::Value::Array(
                                srv.args.iter().cloned().map(toml::Value::String).collect(),
                            ),
                        );
                    }
                    if let Some(ref cwd) = srv.cwd {
                        if !cwd.trim().is_empty() {
                            entry.insert("cwd".into(), toml::Value::String(cwd.clone()));
                        }
                    }
                    if !env.is_empty() {
                        let mut et = toml::map::Map::new();
                        for (k, v) in env {
                            et.insert(k, toml::Value::String(v));
                        }
                        entry.insert("env".into(), toml::Value::Table(et));
                    }
                } else {
                    entry.insert("url".into(), toml::Value::String(srv.url.clone()));
                    if !headers.is_empty() {
                        let mut ht = toml::map::Map::new();
                        for (k, v) in headers {
                            ht.insert(k, toml::Value::String(v));
                        }
                        entry.insert("http_headers".into(), toml::Value::Table(ht));
                    }
                }
                servers_tbl.insert(srv.name.clone(), toml::Value::Table(entry));
            }

            if servers_tbl.is_empty() {
                root_tbl.remove("mcp_servers");
            } else {
                root_tbl.insert("mcp_servers".into(), toml::Value::Table(servers_tbl));
            }
            let serialized =
                toml::to_string_pretty(&toml::Value::Table(root_tbl)).map_err(|e| e.to_string())?;
            if path.is_file() && fs::read_to_string(path).ok().as_deref() == Some(serialized.as_str())
            {
                return Ok(desired_names);
            }
            backup_config(hub, target_id, tool, path)?;
            atomic_write_bytes(path, serialized.as_bytes(), false)?;
            Ok(desired_names)
        }
        ConfigFormat::YamlHermesMcpServers => {
            let mut root_map: serde_yaml::Mapping = if path.is_file() {
                let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
                if raw.trim().is_empty() {
                    serde_yaml::Mapping::new()
                } else {
                    serde_yaml::from_str::<serde_yaml::Value>(&raw)
                        .map_err(|e| format!("解析 {} 失败：{e}", path.display()))?
                        .as_mapping()
                        .cloned()
                        .ok_or_else(|| format!("{} 顶层必须是 YAML 映射", path.display()))?
                }
            } else {
                serde_yaml::Mapping::new()
            };

            let key = serde_yaml::Value::String("mcp_servers".into());
            let mut servers_map = root_map
                .get(&key)
                .and_then(serde_yaml::Value::as_mapping)
                .cloned()
                .unwrap_or_default();

            for old_name in &to_remove {
                servers_map.remove(serde_yaml::Value::String((*old_name).to_string()));
            }
            for srv in desired {
                let (env, headers) = resolved_env_and_headers(srv, secrets);
                let mut entry = serde_yaml::Mapping::new();
                if srv.transport == "stdio" {
                    entry.insert(
                        serde_yaml::Value::String("command".into()),
                        serde_yaml::Value::String(srv.command.clone()),
                    );
                    if !srv.args.is_empty() {
                        entry.insert(
                            serde_yaml::Value::String("args".into()),
                            serde_yaml::Value::Sequence(
                                srv.args
                                    .iter()
                                    .cloned()
                                    .map(serde_yaml::Value::String)
                                    .collect(),
                            ),
                        );
                    }
                    if let Some(ref cwd) = srv.cwd {
                        if !cwd.trim().is_empty() {
                            entry.insert(
                                serde_yaml::Value::String("cwd".into()),
                                serde_yaml::Value::String(cwd.clone()),
                            );
                        }
                    }
                    if !env.is_empty() {
                        let mut em = serde_yaml::Mapping::new();
                        for (k, v) in env {
                            em.insert(
                                serde_yaml::Value::String(k),
                                serde_yaml::Value::String(v),
                            );
                        }
                        entry.insert(
                            serde_yaml::Value::String("env".into()),
                            serde_yaml::Value::Mapping(em),
                        );
                    }
                } else {
                    entry.insert(
                        serde_yaml::Value::String("url".into()),
                        serde_yaml::Value::String(srv.url.clone()),
                    );
                    if !headers.is_empty() {
                        let mut hm = serde_yaml::Mapping::new();
                        for (k, v) in headers {
                            hm.insert(
                                serde_yaml::Value::String(k),
                                serde_yaml::Value::String(v),
                            );
                        }
                        entry.insert(
                            serde_yaml::Value::String("headers".into()),
                            serde_yaml::Value::Mapping(hm),
                        );
                    }
                }
                servers_map.insert(
                    serde_yaml::Value::String(srv.name.clone()),
                    serde_yaml::Value::Mapping(entry),
                );
            }

            root_map.insert(key, serde_yaml::Value::Mapping(servers_map));
            let serialized =
                serde_yaml::to_string(&serde_yaml::Value::Mapping(root_map)).map_err(|e| e.to_string())?;
            if path.is_file() && fs::read_to_string(path).ok().as_deref() == Some(serialized.as_str())
            {
                return Ok(desired_names);
            }
            backup_config(hub, target_id, tool, path)?;
            atomic_write_bytes(path, serialized.as_bytes(), false)?;
            Ok(desired_names)
        }
    }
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
    let servers = list_servers(&hub.root)?;
    let secrets = load_secrets(&hub.config.local);
    let managed_state = load_managed_state(&hub.config.local);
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

    let views: Vec<McpServerView> = servers
        .iter()
        .cloned()
        .map(|s| build_server_view(s, &secrets))
        .collect();
    let by_slug: BTreeMap<&str, &McpServerView> =
        views.iter().map(|v| (v.server.slug.as_str(), v)).collect();

    let homes = hub.config.homes()?;
    let ordered_tools = hub
        .config
        .order()
        .map(|o| o.tools)
        .unwrap_or_else(|_| TOOLS.iter().map(|t| (*t).to_string()).collect());
    let mut tool_rows = Vec::with_capacity(TOOLS.len());
    let mut pending_tools = 0usize;

    for tool_str in &ordered_tools {
        let tool = tool_str.as_str();
        let (cfg_opt, cfg_disp, fmt, _) =
            tool_config_spec(&target, tool, &homes, &hub.config.home);
        let assigned_slugs = cur_assign.get(tool).cloned().unwrap_or_default();
        let desired_names: BTreeSet<String> = assigned_slugs
            .iter()
            .filter_map(|slug| by_slug.get(slug.as_str()).map(|v| v.server.name.clone()))
            .collect();
        let has_missing_secret = assigned_slugs
            .iter()
            .filter_map(|slug| by_slug.get(slug.as_str()))
            .any(|v| !v.missing_secrets.is_empty());

        let prev_managed: Vec<String> = managed_state
            .targets
            .get(&target.id)
            .and_then(|m| m.get(tool))
            .cloned()
            .unwrap_or_default();

        let (on_disk_names, parse_err) = if let Some(ref p) = cfg_opt {
            match parse_servers_from_file(p, fmt) {
                Ok(parsed) => (
                    parsed.into_iter().map(|x| x.name).collect::<BTreeSet<_>>(),
                    None,
                ),
                Err(e) => (BTreeSet::new(), Some(e)),
            }
        } else {
            (BTreeSet::new(), None)
        };

        let stale_managed = prev_managed
            .iter()
            .any(|old| !desired_names.contains(old) && on_disk_names.contains(old));
        let all_desired_present = desired_names.iter().all(|n| on_disk_names.contains(n));
        let unmanaged_count = on_disk_names
            .iter()
            .filter(|n| !desired_names.contains(*n) && !prev_managed.contains(*n))
            .count();

        let state = if parse_err.is_some() {
            "error"
        } else if !bound || cfg_opt.is_none() {
            if !assigned_slugs.is_empty() {
                "unbound"
            } else {
                "idle"
            }
        } else if !all_desired_present || stale_managed {
            pending_tools += 1;
            "pending"
        } else if has_missing_secret {
            "missing_secret"
        } else if !assigned_slugs.is_empty() {
            "synced"
        } else {
            "idle"
        };

        tool_rows.push(json!({
            "tool": tool,
            "name": label(tool),
            "config_path": cfg_disp,
            "assigned": assigned_slugs,
            "unmanaged_count": unmanaged_count,
            "state": state,
            "error": parse_err,
        }));
    }

    Ok(json!({
        "target_id": target.id,
        "target_name": target.name,
        "target_path": target.path,
        "bound": bound,
        "targets": summaries,
        "servers": views,
        "assignments": cur_assign,
        "pending_tools": pending_tools,
        "tools": tool_rows,
    }))
}

pub fn save_server(hub: &Hub, mut input: McpSaveInput) -> Result<Value, String> {
    let slug = check_slug(input.slug.trim())?;
    let name = input.name.trim().to_string();
    if name.is_empty() || name.len() > 128 || name.chars().any(|c| c.is_control()) {
        return Err("MCP 服务名称需为 1–128 个有效字符".into());
    }
    let transport = match input.transport.trim() {
        "stdio" => "stdio",
        "http" => "http",
        "sse" => "sse",
        other => return Err(format!("不支持的 MCP 传输类型：{other}")),
    };
    if transport == "stdio" && input.command.trim().is_empty() {
        return Err("stdio 类型的 MCP 服务必须填写启动命令 (command)".into());
    }
    if transport != "stdio" && input.url.trim().is_empty() {
        return Err("远程类型的 MCP 服务必须填写服务地址 (url)".into());
    }

    let mut secret_env_set: BTreeSet<String> = input
        .secret_env
        .drain(..)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let mut secret_header_set: BTreeSet<String> = input
        .secret_headers
        .drain(..)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let mut secrets = load_secrets(&hub.config.local);
    let srv_secrets = secrets.servers.entry(slug.clone()).or_default();

    // Auto-extract any inline secret values from env & headers so library/mcp stays Git-safe!
    let mut clean_env = BTreeMap::new();
    for (k, v) in input.env {
        let key = k.trim().to_string();
        if key.is_empty() {
            continue;
        }
        if secret_env_set.contains(&key) || looks_like_secret(&key, &v) {
            secret_env_set.insert(key.clone());
            if !v.trim().is_empty() && !is_env_placeholder(&v) {
                srv_secrets.env.insert(key, v);
            }
        } else {
            clean_env.insert(key, v);
        }
    }
    for (k, v) in input.secret_env_values {
        let key = k.trim().to_string();
        if key.is_empty() {
            continue;
        }
        secret_env_set.insert(key.clone());
        if !v.is_empty() {
            srv_secrets.env.insert(key, v);
        }
    }
    srv_secrets.env.retain(|k, _| secret_env_set.contains(k));

    let mut clean_headers = BTreeMap::new();
    for (k, v) in input.headers {
        let key = k.trim().to_string();
        if key.is_empty() {
            continue;
        }
        if secret_header_set.contains(&key) || looks_like_secret(&key, &v) {
            secret_header_set.insert(key.clone());
            if !v.trim().is_empty() && !is_env_placeholder(&v) {
                srv_secrets.headers.insert(key, v);
            }
        } else {
            clean_headers.insert(key, v);
        }
    }
    for (k, v) in input.secret_header_values {
        let key = k.trim().to_string();
        if key.is_empty() {
            continue;
        }
        secret_header_set.insert(key.clone());
        if !v.is_empty() {
            srv_secrets.headers.insert(key, v);
        }
    }
    srv_secrets
        .headers
        .retain(|k, _| secret_header_set.contains(k));

    let clean_tags = catalog::check_tags(&input.tags)?;
    let now = Utc::now().to_rfc3339();
    let srv = McpServer {
        slug: slug.clone(),
        name,
        description: input.description.trim().to_string(),
        transport: transport.to_string(),
        command: if transport == "stdio" {
            input.command.trim().to_string()
        } else {
            String::new()
        },
        args: if transport == "stdio" {
            input.args
        } else {
            Vec::new()
        },
        cwd: if transport == "stdio" {
            input
                .cwd
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        } else {
            None
        },
        url: if transport != "stdio" {
            input.url.trim().to_string()
        } else {
            String::new()
        },
        env: clean_env,
        headers: clean_headers,
        secret_env: secret_env_set.into_iter().collect(),
        secret_headers: secret_header_set.into_iter().collect(),
        tags: clean_tags,
        updated_at: now,
    };

    let file = catalog::repo_path(&hub.root, &["library", "mcp", &slug, "mcp.toml"])?;
    let serialized = toml::to_string_pretty(&srv).map_err(|e| e.to_string())?;
    atomic_write_bytes(&file, serialized.as_bytes(), false)?;
    save_secrets(&hub.config.local, &secrets)?;

    let view = build_server_view(srv, &secrets);
    serde_json::to_value(view).map_err(|e| e.to_string())
}

pub fn remove_server(hub: &Hub, slug: &str) -> Result<Value, String> {
    let slug = check_slug(slug.trim())?;
    let (mut global, mut projects) = read_all_assignments(&hub.root)?;
    let mut changed_assign = false;
    for list in global.values_mut() {
        let before = list.len();
        list.retain(|s| s != &slug);
        if list.len() != before {
            changed_assign = true;
        }
    }
    for pmap in projects.values_mut() {
        for list in pmap.values_mut() {
            let before = list.len();
            list.retain(|s| s != &slug);
            if list.len() != before {
                changed_assign = true;
            }
        }
    }
    if changed_assign {
        write_all_assignments(&hub.root, &global, &projects)?;
    }

    let dir = catalog::repo_path(&hub.root, &["library", "mcp", &slug])?;
    if dir.exists() {
        catalog::require_directory(&dir)?;
        fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }

    let mut secrets = load_secrets(&hub.config.local);
    if secrets.servers.remove(&slug).is_some() {
        save_secrets(&hub.config.local, &secrets)?;
    }
    Ok(json!({ "removed": slug }))
}

pub fn scan_local(hub: &Hub, target_id: &str) -> Result<Value, String> {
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

    let existing = list_servers(&hub.root)?;
    let existing_names: BTreeSet<String> = existing
        .iter()
        .flat_map(|s| [s.slug.to_lowercase(), s.name.to_lowercase()])
        .collect();

    let homes = hub.config.homes()?;
    let mut items = Vec::new();
    for tool in TOOLS {
        let (primary_opt, _, fmt, extras) =
            tool_config_spec(&target, tool, &homes, &hub.config.home);
        let mut candidate_paths = Vec::new();
        if let Some(p) = primary_opt {
            candidate_paths.push((p, fmt));
        }
        for ep in extras {
            candidate_paths.push((ep, ConfigFormat::JsonMcpServers));
        }
        let mut seen_in_tool = BTreeSet::new();
        for (p, p_fmt) in candidate_paths {
            let Ok(parsed) = parse_servers_from_file(&p, p_fmt) else {
                continue;
            };
            for srv in parsed {
                if !seen_in_tool.insert(srv.name.clone()) {
                    continue;
                }
                let mut secret_keys = Vec::new();
                for (k, v) in &srv.env {
                    if looks_like_secret(k, v) {
                        secret_keys.push(format!("env:{k}"));
                    }
                }
                for (k, v) in &srv.headers {
                    if looks_like_secret(k, v) {
                        secret_keys.push(format!("header:{k}"));
                    }
                }
                let suggested = slugify(&srv.name);
                let already = existing_names.contains(&srv.name.to_lowercase())
                    || existing_names.contains(&suggested);
                items.push(McpDiscoveredItem {
                    source_tool: tool.to_string(),
                    source_tool_name: label(tool).to_string(),
                    config_path: p.to_string_lossy().to_string(),
                    name: srv.name,
                    suggested_slug: suggested,
                    transport: srv.transport,
                    command: srv.command,
                    args: srv.args,
                    cwd: srv.cwd,
                    url: srv.url,
                    env_keys: srv.env.keys().cloned().collect(),
                    header_keys: srv.headers.keys().cloned().collect(),
                    secret_keys,
                    already_managed: already,
                });
            }
        }
    }

    Ok(json!({
        "target_id": target.id,
        "items": items,
    }))
}

pub fn import_local(
    hub: &Hub,
    target_id: &str,
    selections: &[McpImportSelection],
) -> Result<Value, String> {
    if selections.is_empty() {
        return Err("请至少选择一个要导入的 MCP 服务".into());
    }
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
    let (mut global_assign, mut project_assign) = read_all_assignments(&hub.root)?;
    let mut imported_slugs = Vec::new();

    for sel in selections {
        if !is_valid_tool(&sel.source_tool) {
            return Err(format!("未知工具：{}", sel.source_tool));
        }
        let (primary_opt, _, fmt, extras) =
            tool_config_spec(&target, &sel.source_tool, &homes, &hub.config.home);
        let mut candidate_paths = Vec::new();
        if let Some(p) = primary_opt {
            candidate_paths.push((p, fmt));
        }
        for ep in extras {
            candidate_paths.push((ep, ConfigFormat::JsonMcpServers));
        }

        let mut found: Option<RawParsedServer> = None;
        for (p, p_fmt) in candidate_paths {
            if let Ok(parsed) = parse_servers_from_file(&p, p_fmt) {
                if let Some(hit) = parsed.into_iter().find(|s| s.name == sel.name) {
                    found = Some(hit);
                    break;
                }
            }
        }
        let Some(raw_srv) = found else {
            return Err(format!(
                "在 {} 配置中未找到 MCP 服务 {}",
                label(&sel.source_tool),
                sel.name
            ));
        };

        let slug = match sel.slug.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(s) => check_slug(s)?,
            None => check_slug(&slugify(&raw_srv.name))?,
        };

        save_server(
            hub,
            McpSaveInput {
                slug: slug.clone(),
                name: raw_srv.name,
                description: format!("从 {} 导入", label(&sel.source_tool)),
                transport: raw_srv.transport,
                command: raw_srv.command,
                args: raw_srv.args,
                cwd: raw_srv.cwd,
                url: raw_srv.url,
                env: raw_srv.env,
                headers: raw_srv.headers,
                secret_env: Vec::new(),
                secret_headers: Vec::new(),
                secret_env_values: BTreeMap::new(),
                secret_header_values: BTreeMap::new(),
                tags: vec![sel.source_tool.clone()],
            },
        )?;

        let assign_map = if target.id == "global" {
            &mut global_assign
        } else {
            project_assign.entry(target.id.clone()).or_default()
        };
        let tool_list = assign_map.entry(sel.source_tool.clone()).or_default();
        if !tool_list.contains(&slug) {
            tool_list.push(slug.clone());
            tool_list.sort();
        }
        imported_slugs.push(slug);
    }

    write_all_assignments(&hub.root, &global_assign, &project_assign)?;
    let mut st = status(hub, &target.id)?;
    st["imported"] = json!(imported_slugs);
    Ok(st)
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
    let known: BTreeSet<String> = list_servers(&hub.root)?
        .into_iter()
        .map(|s| s.slug)
        .collect();
    let mut clean = BTreeSet::new();
    for raw in slugs {
        let s = check_slug(raw.trim())?;
        if !known.contains(&s) {
            return Err(format!("MCP 服务不存在：{s}"));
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

pub fn sync(hub: &Hub, target_id: &str, tool: Option<&str>) -> Result<Value, String> {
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
        return Err("该项目尚未在本机绑定目录，无法写入项目级 MCP 配置".into());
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

    let servers = list_servers(&hub.root)?;
    let by_slug: BTreeMap<&str, &McpServer> =
        servers.iter().map(|s| (s.slug.as_str(), s)).collect();
    let secrets = load_secrets(&hub.config.local);
    let mut managed_state = load_managed_state(&hub.config.local);
    let (global_assign, project_assign) = read_all_assignments(&hub.root)?;
    let cur_assign = if target.id == "global" {
        &global_assign
    } else {
        project_assign.get(&target.id).unwrap_or(&global_assign)
    };
    let empty_map = BTreeMap::new();
    let assign_for_target = if target.id == "global" {
        cur_assign
    } else {
        project_assign.get(&target.id).unwrap_or(&empty_map)
    };

    let homes = hub.config.homes()?;
    let mut synced_tools = 0usize;
    let mut errors = Vec::new();

    for t in &selected {
        let (Some(cfg_path), _, fmt, _) =
            tool_config_spec(&target, t, &homes, &hub.config.home)
        else {
            continue;
        };
        let slugs = assign_for_target.get(*t).cloned().unwrap_or_default();
        let desired: Vec<&McpServer> = slugs
            .iter()
            .filter_map(|s| by_slug.get(s.as_str()).copied())
            .collect();
        let prev = managed_state
            .targets
            .get(&target.id)
            .and_then(|m| m.get(*t))
            .cloned()
            .unwrap_or_default();

        if desired.is_empty() && prev.is_empty() {
            continue;
        }

        match write_merged_config(hub, &target.id, t, &cfg_path, fmt, &desired, &prev, &secrets) {
            Ok(written_names) => {
                managed_state
                    .targets
                    .entry(target.id.clone())
                    .or_default()
                    .insert((*t).to_string(), written_names);
                synced_tools += 1;
            }
            Err(e) => errors.push(format!("{}: {e}", label(t))),
        }
    }

    save_managed_state(&hub.config.local, &managed_state)?;
    if !errors.is_empty() && selected.len() == 1 {
        return Err(errors.join("；"));
    }
    let mut st = status(hub, &target.id)?;
    st["synced_tools"] = json!(synced_tools);
    st["sync_errors"] = json!(errors);
    Ok(st)
}
