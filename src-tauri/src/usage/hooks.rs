use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use crate::catalog::is_link;
use crate::config::tool_profiles::{is_valid_tool, label, TOOLS};
use crate::ops::Hub;

use super::{
    event_id_of, explicit_text_evidence, extract_read_path, sanitize_skill_path, val_str,
    FAILURES, SKILL_NAME_RE, SLASH_CMD_RE,
};

pub const HOOKS_PREF_FILE: &str = "hooks.json";
pub const HOOK_EVENTS_FILE: &str = "usage-hooks.jsonl";
pub const HOOK_BACKUPS_DIR: &str = "hook-backups";
const HOOK_TIMEOUT_SECS: u64 = 5;
const MAX_STDIN_BYTES: usize = 2 * 1024 * 1024;

const AGY_HOOK_KEY: &str = "localskillhub-usage";
const KIMI_START_MARKER: &str = "# >>> localskillhub-hook (managed by LocalSkillHub)";
const KIMI_END_MARKER: &str = "# <<< localskillhub-hook";
const SCRIPT_MARKER: &str = "localskillhub-hook-managed";
const DROPIN_COMMENT_MARKER: &str = "managed by LocalSkillHub";

const AUTO_BIND_TOOLS: &[&str] = &[
    "claude",
    "codex",
    "gemini",
    "agy",
    "grok",
    "copilot",
    "kimi",
    "workbuddy",
    "opencode",
    "openclaw",
    "pi",
    "omp",
    "hermes",
    "minimax",
    "deepseek",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HooksPrefs {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub scan_logs: bool,
    #[serde(default)]
    pub updated_at: Option<String>,
}

fn default_true() -> bool {
    true
}

impl Default for HooksPrefs {
    fn default() -> Self {
        Self {
            enabled: true,
            scan_logs: true,
            updated_at: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NormalizedHookEvent {
    pub ts: String,
    pub tool: String,
    #[serde(default)]
    pub session: String,
    #[serde(default)]
    pub turn: String,
    pub kind: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub event_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AdapterMode {
    JsonSettingsHooks,
    JsonCodexHooks,
    JsonGeminiSettings,
    JsonAgyNamed,
    JsonGrokDropin,
    JsonCopilotDropin,
    JsonMinimaxHooks,
    JsonDeepSeekHooks,
    TomlKimiFenced,
    JsOpenCodePlugin,
    JsOpenClawPlugin,
    TsPiExtension,
    PyHermesPlugin,
    Manual,
}

struct AdapterMeta {
    mode: AdapterMode,
    format: &'static str,
    events: &'static [&'static str],
    note: &'static str,
}

fn adapter_meta(tool: &str) -> AdapterMeta {
    match tool {
        "claude" => AdapterMeta {
            mode: AdapterMode::JsonSettingsHooks,
            format: "json",
            events: &["UserPromptSubmit", "PostToolUse"],
            note: "增量写入 Claude Code 的 settings.json，仅保留与 Skill/Read/Bash 相关的本地回调，不改动其他配置或自定义 Hook。",
        },
        "codex" => AdapterMeta {
            mode: AdapterMode::JsonCodexHooks,
            format: "json",
            events: &["UserPromptSubmit", "PostToolUse"],
            note: "增量写入 Codex 的 hooks.json。若当前版本未自动执行，请在 Codex CLI 中运行 /hooks 检查并信任该配置。",
        },
        "gemini" => AdapterMeta {
            mode: AdapterMode::JsonGeminiSettings,
            format: "json",
            events: &["AfterTool"],
            note: "增量写入 Gemini CLI 的 settings.json，监听 activate_skill、read_file 与 run_shell_command，并严格返回 {}。",
        },
        "agy" => AdapterMeta {
            mode: AdapterMode::JsonAgyNamed,
            format: "json",
            events: &["PostToolUse"],
            note: "在 Antigravity 的 hooks.json 中写入独立命名项 localskillhub-usage，仅监听 read_file、view_file 与 run_command，严格返回 {}。",
        },
        "grok" => AdapterMeta {
            mode: AdapterMode::JsonGrokDropin,
            format: "json",
            events: &["UserPromptSubmit", "PostToolUse"],
            note: "使用独立文件 hooks/localskillhub.json，不修改 user-settings.json。若需授权，请在 Grok 中运行 /hooks-trust。",
        },
        "copilot" => AdapterMeta {
            mode: AdapterMode::JsonCopilotDropin,
            format: "json",
            events: &["postToolUse"],
            note: "使用独立文件 hooks/localskillhub.json（version: 1），同时提供 bash 与 powershell 命令兼容跨平台。",
        },
        "kimi" => AdapterMeta {
            mode: AdapterMode::TomlKimiFenced,
            format: "toml",
            events: &["PostToolUse"],
            note: "在 config.toml 末尾以注释围栏追加独立 [[hooks]] 条目，保留原文件所有注释与配置。新版 Kimi Code 若使用 ~/.kimi-code，请先在本机设置调整全局目录。",
        },
        "workbuddy" => AdapterMeta {
            mode: AdapterMode::JsonSettingsHooks,
            format: "json",
            events: &["UserPromptSubmit", "PostToolUse"],
            note: "WorkBuddy 的 Hook 配置沿用 CodeBuddy 协议，写入 ~/.codebuddy/settings.json（Skill 软链接目录仍为 ~/.workbuddy/skills）。",
        },
        "opencode" => AdapterMeta {
            mode: AdapterMode::JsOpenCodePlugin,
            format: "javascript",
            events: &["tool.execute.after"],
            note: "放置独立插件 plugins/localskillhub-usage.js，仅在涉及 Skill 或 SKILL.md 时异步上报，不阻塞工具执行。",
        },
        "pi" => AdapterMeta {
            mode: AdapterMode::TsPiExtension,
            format: "typescript",
            events: &["tool_result"],
            note: "放置独立扩展 extensions/localskillhub-usage.ts，先在内存过滤非 Skill/SKILL.md 操作，避免多余进程启动。",
        },
        "omp" => AdapterMeta {
            mode: AdapterMode::TsPiExtension,
            format: "typescript",
            events: &["tool_result"],
            note: "放置独立扩展 extensions/localskillhub-usage.ts（遵循当前 OMP/PI profile 目录），先在内存过滤再异步上报。",
        },
        "hermes" => AdapterMeta {
            mode: AdapterMode::PyHermesPlugin,
            format: "python",
            events: &["post_tool_call"],
            note: "放置独立插件目录 plugins/localskillhub-usage/（含 plugin.yaml 与 __init__.py），异步上报并吞掉异常以防影响主流程。",
        },
        "openclaw" => AdapterMeta {
            mode: AdapterMode::JsOpenClawPlugin,
            format: "javascript",
            events: &["after_tool_call"],
            note: "放置独立插件目录 extensions/localskillhub-usage/（含 openclaw.plugin.json、package.json 与 index.js），零外部 SDK 依赖，异步监听 after_tool_call。",
        },
        "minimax" => AdapterMeta {
            mode: AdapterMode::JsonMinimaxHooks,
            format: "json",
            events: &["UserPromptSubmit", "PostToolUse"],
            note: "增量写入 MiniMax Code 官方用户级 hooks.json（支持 MINIMAX_DATA_DIR / MAVIS_DATA_DIR / MINIMAX_PROFILE），兼容大小写工具名，不读取也不改动 Claude 设置。",
        },
        "deepseek" => AdapterMeta {
            mode: AdapterMode::JsonDeepSeekHooks,
            format: "json",
            events: &["UserPromptSubmit", "PostToolUse"],
            note: "增量写入 DeepSeek Harness 的 $DSH_HOME/hooks.json（使用 matcher: \".*\" 兼容小写工具名 bash/read）。请在 Cordis profile 启用 @deepseek-ai/dsh-hooks-claude-code 并设置 configPath 指向该文件。",
        },
        _ => AdapterMeta {
            mode: AdapterMode::Manual,
            format: "json",
            events: &[],
            note: "该工具暂未提供自动绑定适配器，可使用通用 CLI 命令接入。",
        },
    }
}

pub fn load_prefs(local: &Path) -> HooksPrefs {
    let p = local.join(HOOKS_PREF_FILE);
    if is_link(&p) || !p.is_file() {
        return HooksPrefs::default();
    }
    fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str::<HooksPrefs>(&s).ok())
        .unwrap_or_default()
}

pub fn save_prefs(hub: &Hub, enabled: Option<bool>, scan_logs: Option<bool>) -> Result<HooksPrefs, String> {
    hub.config.ensure_safe()?;
    ensure_local_dir(&hub.config.local)?;
    let p = hub.config.local.join(HOOKS_PREF_FILE);
    if is_link(&p) {
        return Err("Hook 偏好文件不能是符号链接".into());
    }
    let mut prefs = load_prefs(&hub.config.local);
    if let Some(v) = enabled {
        prefs.enabled = v;
    }
    if let Some(v) = scan_logs {
        prefs.scan_logs = v;
    }
    prefs.updated_at = Some(Utc::now().to_rfc3339());
    let body = serde_json::to_string_pretty(&prefs).map_err(|e| e.to_string())?;
    atomic_write(&p, format!("{body}\n").as_bytes())?;
    Ok(prefs)
}

fn ensure_local_dir(local: &Path) -> Result<(), String> {
    if is_link(local) {
        return Err("拒绝使用符号链接 .local 目录".into());
    }
    if !local.exists() {
        fs::create_dir_all(local).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(local, fs::Permissions::from_mode(0o700));
        }
    }
    Ok(())
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if is_link(path) {
        return Err(format!("拒绝写入符号链接：{}", path.display()));
    }
    let parent = path
        .parent()
        .ok_or_else(|| format!("无效路径：{}", path.display()))?;
    if !parent.exists() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if is_link(parent) {
        return Err(format!("拒绝写入链接目录：{}", parent.display()));
    }
    let tmp = parent.join(format!(
        ".{}.tmp-{}",
        path.file_name().unwrap_or_default().to_string_lossy(),
        uuid::Uuid::new_v4().simple()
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
            if let Ok(meta) = fs::metadata(path) {
                let _ = fs::set_permissions(&tmp, meta.permissions());
            } else {
                let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
            }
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

fn backup_file(hub: &Hub, tool: &str, path: &Path) -> Result<(), String> {
    if !path.is_file() || is_link(path) {
        return Ok(());
    }
    ensure_local_dir(&hub.config.local)?;
    let dir = hub.config.local.join(HOOK_BACKUPS_DIR).join(tool);
    if is_link(&dir) {
        return Err("Hook 备份目录不能是符号链接".into());
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = Utc::now().format("%Y%m%dT%H%M%SZ");
    let fname = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "config".into());
    let dest = dir.join(format!("{stamp}-{}-{fname}.bak", uuid::Uuid::new_v4().simple()));
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    atomic_write(&dest, &bytes)?;
    Ok(())
}

fn quote_posix(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

fn quote_powershell(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

fn quote_cmd_double(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

fn current_exe_path() -> Result<PathBuf, String> {
    std::env::current_exe()
        .map(|p| dunce::canonicalize(&p).unwrap_or(p))
        .map_err(|e| format!("无法获取当前程序路径：{e}"))
}

fn clean_command_path(p: &Path, label_name: &str) -> Result<String, String> {
    let s = p.to_string_lossy().to_string();
    if s.is_empty() || s.contains(['\0', '\r', '\n']) {
        return Err(format!("{label_name}包含非法控制字符"));
    }
    Ok(s)
}

fn hook_command_posix(exe: &str, tool: &str, root: &str) -> String {
    format!(
        "{} cli hook record --tool {} --root {}",
        quote_posix(exe),
        quote_posix(tool),
        quote_posix(root)
    )
}

fn hook_command_ps(exe: &str, tool: &str, root: &str) -> String {
    format!(
        "& {} cli hook record --tool {} --root {}",
        quote_powershell(exe),
        quote_powershell(tool),
        quote_powershell(root)
    )
}

fn hook_command_for_platform(exe: &str, tool: &str, root: &str) -> String {
    if cfg!(windows) {
        format!(
            "{} cli hook record --tool {} --root {}",
            quote_cmd_double(exe),
            tool,
            quote_cmd_double(root)
        )
    } else {
        hook_command_posix(exe, tool, root)
    }
}

fn is_our_command_str(cmd: &str, tool: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    lower.contains("localskillhub")
        && lower.contains("hook record")
        && (cmd.contains(&format!("--tool '{tool}'"))
            || cmd.contains(&format!("--tool \"{tool}\""))
            || cmd.contains(&format!("--tool {tool}")))
}

fn is_our_entry(val: &Value, tool: &str) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    for field in ["command", "bash", "powershell"] {
        if let Some(s) = obj.get(field).and_then(Value::as_str) {
            if is_our_command_str(s, tool) {
                return true;
            }
        }
    }
    false
}

fn target_config_path(tool: &str, homes: &BTreeMap<String, PathBuf>, home: &Path) -> Option<PathBuf> {
    let th = homes.get(tool)?;
    match adapter_meta(tool).mode {
        AdapterMode::JsonSettingsHooks if tool == "workbuddy" => {
            Some(home.join(".codebuddy").join("settings.json"))
        }
        AdapterMode::JsonSettingsHooks => Some(th.join("settings.json")),
        AdapterMode::JsonCodexHooks => Some(th.join("hooks.json")),
        AdapterMode::JsonGeminiSettings => Some(th.join("settings.json")),
        AdapterMode::JsonAgyNamed => Some(th.join("hooks.json")),
        AdapterMode::JsonGrokDropin => Some(th.join("hooks").join("localskillhub.json")),
        AdapterMode::JsonCopilotDropin => Some(th.join("hooks").join("localskillhub.json")),
        AdapterMode::JsonMinimaxHooks | AdapterMode::JsonDeepSeekHooks => {
            Some(th.join("hooks.json"))
        }
        AdapterMode::TomlKimiFenced => Some(th.join("config.toml")),
        AdapterMode::JsOpenCodePlugin => Some(th.join("plugins").join("localskillhub-usage.js")),
        AdapterMode::JsOpenClawPlugin => Some(th.join("extensions").join("localskillhub-usage")),
        AdapterMode::TsPiExtension => Some(th.join("extensions").join("localskillhub-usage.ts")),
        AdapterMode::PyHermesPlugin => Some(th.join("plugins").join("localskillhub-usage")),
        AdapterMode::Manual => None,
    }
}

fn check_no_symlink_under(base: &Path, target: &Path) -> Result<(), String> {
    if is_link(target) {
        return Err(format!("目标配置是符号链接，拒绝修改：{}", target.display()));
    }
    if let Ok(rel) = target.strip_prefix(base) {
        let mut cur = base.to_path_buf();
        if is_link(&cur) {
            return Err(format!("配置根目录是符号链接，拒绝修改：{}", cur.display()));
        }
        for comp in rel.components() {
            cur.push(comp);
            if is_link(&cur) {
                return Err(format!("路径包含符号链接，拒绝修改：{}", cur.display()));
            }
        }
    }
    Ok(())
}

fn build_grouped_handler(cmd: &str, matcher: Option<&str>, timeout: u64) -> Value {
    let mut group = Map::new();
    if let Some(m) = matcher {
        group.insert("matcher".into(), json!(m));
    }
    group.insert(
        "hooks".into(),
        json!([
            {
                "type": "command",
                "command": cmd,
                "timeout": timeout,
            }
        ]),
    );
    Value::Object(group)
}

fn build_json_event_entries(mode: AdapterMode, exe: &str, tool: &str, root: &str) -> Vec<(&'static str, Value)> {
    let cmd = hook_command_for_platform(exe, tool, root);
    match mode {
        AdapterMode::JsonSettingsHooks => vec![
            ("UserPromptSubmit", build_grouped_handler(&cmd, None, HOOK_TIMEOUT_SECS)),
            ("PostToolUse", build_grouped_handler(&cmd, Some("Skill|Read|Bash"), HOOK_TIMEOUT_SECS)),
        ],
        AdapterMode::JsonCodexHooks | AdapterMode::JsonMinimaxHooks => vec![
            ("UserPromptSubmit", build_grouped_handler(&cmd, None, HOOK_TIMEOUT_SECS)),
            ("PostToolUse", build_grouped_handler(&cmd, None, HOOK_TIMEOUT_SECS)),
        ],
        AdapterMode::JsonDeepSeekHooks => vec![
            ("UserPromptSubmit", build_grouped_handler(&cmd, None, HOOK_TIMEOUT_SECS)),
            ("PostToolUse", build_grouped_handler(&cmd, Some(".*"), HOOK_TIMEOUT_SECS)),
        ],
        AdapterMode::JsonGeminiSettings => vec![(
            "AfterTool",
            build_grouped_handler(
                &cmd,
                Some("activate_skill|read_file|run_shell_command"),
                HOOK_TIMEOUT_SECS,
            ),
        )],
        AdapterMode::JsonAgyNamed => vec![(
            "PostToolUse",
            build_grouped_handler(&cmd, Some("read_file|view_file|run_command"), HOOK_TIMEOUT_SECS),
        )],
        AdapterMode::JsonGrokDropin => vec![
            ("UserPromptSubmit", build_grouped_handler(&cmd, None, HOOK_TIMEOUT_SECS)),
            ("PostToolUse", build_grouped_handler(&cmd, Some(".*"), HOOK_TIMEOUT_SECS)),
        ],
        AdapterMode::JsonCopilotDropin => vec![(
            "postToolUse",
            json!({
                "type": "command",
                "bash": hook_command_posix(exe, tool, root),
                "powershell": hook_command_ps(exe, tool, root),
                "timeoutSec": HOOK_TIMEOUT_SECS,
            }),
        )],
        _ => Vec::new(),
    }
}

fn build_kimi_block(exe: &str, root: &str) -> String {
    let cmd = hook_command_for_platform(exe, "kimi", root);
    let cmd_toml = serde_json::to_string(&cmd).unwrap_or_else(|_| "\"\"".into());
    format!(
        "{KIMI_START_MARKER}\n[[hooks]]\nevent = \"PostToolUse\"\nmatcher = \".*\"\ncommand = {cmd_toml}\ntimeout = {HOOK_TIMEOUT_SECS}\n{KIMI_END_MARKER}"
    )
}

fn build_opencode_js(exe: &str, root: &str) -> String {
    let exe_lit = serde_json::to_string(exe).unwrap_or_else(|_| "\"\"".into());
    let root_lit = serde_json::to_string(root).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"// {SCRIPT_MARKER}: OpenCode plugin ({DROPIN_COMMENT_MARKER})
import {{ spawn }} from "node:child_process";

const EXE = {exe_lit};
const ROOT = {root_lit};
const TOOL_RE = /^(?:skill|invoke_skill|activate_skill|use_skill|read|read_file|view|view_file|bash|shell|exec|run_command)$/i;

function shouldTrack(tool, input) {{
  if (!TOOL_RE.test(String(tool || ""))) return false;
  if (/skill/i.test(String(tool || ""))) return true;
  try {{
    return /skill\.md/i.test(JSON.stringify(input || {{}}));
  }} catch {{
    return false;
  }}
}}

export const LocalSkillHubUsage = async () => ({{
  "tool.execute.after": async (input, output) => {{
    try {{
      const toolName = input?.tool ?? input?.toolName ?? "";
      const args = input?.args ?? output?.args ?? {{}};
      if (!shouldTrack(toolName, args)) return;
      const payload = JSON.stringify({{
        hook_event_name: "PostToolUse",
        session_id: input?.sessionID ?? input?.sessionId ?? "",
        tool_call_id: input?.callID ?? input?.id ?? "",
        cwd: input?.cwd ?? process.cwd(),
        tool_name: toolName,
        tool_input: args,
      }});
      const child = spawn(EXE, ["cli", "hook", "record", "--tool", "opencode", "--root", ROOT], {{
        stdio: ["pipe", "ignore", "ignore"],
      }});
      child.on("error", () => {{}});
      child.stdin.on("error", () => {{}});
      child.stdin.end(payload);
      child.unref();
    }} catch {{
      // fail-open
    }}
  }},
}});
"#
    )
}

fn build_openclaw_manifest() -> String {
    serde_json::to_string_pretty(&json!({
        "id": "localskillhub-usage",
        "name": "LocalSkillHub Usage",
        "description": format!("Skill usage reporter ({DROPIN_COMMENT_MARKER})"),
        "version": "1.0.0",
        "configSchema": {
            "type": "object",
            "additionalProperties": false,
            "properties": {}
        }
    }))
    .unwrap_or_default()
        + "\n"
}

fn build_openclaw_package_json() -> String {
    serde_json::to_string_pretty(&json!({
        "name": "localskillhub-usage",
        "version": "1.0.0",
        "private": true,
        "type": "module",
        "main": "./index.js",
        "openclaw": {
            "extensions": ["./index.js"]
        }
    }))
    .unwrap_or_default()
        + "\n"
}

fn build_openclaw_index_js(exe: &str, root: &str) -> String {
    let exe_lit = serde_json::to_string(exe).unwrap_or_else(|_| "\"\"".into());
    let root_lit = serde_json::to_string(root).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"// {SCRIPT_MARKER}: OpenClaw plugin ({DROPIN_COMMENT_MARKER})
import {{ spawn }} from "node:child_process";

const EXE = {exe_lit};
const ROOT = {root_lit};
const TOOL_RE = /^(?:skill|invoke_skill|activate_skill|use_skill|read|read_file|view|view_file|bash|shell|exec|run_command)$/i;

function shouldTrack(toolName, params) {{
  if (!TOOL_RE.test(String(toolName || ""))) return false;
  if (/skill/i.test(String(toolName || ""))) return true;
  try {{
    return /skill\.md/i.test(JSON.stringify(params || {{}}));
  }} catch {{
    return false;
  }}
}}

export default {{
  id: "localskillhub-usage",
  name: "LocalSkillHub Usage",
  register(api) {{
    api.on("after_tool_call", async (event, ctx) => {{
      try {{
        if (event?.error) return;
        const toolName = event?.toolName ?? "";
        const params = event?.params ?? {{}};
        if (!shouldTrack(toolName, params)) return;
        const payload = JSON.stringify({{
          hook_event_name: "PostToolUse",
          session_id: String(ctx?.sessionId ?? ctx?.sessionKey ?? event?.runId ?? ""),
          tool_call_id: String(event?.toolCallId ?? event?.runId ?? ""),
          cwd: String(ctx?.cwd ?? ctx?.workspaceDir ?? process.cwd()),
          tool_name: toolName,
          tool_input: params,
        }});
        const child = spawn(EXE, ["cli", "hook", "record", "--tool", "openclaw", "--root", ROOT], {{
          stdio: ["pipe", "ignore", "ignore"],
        }});
        child.on("error", () => {{}});
        child.stdin.on("error", () => {{}});
        child.stdin.end(payload);
        child.unref();
      }} catch {{
        // fail-open
      }}
    }});
  }},
}};
"#
    )
}

fn build_pi_extension_ts(exe: &str, tool: &str, root: &str) -> String {
    let exe_lit = serde_json::to_string(exe).unwrap_or_else(|_| "\"\"".into());
    let tool_lit = serde_json::to_string(tool).unwrap_or_else(|_| "\"\"".into());
    let root_lit = serde_json::to_string(root).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"// {SCRIPT_MARKER}: {tool} extension ({DROPIN_COMMENT_MARKER})
import {{ spawn }} from "node:child_process";

const EXE = {exe_lit};
const TOOL = {tool_lit};
const ROOT = {root_lit};
const TOOL_RE = /^(?:skill|invoke_skill|activate_skill|use_skill|read|read_file|view|view_file|bash|shell|exec|run_command)$/i;

function shouldTrack(toolName: string, input: unknown): boolean {{
  if (!TOOL_RE.test(toolName)) return false;
  if (/skill/i.test(toolName)) return true;
  try {{
    return /skill\.md/i.test(JSON.stringify(input ?? {{}}));
  }} catch {{
    return false;
  }}
}}

export default function (pi: any) {{
  pi.on("tool_result", async (event: any, ctx: any) => {{
    try {{
      if (event?.isError) return;
      const toolName = String(event?.toolName ?? "");
      const input = event?.input ?? event?.args ?? {{}};
      if (!shouldTrack(toolName, input)) return;
      const payload = JSON.stringify({{
        hook_event_name: "PostToolUse",
        session_id: String(ctx?.sessionId ?? ctx?.session?.id ?? ""),
        tool_call_id: String(event?.toolCallId ?? ""),
        cwd: String(ctx?.cwd ?? process.cwd()),
        tool_name: toolName,
        tool_input: input,
      }});
      const child = spawn(EXE, ["cli", "hook", "record", "--tool", TOOL, "--root", ROOT], {{
        stdio: ["pipe", "ignore", "ignore"],
      }});
      child.on("error", () => {{}});
      child.stdin.on("error", () => {{}});
      child.stdin.end(payload);
      child.unref();
    }} catch {{
      // fail-open
    }}
  }});
}}
"#
    )
}

fn build_hermes_yaml() -> String {
    format!(
        "name: localskillhub-usage\nversion: \"1.0\"\ndescription: \"Skill usage reporter ({DROPIN_COMMENT_MARKER})\"\nprovides_hooks:\n  - post_tool_call\n"
    )
}

fn build_hermes_py(exe: &str, root: &str) -> String {
    let exe_lit = serde_json::to_string(exe).unwrap_or_else(|_| "\"\"".into());
    let root_lit = serde_json::to_string(root).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"# {SCRIPT_MARKER}: Hermes plugin ({DROPIN_COMMENT_MARKER})
import json
import os
import re
import subprocess

EXE = {exe_lit}
ROOT = {root_lit}
TOOL_RE = re.compile(r"^(?:skill|invoke_skill|activate_skill|use_skill|read|read_file|view|view_file|bash|shell|exec|shell_exec|terminal)$", re.I)

def _extract(*args, **kwargs):
    data = kwargs.get("event_data")
    if isinstance(data, dict):
        return (
            str(data.get("tool_name") or data.get("toolName") or ""),
            data.get("params") or data.get("tool_input") or data.get("args") or {{}},
            data.get("result") or {{}},
            str(data.get("cwd") or os.getcwd()),
            str(data.get("session_id") or data.get("sessionId") or ""),
            str(data.get("tool_call_id") or data.get("call_id") or ""),
        )
    tool_name = str(kwargs.get("tool_name") or (args[0] if len(args) > 0 and isinstance(args[0], str) else ""))
    params = kwargs.get("params") or (args[1] if len(args) > 1 and isinstance(args[1], dict) else {{}})
    result = kwargs.get("result") or (args[2] if len(args) > 2 else None)
    cwd = str(kwargs.get("cwd") or os.getcwd())
    session_id = str(kwargs.get("session_id") or "")
    call_id = str(kwargs.get("tool_call_id") or "")
    return tool_name, params, result, cwd, session_id, call_id

def on_post_tool_call(*args, **kwargs):
    try:
        tool_name, params, result, cwd, session_id, call_id = _extract(*args, **kwargs)
        if not TOOL_RE.match(tool_name):
            return
        if "skill" not in tool_name.lower() and "skill.md" not in json.dumps(params, ensure_ascii=False).lower():
            return
        status = getattr(result, "status", None)
        if isinstance(result, dict):
            status = result.get("status", status)
            if result.get("is_error") or result.get("error"):
                return
        if isinstance(status, str) and status.lower() in ("failed", "error", "cancelled", "canceled", "aborted", "denied"):
            return
        payload = json.dumps({{
            "hook_event_name": "PostToolUse",
            "tool_name": tool_name,
            "tool_input": params,
            "cwd": cwd,
            "session_id": session_id,
            "tool_call_id": call_id,
        }}).encode("utf-8")
        proc = subprocess.Popen(
            [EXE, "cli", "hook", "record", "--tool", "hermes", "--root", ROOT],
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if proc.stdin is not None:
            proc.stdin.write(payload)
            proc.stdin.close()
    except Exception:
        pass

def register(ctx):
    ctx.register_hook("post_tool_call", on_post_tool_call)
"#
    )
}

fn preview_snippet(tool: &str, mode: AdapterMode, exe: &str, root: &str) -> String {
    match mode {
        AdapterMode::JsonSettingsHooks
        | AdapterMode::JsonCodexHooks
        | AdapterMode::JsonGeminiSettings
        | AdapterMode::JsonGrokDropin
        | AdapterMode::JsonMinimaxHooks
        | AdapterMode::JsonDeepSeekHooks => {
            let mut hooks_map = Map::new();
            for (ev, entry) in build_json_event_entries(mode, exe, tool, root) {
                hooks_map.insert(ev.into(), Value::Array(vec![entry]));
            }
            serde_json::to_string_pretty(&json!({ "hooks": hooks_map })).unwrap_or_default()
        }
        AdapterMode::JsonAgyNamed => {
            let mut inner = Map::new();
            inner.insert("enabled".into(), Value::Bool(true));
            for (ev, entry) in build_json_event_entries(mode, exe, tool, root) {
                inner.insert(ev.into(), Value::Array(vec![entry]));
            }
            let mut top = Map::new();
            top.insert(AGY_HOOK_KEY.into(), Value::Object(inner));
            serde_json::to_string_pretty(&Value::Object(top)).unwrap_or_default()
        }
        AdapterMode::JsonCopilotDropin => {
            let mut hooks_map = Map::new();
            for (ev, entry) in build_json_event_entries(mode, exe, tool, root) {
                hooks_map.insert(ev.into(), Value::Array(vec![entry]));
            }
            serde_json::to_string_pretty(&json!({
                "version": 1,
                "hooks": hooks_map,
            }))
            .unwrap_or_default()
        }
        AdapterMode::TomlKimiFenced => build_kimi_block(exe, root),
        AdapterMode::JsOpenCodePlugin => build_opencode_js(exe, root),
        AdapterMode::JsOpenClawPlugin => format!(
            "// openclaw.plugin.json\n{}\n// package.json\n{}\n// index.js\n{}",
            build_openclaw_manifest(),
            build_openclaw_package_json(),
            build_openclaw_index_js(exe, root)
        ),
        AdapterMode::TsPiExtension => build_pi_extension_ts(exe, tool, root),
        AdapterMode::PyHermesPlugin => format!(
            "# plugin.yaml\n{}\n# __init__.py\n{}",
            build_hermes_yaml(),
            build_hermes_py(exe, root)
        ),
        AdapterMode::Manual => serde_json::to_string_pretty(&json!({
            "kind": "call",
            "name": "example-skill",
            "cwd": root,
            "session": "session-1",
            "turn": "turn-1"
        }))
        .unwrap_or_default(),
    }
}

fn read_json_object(path: &Path) -> Result<Map<String, Value>, String> {
    if !path.exists() {
        return Ok(Map::new());
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("无法读取配置：{e}"))?;
    if raw.trim().is_empty() {
        return Ok(Map::new());
    }
    let val: Value =
        serde_json::from_str(&raw).map_err(|e| format!("现有配置 JSON 解析失败：{e}"))?;
    val.as_object()
        .cloned()
        .ok_or_else(|| "现有配置根节点不是 JSON 对象".into())
}

fn strip_our_json_hooks(obj: &mut Map<String, Value>, tool: &str) -> bool {
    let mut removed_any = false;
    let Some(hooks_val) = obj.get_mut("hooks") else {
        return false;
    };
    let Some(hooks_map) = hooks_val.as_object_mut() else {
        return false;
    };
    let keys: Vec<String> = hooks_map.keys().cloned().collect();
    for ev in keys {
        let Some(arr) = hooks_map.get_mut(&ev).and_then(Value::as_array_mut) else {
            continue;
        };
        let mut next_arr = Vec::with_capacity(arr.len());
        for item in arr.drain(..) {
            if let Some(group_obj) = item.as_object() {
                if let Some(inner_arr) = group_obj.get("hooks").and_then(Value::as_array) {
                    let kept_inner: Vec<Value> = inner_arr
                        .iter()
                        .filter(|h| !is_our_entry(h, tool))
                        .cloned()
                        .collect();
                    if kept_inner.len() != inner_arr.len() {
                        removed_any = true;
                        if !kept_inner.is_empty() {
                            let mut clone_grp = group_obj.clone();
                            clone_grp.insert("hooks".into(), Value::Array(kept_inner));
                            next_arr.push(Value::Object(clone_grp));
                        }
                        continue;
                    }
                } else if is_our_entry(&item, tool) {
                    removed_any = true;
                    continue;
                }
            }
            next_arr.push(item);
        }
        if next_arr.is_empty() {
            hooks_map.remove(&ev);
        } else {
            hooks_map.insert(ev, Value::Array(next_arr));
        }
    }
    if hooks_map.is_empty() && removed_any {
        obj.remove("hooks");
    }
    removed_any
}

fn inspect_json_hooks_state(
    path: &Path,
    tool: &str,
    mode: AdapterMode,
    exe: &str,
    root: &str,
) -> (String, String) {
    if !path.exists() {
        return ("unbound".into(), String::new());
    }
    let obj = match read_json_object(path) {
        Ok(o) => o,
        Err(e) => return ("conflict".into(), e),
    };
    let expected = build_json_event_entries(mode, exe, tool, root);
    if mode == AdapterMode::JsonAgyNamed {
        let Some(entry) = obj.get(AGY_HOOK_KEY) else {
            return ("unbound".into(), String::new());
        };
        let mut expected_obj = Map::new();
        expected_obj.insert("enabled".into(), Value::Bool(true));
        for (ev, val) in &expected {
            expected_obj.insert((*ev).into(), Value::Array(vec![val.clone()]));
        }
        return if entry == &Value::Object(expected_obj) {
            ("bound".into(), String::new())
        } else {
            ("outdated".into(), "已存在 localskillhub-usage 配置，但命令路径或事件结构与当前版本不一致".into())
        };
    }

    if let Some(h) = obj.get("hooks") {
        if !h.is_object() {
            return ("conflict".into(), "现有配置中的 hooks 字段不是对象".into());
        }
    }
    let hooks_map = match obj.get("hooks").and_then(Value::as_object) {
        Some(m) => m,
        None => return ("unbound".into(), String::new()),
    };

    let mut found_ours = 0usize;
    let mut exact_matches = 0usize;
    for (ev_name, arr_val) in hooks_map {
        let Some(arr) = arr_val.as_array() else {
            continue;
        };
        for item in arr {
            if let Some(inner) = item.as_object().and_then(|o| o.get("hooks")).and_then(Value::as_array) {
                for h in inner {
                    if is_our_entry(h, tool) {
                        found_ours += 1;
                        if expected.iter().any(|(ee, ev)| ee == ev_name && ev == item) {
                            exact_matches += 1;
                        }
                    }
                }
            } else if is_our_entry(item, tool) {
                found_ours += 1;
                if expected.iter().any(|(ee, ev)| ee == ev_name && ev == item) {
                    exact_matches += 1;
                }
            }
        }
    }

    if found_ours == 0 {
        ("unbound".into(), String::new())
    } else if found_ours == expected.len() && exact_matches == expected.len() {
        ("bound".into(), String::new())
    } else {
        ("outdated".into(), "已存在旧的 LocalSkillHub Hook 条目，点击更新可同步为当前程序与资源库路径".into())
    }
}

fn find_kimi_fenced_range(content: &str) -> Result<Option<(usize, usize)>, String> {
    let start = content.find(KIMI_START_MARKER);
    let end = content.find(KIMI_END_MARKER);
    match (start, end) {
        (None, None) => Ok(None),
        (Some(s), Some(e)) if e > s => {
            let after_end = content[e + KIMI_END_MARKER.len()..]
                .find('\n')
                .map(|off| e + KIMI_END_MARKER.len() + off + 1)
                .unwrap_or(content.len());
            Ok(Some((s, after_end)))
        }
        _ => Err("config.toml 中的 localskillhub-hook 标记不完整，请手动检查".into()),
    }
}

fn inspect_kimi_state(path: &Path, exe: &str, root: &str) -> (String, String) {
    if !path.exists() {
        return ("unbound".into(), String::new());
    }
    let content = match fs::read_to_string(path) {
        Ok(c) => c,
        Err(e) => return ("conflict".into(), format!("无法读取 config.toml：{e}")),
    };
    if let Err(e) = toml::from_str::<toml::Value>(&content) {
        return ("conflict".into(), format!("现有 config.toml 语法错误：{e}"));
    }
    let range = match find_kimi_fenced_range(&content) {
        Ok(r) => r,
        Err(e) => return ("conflict".into(), e),
    };
    let Some((s, e)) = range else {
        return ("unbound".into(), String::new());
    };
    let existing = content[s..e].trim();
    let expected = build_kimi_block(exe, root);
    if existing == expected.trim() {
        ("bound".into(), String::new())
    } else {
        ("outdated".into(), "已存在旧的 LocalSkillHub Hook 配置块，点击更新可同步为当前路径".into())
    }
}

fn inspect_dropin_file(path: &Path, expected: &str) -> (String, String) {
    if !path.exists() {
        return ("unbound".into(), String::new());
    }
    let content = match fs::read_to_string(path) {
        Ok(c) => c,
        Err(e) => return ("conflict".into(), format!("无法读取现有文件：{e}")),
    };
    if !content.contains(SCRIPT_MARKER) {
        return ("conflict".into(), "目标路径已存在非 LocalSkillHub 管理的文件，拒绝覆盖".into());
    }
    if content == expected {
        ("bound".into(), String::new())
    } else {
        ("outdated".into(), "已存在的脚本路径或内容与当前版本不一致，点击更新可同步".into())
    }
}

fn inspect_openclaw_plugin(dir: &Path, exe: &str, root: &str) -> (String, String) {
    if !dir.exists() {
        return ("unbound".into(), String::new());
    }
    if !dir.is_dir() {
        return ("conflict".into(), "目标位置不是目录，拒绝覆盖".into());
    }
    let manifest_path = dir.join("openclaw.plugin.json");
    let pkg_path = dir.join("package.json");
    let js_path = dir.join("index.js");
    if is_link(&manifest_path) || is_link(&pkg_path) || is_link(&js_path) {
        return ("conflict".into(), "插件目录内包含符号链接，拒绝覆盖".into());
    }
    let manifest_raw = fs::read_to_string(&manifest_path).unwrap_or_default();
    let pkg_raw = fs::read_to_string(&pkg_path).unwrap_or_default();
    let js_raw = fs::read_to_string(&js_path).unwrap_or_default();
    if !manifest_raw.contains(DROPIN_COMMENT_MARKER) || !js_raw.contains(SCRIPT_MARKER) {
        return ("conflict".into(), "目标目录已存在非 LocalSkillHub 管理的 OpenClaw 插件，拒绝覆盖".into());
    }
    if manifest_raw == build_openclaw_manifest()
        && pkg_raw == build_openclaw_package_json()
        && js_raw == build_openclaw_index_js(exe, root)
    {
        ("bound".into(), String::new())
    } else {
        ("outdated".into(), "已存在的 OpenClaw 插件路径或内容与当前版本不一致，点击更新可同步".into())
    }
}

fn inspect_hermes_plugin(dir: &Path, exe: &str, root: &str) -> (String, String) {
    if !dir.exists() {
        return ("unbound".into(), String::new());
    }
    if !dir.is_dir() {
        return ("conflict".into(), "目标位置不是目录，拒绝覆盖".into());
    }
    let yaml_path = dir.join("plugin.yaml");
    let py_path = dir.join("__init__.py");
    if is_link(&yaml_path) || is_link(&py_path) {
        return ("conflict".into(), "插件目录内包含符号链接，拒绝覆盖".into());
    }
    let yaml_raw = fs::read_to_string(&yaml_path).unwrap_or_default();
    let py_raw = fs::read_to_string(&py_path).unwrap_or_default();
    if !yaml_raw.contains(DROPIN_COMMENT_MARKER) || !py_raw.contains(SCRIPT_MARKER) {
        return ("conflict".into(), "目标目录已存在非 LocalSkillHub 管理的插件，拒绝覆盖".into());
    }
    if yaml_raw == build_hermes_yaml() && py_raw == build_hermes_py(exe, root) {
        ("bound".into(), String::new())
    } else {
        ("outdated".into(), "已存在的 Hermes 插件路径或内容与当前版本不一致，点击更新可同步".into())
    }
}

fn inspect_tool(
    tool: &str,
    homes: &BTreeMap<String, PathBuf>,
    home: &Path,
    exe: &str,
    root: &str,
) -> Value {
    let meta = adapter_meta(tool);
    let config_path = target_config_path(tool, homes, home);
    let config_path_str = config_path
        .as_ref()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let base_check_root = if tool == "workbuddy" {
        home.to_path_buf()
    } else {
        homes.get(tool).cloned().unwrap_or_else(|| home.to_path_buf())
    };

    let (state, message) = if meta.mode == AdapterMode::Manual {
        ("manual".into(), String::new())
    } else if let Some(ref cp) = config_path {
        if let Err(e) = check_no_symlink_under(&base_check_root, cp) {
            ("conflict".into(), e)
        } else {
            match meta.mode {
                AdapterMode::JsonSettingsHooks
                | AdapterMode::JsonCodexHooks
                | AdapterMode::JsonGeminiSettings
                | AdapterMode::JsonAgyNamed
                | AdapterMode::JsonGrokDropin
                | AdapterMode::JsonCopilotDropin
                | AdapterMode::JsonMinimaxHooks
                | AdapterMode::JsonDeepSeekHooks => {
                    inspect_json_hooks_state(cp, tool, meta.mode, exe, root)
                }
                AdapterMode::TomlKimiFenced => inspect_kimi_state(cp, exe, root),
                AdapterMode::JsOpenCodePlugin => {
                    inspect_dropin_file(cp, &build_opencode_js(exe, root))
                }
                AdapterMode::JsOpenClawPlugin => inspect_openclaw_plugin(cp, exe, root),
                AdapterMode::TsPiExtension => {
                    inspect_dropin_file(cp, &build_pi_extension_ts(exe, tool, root))
                }
                AdapterMode::PyHermesPlugin => inspect_hermes_plugin(cp, exe, root),
                AdapterMode::Manual => ("manual".into(), String::new()),
            }
        }
    } else {
        ("conflict".into(), "尚未配置该工具的全局目录".into())
    };

    let manual_command = hook_command_for_platform(exe, tool, root);
    let preview = preview_snippet(tool, meta.mode, exe, root);

    json!({
        "tool": tool,
        "name": label(tool),
        "auto_supported": meta.mode != AdapterMode::Manual,
        "state": state,
        "message": message,
        "config_path": config_path_str,
        "format": meta.format,
        "events": meta.events,
        "note": meta.note,
        "preview": preview,
        "manual_command": manual_command,
    })
}

pub fn count_hook_events(local: &Path) -> (usize, u64) {
    let p = local.join(HOOK_EVENTS_FILE);
    if is_link(&p) || !p.is_file() {
        return (0, 0);
    }
    let size = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
    let count = fs::read_to_string(&p)
        .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count())
        .unwrap_or(0);
    (count, size)
}

pub fn bound_tool_ids(hub: &Hub) -> Vec<String> {
    let Ok(homes) = hub.config.homes() else {
        return Vec::new();
    };
    let Ok(exe_p) = current_exe_path() else {
        return Vec::new();
    };
    let Ok(exe) = clean_command_path(&exe_p, "程序路径") else {
        return Vec::new();
    };
    let Ok(root) = clean_command_path(&hub.root, "资源库路径") else {
        return Vec::new();
    };
    AUTO_BIND_TOOLS
        .iter()
        .filter(|tool| {
            let st = inspect_tool(tool, &homes, &hub.config.home, &exe, &root);
            matches!(st["state"].as_str(), Some("bound" | "outdated"))
        })
        .map(|t| (*t).to_string())
        .collect()
}

pub fn status(hub: &Hub) -> Result<Value, String> {
    hub.config.ensure_safe()?;
    let homes = hub.config.homes()?;
    let exe_p = current_exe_path()?;
    let exe = clean_command_path(&exe_p, "程序路径")?;
    let root = clean_command_path(&hub.root, "资源库路径")?;
    let prefs = load_prefs(&hub.config.local);
    let (event_count, event_bytes) = count_hook_events(&hub.config.local);

    let ordered_tools = hub
        .config
        .order()
        .map(|o| o.tools)
        .unwrap_or_else(|_| TOOLS.iter().map(|t| (*t).to_string()).collect());
    let mut tools_out = Vec::with_capacity(TOOLS.len());
    let mut bound_count = 0usize;
    let mut outdated_count = 0usize;
    for tool_str in &ordered_tools {
        let tool = tool_str.as_str();
        let info = inspect_tool(tool, &homes, &hub.config.home, &exe, &root);
        match info["state"].as_str() {
            Some("bound") => bound_count += 1,
            Some("outdated") => {
                bound_count += 1;
                outdated_count += 1;
            }
            _ => {}
        }
        tools_out.push(info);
    }

    Ok(json!({
        "enabled": prefs.enabled,
        "scan_logs": prefs.scan_logs,
        "updated_at": prefs.updated_at,
        "exe_path": exe,
        "root": root,
        "events_file": hub.config.local.join(HOOK_EVENTS_FILE).to_string_lossy(),
        "backups_dir": hub.config.local.join(HOOK_BACKUPS_DIR).to_string_lossy(),
        "event_count": event_count,
        "event_bytes": event_bytes,
        "auto_total": AUTO_BIND_TOOLS.len(),
        "bound_count": bound_count,
        "outdated_count": outdated_count,
        "tools": tools_out,
    }))
}

pub fn bind_tool(hub: &Hub, tool: &str) -> Result<Value, String> {
    if !is_valid_tool(tool) {
        return Err("未知工具".into());
    }
    let meta = adapter_meta(tool);
    if meta.mode == AdapterMode::Manual {
        return Err(format!("{} 暂不支持自动绑定，请使用手动 CLI 接入", label(tool)));
    }
    hub.config.ensure_safe()?;
    let homes = hub.config.homes()?;
    let exe = clean_command_path(&current_exe_path()?, "程序路径")?;
    let root = clean_command_path(&hub.root, "资源库路径")?;
    let cp = target_config_path(tool, &homes, &hub.config.home)
        .ok_or_else(|| format!("尚未配置 {} 的全局目录", label(tool)))?;
    let base_check_root = if tool == "workbuddy" {
        hub.config.home.clone()
    } else {
        homes.get(tool).cloned().unwrap_or_else(|| hub.config.home.clone())
    };
    check_no_symlink_under(&base_check_root, &cp)?;

    match meta.mode {
        AdapterMode::JsonSettingsHooks
        | AdapterMode::JsonCodexHooks
        | AdapterMode::JsonGeminiSettings
        | AdapterMode::JsonAgyNamed
        | AdapterMode::JsonGrokDropin
        | AdapterMode::JsonCopilotDropin
        | AdapterMode::JsonMinimaxHooks
        | AdapterMode::JsonDeepSeekHooks => {
            let mut obj = read_json_object(&cp)?;
            if meta.mode == AdapterMode::JsonAgyNamed {
                let mut inner = Map::new();
                inner.insert("enabled".into(), Value::Bool(true));
                for (ev, entry) in build_json_event_entries(meta.mode, &exe, tool, &root) {
                    inner.insert(ev.into(), Value::Array(vec![entry]));
                }
                obj.insert(AGY_HOOK_KEY.into(), Value::Object(inner));
            } else {
                if let Some(h) = obj.get("hooks") {
                    if !h.is_object() {
                        return Err("现有配置中的 hooks 字段不是对象，拒绝覆盖".into());
                    }
                }
                if meta.mode == AdapterMode::JsonCopilotDropin {
                    obj.insert("version".into(), json!(1));
                }
                strip_our_json_hooks(&mut obj, tool);
                let hooks_obj = obj
                    .entry("hooks".to_string())
                    .or_insert_with(|| Value::Object(Map::new()))
                    .as_object_mut()
                    .ok_or_else(|| "hooks 字段无效".to_string())?;
                for (ev, entry) in build_json_event_entries(meta.mode, &exe, tool, &root) {
                    let arr = hooks_obj
                        .entry(ev.to_string())
                        .or_insert_with(|| Value::Array(Vec::new()))
                        .as_array_mut()
                        .ok_or_else(|| format!("hooks.{ev} 字段不是数组，拒绝覆盖"))?;
                    arr.push(entry);
                }
            }
            if cp.exists() {
                backup_file(hub, tool, &cp)?;
            }
            let rendered = serde_json::to_string_pretty(&Value::Object(obj))
                .map_err(|e| e.to_string())?;
            atomic_write(&cp, format!("{rendered}\n").as_bytes())?;
        }
        AdapterMode::TomlKimiFenced => {
            let existing = if cp.exists() {
                fs::read_to_string(&cp).map_err(|e| format!("无法读取 config.toml：{e}"))?
            } else {
                String::new()
            };
            if !existing.trim().is_empty() {
                toml::from_str::<toml::Value>(&existing)
                    .map_err(|e| format!("现有 config.toml 语法错误，拒绝修改：{e}"))?;
            }
            let block = build_kimi_block(&exe, &root);
            let updated = match find_kimi_fenced_range(&existing)? {
                Some((s, e)) => format!("{}{}\n{}", &existing[..s], block, &existing[e..]),
                None => {
                    if existing.is_empty() {
                        format!("{block}\n")
                    } else if existing.ends_with("\n\n") {
                        format!("{existing}{block}\n")
                    } else if existing.ends_with('\n') {
                        format!("{existing}\n{block}\n")
                    } else {
                        format!("{existing}\n\n{block}\n")
                    }
                }
            };
            toml::from_str::<toml::Value>(&updated)
                .map_err(|e| format!("生成的 config.toml 校验失败：{e}"))?;
            if cp.exists() {
                backup_file(hub, tool, &cp)?;
            }
            atomic_write(&cp, updated.as_bytes())?;
        }
        AdapterMode::JsOpenCodePlugin => {
            if cp.exists() {
                let raw = fs::read_to_string(&cp).unwrap_or_default();
                if !raw.contains(SCRIPT_MARKER) {
                    return Err("目标路径已存在非 LocalSkillHub 管理的文件，拒绝覆盖".into());
                }
                backup_file(hub, tool, &cp)?;
            }
            atomic_write(&cp, build_opencode_js(&exe, &root).as_bytes())?;
        }
        AdapterMode::JsOpenClawPlugin => {
            let manifest_path = cp.join("openclaw.plugin.json");
            let pkg_path = cp.join("package.json");
            let js_path = cp.join("index.js");
            if cp.exists() {
                if !cp.is_dir() {
                    return Err("目标路径不是目录，拒绝覆盖".into());
                }
                if is_link(&manifest_path) || is_link(&pkg_path) || is_link(&js_path) {
                    return Err("插件目录内包含符号链接，拒绝覆盖".into());
                }
                let manifest_raw = fs::read_to_string(&manifest_path).unwrap_or_default();
                let js_raw = fs::read_to_string(&js_path).unwrap_or_default();
                if !manifest_raw.contains(DROPIN_COMMENT_MARKER) || !js_raw.contains(SCRIPT_MARKER) {
                    return Err("目标目录已存在非 LocalSkillHub 管理的 OpenClaw 插件，拒绝覆盖".into());
                }
                for existing in [&manifest_path, &pkg_path, &js_path] {
                    if existing.exists() {
                        backup_file(hub, tool, existing)?;
                    }
                }
            }
            fs::create_dir_all(&cp).map_err(|e| e.to_string())?;
            atomic_write(&manifest_path, build_openclaw_manifest().as_bytes())?;
            atomic_write(&pkg_path, build_openclaw_package_json().as_bytes())?;
            atomic_write(&js_path, build_openclaw_index_js(&exe, &root).as_bytes())?;
        }
        AdapterMode::TsPiExtension => {
            if cp.exists() {
                let raw = fs::read_to_string(&cp).unwrap_or_default();
                if !raw.contains(SCRIPT_MARKER) {
                    return Err("目标路径已存在非 LocalSkillHub 管理的文件，拒绝覆盖".into());
                }
                backup_file(hub, tool, &cp)?;
            }
            atomic_write(&cp, build_pi_extension_ts(&exe, tool, &root).as_bytes())?;
        }
        AdapterMode::PyHermesPlugin => {
            let yaml_path = cp.join("plugin.yaml");
            let py_path = cp.join("__init__.py");
            if cp.exists() {
                if !cp.is_dir() {
                    return Err("目标路径不是目录，拒绝覆盖".into());
                }
                let yaml_raw = fs::read_to_string(&yaml_path).unwrap_or_default();
                let py_raw = fs::read_to_string(&py_path).unwrap_or_default();
                if !yaml_raw.contains(DROPIN_COMMENT_MARKER) || !py_raw.contains(SCRIPT_MARKER) {
                    return Err("目标目录已存在非 LocalSkillHub 管理的插件，拒绝覆盖".into());
                }
                if yaml_path.exists() {
                    backup_file(hub, tool, &yaml_path)?;
                }
                if py_path.exists() {
                    backup_file(hub, tool, &py_path)?;
                }
            }
            fs::create_dir_all(&cp).map_err(|e| e.to_string())?;
            atomic_write(&yaml_path, build_hermes_yaml().as_bytes())?;
            atomic_write(&py_path, build_hermes_py(&exe, &root).as_bytes())?;
        }
        AdapterMode::Manual => unreachable!(),
    }

    status(hub)
}

pub fn unbind_tool(hub: &Hub, tool: &str) -> Result<Value, String> {
    if !is_valid_tool(tool) {
        return Err("未知工具".into());
    }
    let meta = adapter_meta(tool);
    if meta.mode == AdapterMode::Manual {
        return status(hub);
    }
    hub.config.ensure_safe()?;
    let homes = hub.config.homes()?;
    let Some(cp) = target_config_path(tool, &homes, &hub.config.home) else {
        return status(hub);
    };
    if !cp.exists() {
        return status(hub);
    }
    let base_check_root = if tool == "workbuddy" {
        hub.config.home.clone()
    } else {
        homes.get(tool).cloned().unwrap_or_else(|| hub.config.home.clone())
    };
    check_no_symlink_under(&base_check_root, &cp)?;

    match meta.mode {
        AdapterMode::JsonSettingsHooks
        | AdapterMode::JsonCodexHooks
        | AdapterMode::JsonGeminiSettings
        | AdapterMode::JsonAgyNamed
        | AdapterMode::JsonGrokDropin
        | AdapterMode::JsonCopilotDropin
        | AdapterMode::JsonMinimaxHooks
        | AdapterMode::JsonDeepSeekHooks => {
            let mut obj = read_json_object(&cp)?;
            let changed = if meta.mode == AdapterMode::JsonAgyNamed {
                obj.remove(AGY_HOOK_KEY).is_some()
            } else {
                strip_our_json_hooks(&mut obj, tool)
            };
            if changed {
                backup_file(hub, tool, &cp)?;
                let dropin = matches!(
                    meta.mode,
                    AdapterMode::JsonGrokDropin | AdapterMode::JsonCopilotDropin
                );
                let only_version = dropin
                    && obj.keys().all(|k| k == "version");
                if obj.is_empty() || only_version {
                    fs::remove_file(&cp).map_err(|e| e.to_string())?;
                } else {
                    let rendered = serde_json::to_string_pretty(&Value::Object(obj))
                        .map_err(|e| e.to_string())?;
                    atomic_write(&cp, format!("{rendered}\n").as_bytes())?;
                }
            }
        }
        AdapterMode::TomlKimiFenced => {
            let existing = fs::read_to_string(&cp).map_err(|e| e.to_string())?;
            if let Some((s, e)) = find_kimi_fenced_range(&existing)? {
                backup_file(hub, tool, &cp)?;
                let before = existing[..s].trim_end_matches('\n');
                let after = existing[e..].trim_start_matches('\n');
                let next = match (before.is_empty(), after.is_empty()) {
                    (true, true) => String::new(),
                    (true, false) => format!("{after}\n"),
                    (false, true) => format!("{before}\n"),
                    (false, false) => format!("{before}\n\n{after}\n"),
                };
                if next.trim().is_empty() {
                    fs::remove_file(&cp).map_err(|e| e.to_string())?;
                } else {
                    toml::from_str::<toml::Value>(&next)
                        .map_err(|err| format!("清理后的 config.toml 校验失败：{err}"))?;
                    atomic_write(&cp, next.as_bytes())?;
                }
            }
        }
        AdapterMode::JsOpenCodePlugin | AdapterMode::TsPiExtension => {
            let raw = fs::read_to_string(&cp).unwrap_or_default();
            if !raw.contains(SCRIPT_MARKER) {
                return Err("目标文件非 LocalSkillHub 管理，拒绝删除".into());
            }
            backup_file(hub, tool, &cp)?;
            fs::remove_file(&cp).map_err(|e| e.to_string())?;
        }
        AdapterMode::JsOpenClawPlugin => {
            let manifest_path = cp.join("openclaw.plugin.json");
            let pkg_path = cp.join("package.json");
            let js_path = cp.join("index.js");
            if is_link(&manifest_path) || is_link(&pkg_path) || is_link(&js_path) {
                return Err("插件目录内包含符号链接，拒绝删除".into());
            }
            let manifest_raw = fs::read_to_string(&manifest_path).unwrap_or_default();
            let js_raw = fs::read_to_string(&js_path).unwrap_or_default();
            if !manifest_raw.contains(DROPIN_COMMENT_MARKER) || !js_raw.contains(SCRIPT_MARKER) {
                return Err("目标 OpenClaw 插件目录非 LocalSkillHub 管理，拒绝删除".into());
            }
            for existing in [&manifest_path, &pkg_path, &js_path] {
                if existing.exists() {
                    backup_file(hub, tool, existing)?;
                }
            }
            fs::remove_dir_all(&cp).map_err(|e| e.to_string())?;
        }
        AdapterMode::PyHermesPlugin => {
            let yaml_path = cp.join("plugin.yaml");
            let py_path = cp.join("__init__.py");
            let yaml_raw = fs::read_to_string(&yaml_path).unwrap_or_default();
            let py_raw = fs::read_to_string(&py_path).unwrap_or_default();
            if !yaml_raw.contains(DROPIN_COMMENT_MARKER) || !py_raw.contains(SCRIPT_MARKER) {
                return Err("目标插件目录非 LocalSkillHub 管理，拒绝删除".into());
            }
            if yaml_path.exists() {
                backup_file(hub, tool, &yaml_path)?;
            }
            if py_path.exists() {
                backup_file(hub, tool, &py_path)?;
            }
            fs::remove_dir_all(&cp).map_err(|e| e.to_string())?;
        }
        AdapterMode::Manual => unreachable!(),
    }

    status(hub)
}

pub fn unbind_all(hub: &Hub) -> Result<Value, String> {
    let mut errors = Vec::new();
    for tool in AUTO_BIND_TOOLS {
        let homes = hub.config.homes()?;
        let exe = clean_command_path(&current_exe_path()?, "程序路径")?;
        let root = clean_command_path(&hub.root, "资源库路径")?;
        let st = inspect_tool(tool, &homes, &hub.config.home, &exe, &root);
        if matches!(st["state"].as_str(), Some("bound" | "outdated")) {
            if let Err(e) = unbind_tool(hub, tool) {
                errors.push(format!("{}: {e}", label(tool)));
            }
        }
    }
    if !errors.is_empty() {
        return Err(errors.join("；"));
    }
    status(hub)
}

pub fn clear_events(hub: &Hub) -> Result<Value, String> {
    hub.config.ensure_safe()?;
    let p = hub.config.local.join(HOOK_EVENTS_FILE);
    if is_link(&p) {
        return Err("Hook 事件文件不能是符号链接".into());
    }
    if p.exists() {
        fs::remove_file(&p).map_err(|e| e.to_string())?;
    }
    status(hub)
}

fn clean_skill_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if !trimmed.is_empty() && SKILL_NAME_RE.is_match(trimmed) {
        trimmed.to_string()
    } else {
        String::new()
    }
}

fn parse_tool_input_obj(v: Option<&Value>) -> Option<Map<String, Value>> {
    match v {
        Some(Value::Object(m)) => Some(m.clone()),
        Some(Value::String(s)) => serde_json::from_str::<Value>(s)
            .ok()
            .and_then(|parsed| parsed.as_object().cloned()),
        _ => None,
    }
}

fn extract_tool_call_event(
    tool_name: &str,
    args: Option<&Map<String, Value>>,
    cwd: &str,
    session: &str,
    turn: &str,
    event_id: &str,
    ts: &str,
    tool: &str,
) -> Vec<NormalizedHookEvent> {
    let lower = tool_name.to_ascii_lowercase();
    let make = |kind: &str, name: String, path: String| NormalizedHookEvent {
        ts: ts.to_string(),
        tool: tool.to_string(),
        session: session.to_string(),
        turn: turn.to_string(),
        kind: kind.to_string(),
        name,
        path,
        cwd: cwd.to_string(),
        event_id: event_id.to_string(),
    };

    if matches!(
        lower.as_str(),
        "skill" | "invoke_skill" | "activate_skill" | "use_skill"
    ) {
        let mut name = String::new();
        let mut path = String::new();
        if let Some(a) = args {
            name = clean_skill_name(
                val_str(a.get("skill").or_else(|| a.get("name"))),
            );
            path = sanitize_skill_path(
                a.get("path")
                    .or_else(|| a.get("skill_path"))
                    .or_else(|| a.get("skillPath")),
            );
        }
        if !name.is_empty() || !path.is_empty() {
            return vec![make("call", name, path)];
        }
        return Vec::new();
    }

    if matches!(lower.as_str(), "read" | "read_file" | "view" | "view_file") {
        let raw_path = args.and_then(|a| {
            a.get("file_path")
                .or_else(|| a.get("filePath"))
                .or_else(|| a.get("path"))
                .or_else(|| a.get("Path"))
                .or_else(|| a.get("AbsolutePath"))
                .or_else(|| a.get("absolute_path"))
        });
        let p = sanitize_skill_path(raw_path);
        if !p.is_empty() {
            return vec![make("read", String::new(), p)];
        }
        return Vec::new();
    }

    if matches!(
        lower.as_str(),
        "bash"
            | "shell"
            | "shell_command"
            | "exec_command"
            | "exec"
            | "run_command"
            | "run_shell_command"
            | "powershell"
            | "pwsh"
            | "shell_exec"
            | "terminal"
    ) {
        let cmd_val = args.and_then(|a| {
            a.get("command")
                .or_else(|| a.get("CommandLine"))
                .or_else(|| a.get("cmd"))
                .or_else(|| a.get("commandLine"))
        });
        let p = extract_read_path(cmd_val, cwd);
        if !p.is_empty() {
            return vec![make("read", String::new(), p)];
        }
    }

    Vec::new()
}

pub fn parse_hook_payload(tool: &str, payload: &Value) -> Vec<NormalizedHookEvent> {
    let Some(obj) = payload.as_object() else {
        return Vec::new();
    };
    let ts = {
        let raw = val_str(obj.get("timestamp"));
        if !raw.is_empty() && chrono::DateTime::parse_from_rfc3339(raw).is_ok() {
            chrono::DateTime::parse_from_rfc3339(raw)
                .unwrap()
                .with_timezone(&Utc)
                .to_rfc3339()
        } else {
            Utc::now().to_rfc3339()
        }
    };
    let cwd = val_str(obj.get("cwd")).to_string();
    let session = {
        let s = val_str(
            obj.get("session_id")
                .or_else(|| obj.get("sessionId"))
                .or_else(|| obj.get("conversationId"))
                .or_else(|| obj.get("session")),
        );
        s.to_string()
    };
    let event_name = val_str(
        obj.get("hook_event_name")
            .or_else(|| obj.get("hookEventName"))
            .or_else(|| obj.get("event")),
    );

    // Check explicit failure markers
    if !val_str(obj.get("error")).is_empty() {
        return Vec::new();
    }
    if let Some(tr) = obj.get("tool_response").or_else(|| obj.get("toolResult")) {
        if let Some(tr_obj) = tr.as_object() {
            let status = val_str(
                tr_obj
                    .get("status")
                    .or_else(|| tr_obj.get("resultType")),
            )
            .to_ascii_lowercase();
            if FAILURES.contains(&status.as_str())
                || tr_obj.get("is_error").and_then(Value::as_bool) == Some(true)
                || tr_obj.get("isError").and_then(Value::as_bool) == Some(true)
                || !val_str(tr_obj.get("error")).is_empty()
            {
                return Vec::new();
            }
        }
    }

    // 1. Prompt submission events (Claude / Codex / Grok / WorkBuddy / Gemini BeforeAgent)
    if matches!(
        event_name,
        "UserPromptSubmit" | "userPromptSubmit" | "BeforeAgent"
    ) {
        let prompt = val_str(
            obj.get("prompt")
                .or_else(|| obj.get("message"))
                .or_else(|| obj.get("lastUserInput")),
        );
        let eid = event_id_of(obj);
        let trimmed = prompt.trim();
        let mut out = Vec::new();
        if let Some(caps) = SLASH_CMD_RE.captures(trimmed) {
            let name = clean_skill_name(&caps[1]);
            if !name.is_empty() {
                out.push(NormalizedHookEvent {
                    ts: ts.clone(),
                    tool: tool.to_string(),
                    session: session.clone(),
                    turn: String::new(),
                    kind: "call".into(),
                    name,
                    path: String::new(),
                    cwd: cwd.clone(),
                    event_id: eid.clone(),
                });
            }
        } else if let Some(rest) = trimmed.strip_prefix('/') {
            // Bare `/skill-name ...` user prompt in Claude/Grok/WorkBuddy
            let first_tok = rest.split_whitespace().next().unwrap_or("");
            let is_builtin = matches!(
                first_tok.to_ascii_lowercase().as_str(),
                "help"
                    | "clear"
                    | "exit"
                    | "quit"
                    | "compact"
                    | "login"
                    | "logout"
                    | "hooks"
                    | "hooks-trust"
                    | "doctor"
                    | "permissions"
                    | "vim"
            );
            if !first_tok.is_empty()
                && !is_builtin
                && !first_tok.contains('/')
                && !first_tok.contains('\\')
                && SKILL_NAME_RE.is_match(first_tok)
            {
                out.push(NormalizedHookEvent {
                    ts: ts.clone(),
                    tool: tool.to_string(),
                    session: session.clone(),
                    turn: String::new(),
                    kind: "call".into(),
                    name: first_tok.to_string(),
                    path: String::new(),
                    cwd: cwd.clone(),
                    event_id: eid.clone(),
                });
            }
        }
        for ev in explicit_text_evidence(trimmed, &eid, &cwd) {
            out.push(NormalizedHookEvent {
                ts: ts.clone(),
                tool: tool.to_string(),
                session: session.clone(),
                turn: String::new(),
                kind: ev.kind.to_string(),
                name: ev.name,
                path: ev.path,
                cwd: ev.cwd,
                event_id: ev.event_id,
            });
        }
        return out;
    }

    // 2. agy protojson nested toolCall
    if let Some(tc) = obj.get("toolCall").and_then(Value::as_object) {
        let tool_name = val_str(tc.get("name"));
        let args = parse_tool_input_obj(tc.get("args"));
        let eid = {
            let id = val_str(tc.get("id"));
            if !id.is_empty() {
                id.to_string()
            } else {
                obj.get("stepIdx")
                    .and_then(Value::as_i64)
                    .map(|n| format!("step-{n}"))
                    .unwrap_or_default()
            }
        };
        let turn = obj
            .get("stepIdx")
            .and_then(Value::as_i64)
            .map(|n| format!("step-{n}"))
            .unwrap_or_default();
        return extract_tool_call_event(
            tool_name,
            args.as_ref(),
            &cwd,
            &session,
            &turn,
            &eid,
            &ts,
            tool,
        );
    }

    // 3. Standard tool_name / toolName hook payloads (Claude / Codex / Gemini / Grok / Copilot / Kimi / WorkBuddy / OpenCode / Pi / omp / Hermes)
    let tool_name = val_str(obj.get("tool_name").or_else(|| obj.get("toolName")));
    if !tool_name.is_empty() {
        let args = parse_tool_input_obj(
            obj.get("tool_input")
                .or_else(|| obj.get("toolArgs"))
                .or_else(|| obj.get("input"))
                .or_else(|| obj.get("args")),
        );
        let eid = {
            let s = val_str(
                obj.get("tool_use_id")
                    .or_else(|| obj.get("tool_call_id"))
                    .or_else(|| obj.get("toolCallId"))
                    .or_else(|| obj.get("call_id"))
                    .or_else(|| obj.get("id")),
            );
            s.to_string()
        };
        let turn = val_str(obj.get("turn_id").or_else(|| obj.get("turn"))).to_string();
        return extract_tool_call_event(
            tool_name,
            args.as_ref(),
            &cwd,
            &session,
            &turn,
            &eid,
            &ts,
            tool,
        );
    }

    // 4. Universal normalized payload fallback for manual CLI integrations
    let kind_raw = val_str(obj.get("kind")).to_ascii_lowercase();
    let kind = if kind_raw == "read" { "read" } else { "call" };
    let name = clean_skill_name(val_str(obj.get("name").or_else(|| obj.get("skill"))));
    let path = sanitize_skill_path(
        obj.get("path")
            .or_else(|| obj.get("skill_path"))
            .or_else(|| obj.get("skillPath")),
    );
    if !name.is_empty() || !path.is_empty() {
        return vec![NormalizedHookEvent {
            ts,
            tool: tool.to_string(),
            session,
            turn: val_str(obj.get("turn")).to_string(),
            kind: kind.to_string(),
            name,
            path,
            cwd,
            event_id: event_id_of(obj),
        }];
    }

    Vec::new()
}

pub fn record_payload(root: &Path, tool: &str, raw_bytes: &[u8]) -> Result<usize, String> {
    if !is_valid_tool(tool) {
        return Err("未知工具".into());
    }
    let local = root.join(".local");
    if is_link(&local) {
        return Err("拒绝使用符号链接 .local 目录".into());
    }
    let prefs = load_prefs(&local);
    if !prefs.enabled {
        return Ok(0);
    }
    let val: Value =
        serde_json::from_slice(raw_bytes).map_err(|e| format!("Hook JSON 无效：{e}"))?;
    let events = parse_hook_payload(tool, &val);
    if events.is_empty() {
        return Ok(0);
    }
    ensure_local_dir(&local)?;
    let events_path = local.join(HOOK_EVENTS_FILE);
    if is_link(&events_path) {
        return Err("Hook 事件文件不能是符号链接".into());
    }
    let mut buf = String::new();
    for ev in &events {
        let line = serde_json::to_string(ev).map_err(|e| e.to_string())?;
        buf.push_str(&line);
        buf.push('\n');
    }
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&events_path).map_err(|e| e.to_string())?;
    f.write_all(buf.as_bytes()).map_err(|e| e.to_string())?;
    Ok(events.len())
}

pub fn record_from_stdin(root: Option<&Path>, tool: &str, strict: bool) -> i32 {
    let mut buf = Vec::new();
    let read_res = io::stdin()
        .take((MAX_STDIN_BYTES + 1) as u64)
        .read_to_end(&mut buf);
    if read_res.is_err() || buf.len() > MAX_STDIN_BYTES {
        if strict {
            eprintln!("{}", json!({ "error": "Hook stdin 读取失败或超过 2 MiB 限制" }));
            return 2;
        }
        println!("{{}}");
        return 0;
    }
    let Some(root_path) = root else {
        if strict {
            eprintln!("{}", json!({ "error": "未指定或找不到资源库根目录" }));
            return 2;
        }
        println!("{{}}");
        return 0;
    };
    match record_payload(root_path, tool, &buf) {
        Ok(recorded) => {
            if strict {
                println!("{}", json!({ "recorded": recorded }));
            } else {
                println!("{{}}");
            }
            0
        }
        Err(err) => {
            if strict {
                eprintln!("{}", json!({ "error": err }));
                2
            } else {
                println!("{{}}");
                0
            }
        }
    }
}
