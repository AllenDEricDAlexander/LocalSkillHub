pub mod hooks;

use chrono::{DateTime, Duration, Local, NaiveTime, TimeZone, Utc};
use percent_encoding::percent_decode_str;
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use crate::catalog::{self, is_link};
use crate::config::tool_profiles::{label as tool_label, TOOLS};
use crate::ops::Hub;

static USAGE_MUTEX: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

pub(crate) static SKILL_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\w@.-]+(?::[\w@.-]+)*$").unwrap());
static SKILL_LINK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^\[\$([\w@.:-]+)\]\(([^()\r\n]+[/\\]SKILL\.md)\)"#).unwrap());
static SKILL_BLOCK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?s)<skill>\s*<name>\s*([^<>\r\n]+?)\s*</name>\s*<path>\s*([^<>\r\n]+?)\s*</path>.*?</skill>",
    )
    .unwrap()
});
pub(crate) static SLASH_CMD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?s)^(?:<command-message>[^<>]*</command-message>\s*)?<command-name>\s*/([^<>\s]+)\s*</command-name>(?:\s*<command-args>.*?</command-args>)?$",
    )
    .unwrap()
});
static ASSIGN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)^([A-Za-z_][A-Za-z0-9_]*)=(.*)$").unwrap());
static VAR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\$([A-Za-z_][A-Za-z0-9_]*)|\$\{([A-Za-z_][A-Za-z0-9_]*)\}").unwrap());
static HEAD_TAIL_SHORT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:-\d+|--(?:lines|bytes)=[+-]?\d+|-(?:n|c)[+-]?\d+)$").unwrap());
static SED_PRINT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:(?:\d+|\$)(?:,(?:\d+|\$))?)?p$").unwrap());

const CALL_TYPES: &[&str] = &[
    "skill_invocation",
    "skillInvocation",
    "SkillInvocation",
    "skill_call",
    "skillCall",
    "SkillCall",
];
const USER_SKILL_TYPES: &[&str] = &[
    "skill_invocation",
    "skillInvocation",
    "SkillInvocation",
    "skill_call",
    "skillCall",
    "SkillCall",
    "skill",
    "skill_reference",
    "skillReference",
];
pub(crate) const FAILURES: &[&str] = &[
    "failed",
    "error",
    "cancelled",
    "canceled",
    "aborted",
    "rejected",
    "denied",
];
const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "ksh", "fish"];
const POWERSHELLS: &[&str] = &["powershell", "pwsh"];

#[derive(Debug, Clone)]
pub struct Evidence {
    pub kind: &'static str,
    pub name: String,
    pub path: String,
    pub cwd: String,
    pub event_id: String,
}

fn hash_key(val: &Value) -> String {
    let s = serde_json::to_string(val).unwrap_or_default();
    hex::encode(Sha256::digest(s.as_bytes()))
}

fn lexical_norm_path(raw: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in raw.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => {
                if cfg!(windows) {
                    out.push(other.as_os_str().to_string_lossy().to_lowercase());
                } else {
                    out.push(other.as_os_str());
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        for alias in ["var", "tmp", "etc"] {
            let prefix = Path::new("/").join(alias);
            if let Ok(rel) = out.strip_prefix(&prefix) {
                return Path::new("/private").join(alias).join(rel);
            }
        }
    }
    out
}

pub(crate) fn val_str<'a>(v: Option<&'a Value>) -> &'a str {
    v.and_then(Value::as_str).unwrap_or("")
}

pub(crate) fn event_id_of(obj: &serde_json::Map<String, Value>) -> String {
    for k in ["call_id", "id", "uuid"] {
        let s = val_str(obj.get(k));
        if !s.is_empty() {
            return s.to_string();
        }
    }
    String::new()
}

pub(crate) fn sanitize_skill_path(v: Option<&Value>) -> String {
    let path = val_str(v);
    if path.is_empty() || path.contains(['\n', '\r', '\0']) {
        return String::new();
    }
    let fixed = path
        .strip_prefix("$HOME/")
        .or_else(|| path.strip_prefix("$HOME\\"))
        .or_else(|| path.strip_prefix("${HOME}/"))
        .or_else(|| path.strip_prefix("${HOME}\\"))
        .unwrap_or(path);
    if fixed.contains(['$', '`', '*', '?', '[', ']', '{', '}', '|', '&', '>', '<', ';'])
        || path.contains("://")
    {
        return String::new();
    }
    let last = path.rsplit(['/', '\\']).next().unwrap_or("");
    if !last.eq_ignore_ascii_case("skill.md") {
        return String::new();
    }
    path.to_string()
}

fn cmd_basename(cmd: &str) -> String {
    cmd.rsplit(['/', '\\'])
        .next()
        .unwrap_or(cmd)
        .to_ascii_lowercase()
        .trim_end_matches(".exe")
        .to_string()
}

fn tokenize_shell(command: &str, powershell: bool) -> Vec<String> {
    if command.len() > 32_768
        || command.contains('\0')
        || command.contains('`')
        || command.contains("$(")
    {
        return Vec::new();
    }
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_token = false;
    let mut quote: Option<char> = None;
    let mut chars = command.chars().peekable();
    let is_punct = |c: char| matches!(c, '|' | '&' | ';' | '<' | '>' | '(' | ')' | '\n');

    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else if !powershell && q == '"' && ch == '\\' {
                if let Some(&next) = chars.peek() {
                    if matches!(next, '"' | '\\' | '$' | '`' | '\n') {
                        current.push(chars.next().unwrap());
                    } else {
                        current.push(ch);
                    }
                } else {
                    return Vec::new();
                }
            } else {
                current.push(ch);
            }
            continue;
        }

        if matches!(ch, ' ' | '\t' | '\r') {
            if in_token {
                tokens.push(std::mem::take(&mut current));
                in_token = false;
            }
        } else if matches!(ch, '\'' | '"') {
            quote = Some(ch);
            in_token = true;
        } else if !powershell && ch == '\\' {
            if let Some(next) = chars.next() {
                current.push(next);
                in_token = true;
            } else {
                return Vec::new();
            }
        } else if is_punct(ch) {
            if in_token {
                tokens.push(std::mem::take(&mut current));
                in_token = false;
            }
            let mut p = ch.to_string();
            while let Some(&next) = chars.peek() {
                if is_punct(next) {
                    p.push(chars.next().unwrap());
                } else {
                    break;
                }
            }
            tokens.push(p);
        } else {
            current.push(ch);
            in_token = true;
        }
    }
    if quote.is_some() {
        return Vec::new();
    }
    if in_token {
        tokens.push(current);
    }
    tokens
}

fn head_tail_args(args: &[String]) -> Option<Vec<String>> {
    let mut i = 0;
    while i < args.len() {
        let opt = args[i].as_str();
        if opt == "--" {
            return Some(args[i + 1..].to_vec());
        }
        if matches!(opt, "-n" | "--lines" | "-c" | "--bytes") {
            let next = args.get(i + 1)?;
            let digits = next.strip_prefix(['+', '-']).unwrap_or(next);
            if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            i += 2;
        } else if HEAD_TAIL_SHORT_RE.is_match(opt)
            || matches!(opt, "-q" | "--quiet" | "--silent" | "-v" | "--verbose")
        {
            i += 1;
        } else if opt.starts_with('-') {
            return None;
        } else {
            break;
        }
    }
    Some(args[i..].to_vec())
}

fn sed_args(args: &[String]) -> Option<Vec<String>> {
    let mut i = 0;
    while i < args.len() && matches!(args[i].as_str(), "-n" | "--quiet" | "--silent" | "-e") {
        i += 1;
    }
    let prog = args.get(i)?;
    if !SED_PRINT_RE.is_match(prog) {
        return None;
    }
    Some(args[i + 1..].to_vec())
}

fn simple_args(args: &[String], allowed: &[&str]) -> Option<Vec<String>> {
    let mut i = 0;
    while i < args.len() && args[i].starts_with('-') {
        let opt = args[i].as_str();
        i += 1;
        if opt == "--" {
            break;
        }
        if !allowed.contains(&opt) {
            return None;
        }
    }
    Some(args[i..].to_vec())
}

fn get_content_args(args: &[String]) -> Option<Vec<String>> {
    let mut i = 0;
    let mut paths = Vec::new();
    while i < args.len() {
        let part = &args[i];
        let lower = part.to_ascii_lowercase();
        i += 1;
        if matches!(lower.as_str(), "-literalpath" | "-path") {
            paths.push(args.get(i)?.clone());
            i += 1;
        } else if matches!(
            lower.as_str(),
            "-totalcount" | "-head" | "-tail" | "-first" | "-last"
        ) {
            let num = args.get(i)?;
            if num.is_empty() || !num.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            i += 1;
        } else if lower == "-raw" {
            continue;
        } else if part.starts_with('-') {
            return None;
        } else {
            paths.push(part.clone());
        }
    }
    Some(paths)
}

fn is_punct_token(s: &str) -> bool {
    !s.is_empty()
        && s.chars()
            .all(|c| matches!(c, '|' | '&' | ';' | '<' | '>' | '(' | ')' | '\n'))
}

fn direct_read(mut parts: &[String]) -> String {
    if let Some(pipe_idx) = parts.iter().position(|p| p == "|") {
        let suffix = &parts[pipe_idx + 1..];
        if suffix.is_empty() || !matches!(cmd_basename(&suffix[0]).as_str(), "head" | "tail") {
            return String::new();
        }
        if head_tail_args(&suffix[1..]) != Some(Vec::new()) {
            return String::new();
        }
        parts = &parts[..pipe_idx];
    }
    if parts.is_empty() || parts.iter().any(|p| is_punct_token(p)) {
        return String::new();
    }
    let name = cmd_basename(&parts[0]);
    let args = &parts[1..];
    let files = match name.as_str() {
        "head" | "tail" => head_tail_args(args),
        "sed" => sed_args(args),
        "get-content" | "gc" => get_content_args(args),
        "nl" => simple_args(args, &["-ba"]),
        "cat" => simple_args(args, &["-n", "-b", "-s", "-v", "-A", "-T", "-E", "-e", "-t"]),
        _ => return String::new(),
    };
    match files {
        Some(f) if f.len() == 1 => sanitize_skill_path(Some(&Value::String(f[0].clone()))),
        _ => String::new(),
    }
}

fn expand_vars(val: &str, vars: &HashMap<String, String>) -> String {
    VAR_RE
        .replace_all(val, |caps: &regex::Captures<'_>| {
            let key = caps
                .get(1)
                .or_else(|| caps.get(2))
                .map(|m| m.as_str())
                .unwrap_or("");
            vars.get(key).cloned().unwrap_or_else(|| caps[0].to_string())
        })
        .into_owned()
}

pub(crate) fn extract_read_path(command: Option<&Value>, cwd: &str) -> String {
    let Some(cmd_val) = command else {
        return String::new();
    };
    let mut direct_argv = false;
    let mut parts: Vec<String> = if let Some(arr) = cmd_val.as_array() {
        let mut v = Vec::with_capacity(arr.len());
        for item in arr {
            let Some(s) = item.as_str() else {
                return String::new();
            };
            v.push(s.to_string());
        }
        direct_argv = true;
        v
    } else if let Some(s) = cmd_val.as_str() {
        let first = s.split_whitespace().next().unwrap_or("");
        let ps = matches!(first.to_ascii_lowercase().as_str(), "get-content" | "gc");
        tokenize_shell(s, ps)
    } else {
        return String::new();
    };
    if parts.is_empty() {
        return String::new();
    }

    let first_base = cmd_basename(&parts[0]);
    if SHELLS.contains(&first_base.as_str()) {
        if parts.len() != 3 || !matches!(parts[1].as_str(), "-c" | "-lc" | "-cl") {
            return String::new();
        }
        parts = tokenize_shell(&parts[2], false);
    } else if POWERSHELLS.contains(&first_base.as_str()) {
        let mut rest = &parts[1..];
        while !rest.is_empty()
            && matches!(
                rest[0].to_ascii_lowercase().as_str(),
                "-noprofile" | "-nologo" | "-noninteractive"
            )
        {
            rest = &rest[1..];
        }
        if rest.len() != 2 || !matches!(rest[0].to_ascii_lowercase().as_str(), "-command" | "-c") {
            return String::new();
        }
        parts = tokenize_shell(&rest[1], true);
    } else if direct_argv {
        return if parts.iter().any(|p| p == "|") {
            String::new()
        } else {
            direct_read(&parts)
        };
    }

    let mut segments: Vec<Vec<String>> = vec![Vec::new()];
    for tok in parts {
        let is_sep = tok.chars().all(|c| matches!(c, ';' | '\n'))
            || (tok.trim_matches('\n') == "&&");
        if is_sep {
            if !segments.last().unwrap().is_empty() {
                segments.push(Vec::new());
            }
        } else if (is_punct_token(&tok) && tok != "|")
            || tok.contains(['\n', '\r', '`'])
            || tok.contains("$(")
        {
            return String::new();
        } else {
            segments.last_mut().unwrap().push(tok);
        }
    }

    let mut vars: HashMap<String, String> = HashMap::new();
    if !cwd.is_empty() {
        vars.insert("PWD".into(), cwd.into());
    }
    let mut paths: Vec<String> = Vec::new();
    let mut mentioned: BTreeSet<String> = BTreeSet::new();

    const SAFE_CMDS: &[&str] = &[
        "cat",
        "head",
        "tail",
        "sed",
        "nl",
        "get-content",
        "gc",
        "pwd",
        "ls",
        "rg",
        "grep",
        "echo",
        "printf",
        "true",
        "stat",
        "wc",
    ];
    const READ_CMDS: &[&str] = &["cat", "head", "tail", "sed", "nl", "get-content", "gc"];

    for seg in segments.into_iter().filter(|s| !s.is_empty()) {
        if seg.len() == 1 {
            if let Some(caps) = ASSIGN_RE.captures(&seg[0]) {
                let value = expand_vars(&caps[2], &vars);
                let safe_home_only = !value.contains('$')
                    || value == "$HOME"
                    || value == "${HOME}"
                    || value.starts_with("$HOME/")
                    || value.starts_with("$HOME\\")
                    || value.starts_with("${HOME}/")
                    || value.starts_with("${HOME}\\");
                if !value.is_empty()
                    && !value.contains(['`', '*', '?', '[', ']', '|', '&', '>', '<', ';'])
                    && safe_home_only
                {
                    vars.insert(caps[1].to_string(), value);
                    continue;
                }
                return String::new();
            }
        }
        let base = cmd_basename(&seg[0]);
        if !SAFE_CMDS.contains(&base.as_str()) {
            return String::new();
        }
        let expanded: Vec<String> = seg.iter().map(|t| expand_vars(t, &vars)).collect();
        let mut seg_paths = BTreeSet::new();
        for tok in &expanded[1..] {
            let sp = sanitize_skill_path(Some(&Value::String(tok.clone())));
            if !sp.is_empty() {
                seg_paths.insert(sp);
            }
        }
        mentioned.extend(seg_paths.iter().cloned());
        let p = direct_read(&expanded);
        if !p.is_empty() {
            paths.push(p);
        } else if !seg_paths.is_empty() && READ_CMDS.contains(&base.as_str()) {
            return String::new();
        }
    }

    if paths.len() == 1 && mentioned.len() == 1 && mentioned.contains(&paths[0]) {
        paths.remove(0)
    } else {
        String::new()
    }
}

fn explicit_evidence(
    item: &serde_json::Map<String, Value>,
    fallback_event_id: &str,
    fallback_cwd: &str,
) -> Option<Evidence> {
    let status = val_str(item.get("status"));
    if !status.is_empty() && FAILURES.contains(&status) {
        return None;
    }
    let nested = item.get("skill").and_then(Value::as_object);
    let mut name = val_str(item.get("name")).to_string();
    if name.is_empty() {
        name = val_str(item.get("skill")).to_string();
    }
    if name.is_empty() {
        if let Some(n) = nested {
            name = val_str(n.get("name")).to_string();
        }
    }
    let raw_path = item
        .get("path")
        .or_else(|| item.get("skill_path"))
        .or_else(|| item.get("skillPath"))
        .or_else(|| nested.and_then(|n| n.get("path")));
    let has_raw_path = raw_path
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    let path = sanitize_skill_path(raw_path);
    if has_raw_path && path.is_empty() {
        return None;
    }
    if !name.is_empty() && !SKILL_NAME_RE.is_match(&name) {
        return None;
    }
    if name.is_empty() && path.is_empty() {
        return None;
    }
    let cwd = {
        let c = val_str(item.get("cwd"));
        if c.is_empty() {
            fallback_cwd.to_string()
        } else {
            c.to_string()
        }
    };
    let eid = {
        let id = event_id_of(item);
        if id.is_empty() {
            fallback_event_id.to_string()
        } else {
            id
        }
    };
    Some(Evidence {
        kind: "call",
        name,
        path,
        cwd,
        event_id: eid,
    })
}

pub(crate) fn explicit_text_evidence(text: &str, event_id: &str, cwd: &str) -> Vec<Evidence> {
    let mut trimmed = text.trim();
    if trimmed.starts_with("[$") {
        let mut found = Vec::new();
        while let Some(caps) = SKILL_LINK_RE.captures(trimmed) {
            let decoded_path = percent_decode_str(&caps[2]).decode_utf8_lossy().to_string();
            let mut m = serde_json::Map::new();
            m.insert("name".into(), Value::String(caps[1].to_string()));
            m.insert("path".into(), Value::String(decoded_path));
            if let Some(ev) = explicit_evidence(&m, event_id, cwd) {
                found.push(ev);
            }
            let end = caps.get(0).unwrap().end();
            trimmed = trimmed[end..].trim_start();
        }
        return found;
    }

    let matches: Vec<_> = SKILL_BLOCK_RE.captures_iter(trimmed).collect();
    if matches.is_empty() {
        return Vec::new();
    }
    let mut cursor = 0usize;
    for caps in &matches {
        let m0 = caps.get(0).unwrap();
        if !trimmed[cursor..m0.start()].trim().is_empty()
            || m0.as_str()["<skill>".len()..].contains("<skill>")
        {
            return Vec::new();
        }
        cursor = m0.end();
    }
    if !trimmed[cursor..].trim().is_empty() {
        return Vec::new();
    }
    let mut found = Vec::new();
    let multi = matches.len() > 1;
    for (idx, caps) in matches.iter().enumerate() {
        let mut m = serde_json::Map::new();
        m.insert("name".into(), Value::String(caps[1].trim().to_string()));
        m.insert("path".into(), Value::String(caps[2].trim().to_string()));
        let eid = if !event_id.is_empty() && multi {
            format!("{event_id}:{idx}")
        } else {
            event_id.to_string()
        };
        if let Some(ev) = explicit_evidence(&m, &eid, cwd) {
            found.push(ev);
        }
    }
    found
}

pub fn extract_evidence(record: &serde_json::Map<String, Value>, tool: &str) -> Vec<Evidence> {
    if tool == "codex" {
        extract_codex(record)
    } else if tool == "claude" {
        extract_claude(record)
    } else {
        Vec::new()
    }
}

fn extract_codex(record: &serde_json::Map<String, Value>) -> Vec<Evidence> {
    let Some(payload) = record.get("payload").and_then(Value::as_object) else {
        return Vec::new();
    };
    let cwd = {
        let c = val_str(payload.get("cwd"));
        if c.is_empty() {
            val_str(record.get("cwd"))
        } else {
            c
        }
    };
    let rec_type = val_str(record.get("type"));
    let pay_type = val_str(payload.get("type"));

    if rec_type == "event_msg" && pay_type == "user_message" {
        return explicit_text_evidence(
            val_str(payload.get("message")),
            &event_id_of(payload),
            cwd,
        );
    }
    if rec_type == "event_msg" && pay_type == "item_completed" {
        let Some(item) = payload.get("item").and_then(Value::as_object) else {
            return Vec::new();
        };
        let it_type = val_str(item.get("type"));
        if matches!(
            it_type,
            "CommandExecution" | "commandExecution" | "command_execution"
        ) {
            let exit_val = item.get("exit_code").or_else(|| item.get("exitCode"));
            let is_zero = exit_val.and_then(Value::as_i64) == Some(0) && !exit_val.unwrap().is_boolean();
            if val_str(item.get("status")) != "completed" || !is_zero {
                return Vec::new();
            }
            let cmd_opt = if item.get("command").is_some_and(|v| !v.is_null()) {
                item.get("command")
            } else {
                let actions = item
                    .get("parsed_cmd")
                    .or_else(|| item.get("commandActions"))
                    .and_then(Value::as_array);
                if let Some(arr) = actions.filter(|a| a.len() == 1) {
                    if let Some(act_obj) = arr[0].as_object() {
                        if val_str(act_obj.get("type")) == "read" {
                            act_obj.get("cmd").or_else(|| act_obj.get("command"))
                        } else {
                            return Vec::new();
                        }
                    } else {
                        return Vec::new();
                    }
                } else {
                    return Vec::new();
                }
            };
            let item_cwd = {
                let ic = val_str(item.get("cwd"));
                if ic.is_empty() { cwd } else { ic }
            };
            let path = extract_read_path(cmd_opt, item_cwd);
            if !path.is_empty() {
                return vec![Evidence {
                    kind: "read",
                    name: String::new(),
                    path,
                    cwd: item_cwd.to_string(),
                    event_id: event_id_of(item),
                }];
            }
            return Vec::new();
        } else if CALL_TYPES.contains(&it_type) {
            return explicit_evidence(item, "", cwd).into_iter().collect();
        }
        return Vec::new();
    }

    if rec_type != "response_item" {
        return Vec::new();
    }
    if pay_type == "message" {
        if val_str(payload.get("role")) != "user" {
            return Vec::new();
        }
        let parent_id = event_id_of(payload);
        let mut found = Vec::new();
        if let Some(arr) = payload.get("content").and_then(Value::as_array) {
            for (idx, c_val) in arr.iter().enumerate() {
                let Some(c_obj) = c_val.as_object() else {
                    continue;
                };
                let mut eid = event_id_of(c_obj);
                if eid.is_empty() && !parent_id.is_empty() {
                    eid = format!("{parent_id}:{idx}");
                }
                let ct = val_str(c_obj.get("type"));
                if USER_SKILL_TYPES.contains(&ct) {
                    if let Some(ev) = explicit_evidence(c_obj, &eid, cwd) {
                        found.push(ev);
                    }
                } else if matches!(ct, "input_text" | "text") {
                    found.extend(explicit_text_evidence(
                        val_str(c_obj.get("text")),
                        &eid,
                        cwd,
                    ));
                }
            }
        }
        return found;
    }
    if CALL_TYPES.contains(&pay_type) {
        return explicit_evidence(payload, "", cwd).into_iter().collect();
    }
    if pay_type == "function_call"
        && matches!(
            val_str(payload.get("name")),
            "Skill" | "skill" | "invoke_skill"
        )
    {
        if FAILURES.contains(&val_str(payload.get("status"))) {
            return Vec::new();
        }
        let args_obj = match payload.get("arguments") {
            Some(Value::String(s)) => serde_json::from_str::<Value>(s)
                .ok()
                .and_then(|v| v.as_object().cloned()),
            Some(Value::Object(m)) => Some(m.clone()),
            _ => None,
        };
        if let Some(m) = args_obj {
            return explicit_evidence(&m, &event_id_of(payload), cwd)
                .into_iter()
                .collect();
        }
    }
    Vec::new()
}

fn extract_claude(record: &serde_json::Map<String, Value>) -> Vec<Evidence> {
    let Some(message) = record.get("message").and_then(Value::as_object) else {
        return Vec::new();
    };
    let cwd = val_str(record.get("cwd"));
    let rec_type = val_str(record.get("type"));
    let role = message
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or(rec_type);

    if rec_type == "assistant" && role == "assistant" {
        let mut found = Vec::new();
        if let Some(arr) = message.get("content").and_then(Value::as_array) {
            for entry_v in arr {
                let Some(entry) = entry_v.as_object() else {
                    continue;
                };
                if val_str(entry.get("type")) != "tool_use" {
                    continue;
                }
                let args = entry.get("input").and_then(Value::as_object);
                let eid = event_id_of(entry);
                match val_str(entry.get("name")) {
                    "Skill" => {
                        let mut m = serde_json::Map::new();
                        if let Some(a) = args {
                            if let Some(sk) = a.get("skill") {
                                m.insert("name".into(), sk.clone());
                            }
                            if let Some(p) = a.get("path") {
                                m.insert("path".into(), p.clone());
                            }
                        }
                        if let Some(ev) = explicit_evidence(&m, &eid, cwd) {
                            found.push(ev);
                        }
                    }
                    "Read" => {
                        let p = sanitize_skill_path(args.and_then(|a| a.get("file_path")));
                        if !p.is_empty() {
                            found.push(Evidence {
                                kind: "read",
                                name: String::new(),
                                path: p,
                                cwd: cwd.to_string(),
                                event_id: eid,
                            });
                        }
                    }
                    _ => {}
                }
            }
        }
        return found;
    }

    if rec_type != "user" || role != "user" {
        return Vec::new();
    }
    let texts: Vec<String> = match message.get("content") {
        Some(Value::String(s)) => vec![s.clone()],
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_object)
            .filter(|o| val_str(o.get("type")) == "text")
            .map(|o| val_str(o.get("text")).to_string())
            .collect(),
        _ => Vec::new(),
    };
    let mut found = Vec::new();
    let rec_eid = event_id_of(record);
    let multi = texts.len() > 1;
    for (idx, t) in texts.iter().enumerate() {
        if let Some(caps) = SLASH_CMD_RE.captures(t.trim()) {
            let mut m = serde_json::Map::new();
            m.insert("name".into(), Value::String(caps[1].to_string()));
            let eid = if !rec_eid.is_empty() && multi {
                format!("{rec_eid}:{idx}")
            } else {
                rec_eid.clone()
            };
            if let Some(ev) = explicit_evidence(&m, &eid, cwd) {
                found.push(ev);
            }
        }
    }
    found
}

struct Resolver {
    homes: BTreeMap<String, PathBuf>,
    home: PathBuf,
    projects: HashMap<PathBuf, String>,
    paths: HashMap<PathBuf, BTreeSet<(String, String)>>,
    names: HashMap<(String, String, String), BTreeSet<String>>,
    all_names: HashMap<String, BTreeSet<String>>,
    version: String,
}

impl Resolver {
    fn new(hub: &Hub, scan_logs: bool) -> Result<Self, String> {
        let all_homes = hub.config.homes()?;
        let mut homes = BTreeMap::new();
        for tool in TOOLS {
            if let Some(p) = all_homes.get(tool) {
                homes.insert(tool.to_string(), p.clone());
            }
        }
        let project_dirs = hub.config.project_dirs()?;
        let home = hub.config.home.clone();
        let mut projects: HashMap<PathBuf, String> = HashMap::new();
        projects.insert(lexical_norm_path(&hub.root), "@workspace".into());
        let mut paths: HashMap<PathBuf, BTreeSet<(String, String)>> = HashMap::new();
        let mut names: HashMap<(String, String, String), BTreeSet<String>> = HashMap::new();
        let mut all_names: HashMap<String, BTreeSet<String>> = HashMap::new();

        let (assets, _) = catalog::inventory(&hub.root)?;
        let targets = hub.config.targets(false, Some(&assets))?;
        let skills: HashMap<String, catalog::Asset> = assets
            .into_iter()
            .filter(|a| a.kind == "skill")
            .map(|a| (a.id.clone(), a))
            .collect();

        for (key, asset) in &skills {
            let p = lexical_norm_path(&hub.root.join(&asset.source).join("SKILL.md"));
            paths.entry(p).or_default().insert((key.clone(), "global".into()));
            all_names
                .entry(asset.name.clone())
                .or_default()
                .insert(key.clone());
        }

        for target in &targets {
            let scope = &target.id;
            if scope != "global" {
                let Some(ref p) = target.path else {
                    continue;
                };
                projects.insert(lexical_norm_path(Path::new(p)), scope.clone());
            }
            for (tool, assigned) in &target.assignments {
                let Some(tool_home) = homes.get(tool) else {
                    continue;
                };
                let (dirs, origin): (Vec<PathBuf>, String) = if scope == "global" {
                    let mut d = vec![tool_home.join("skills")];
                    if tool == "codex" {
                        d.push(home.join(".agents/skills"));
                    }
                    let orig = format!("{} 全局", tool_label(tool));
                    (d, orig)
                } else {
                    let pdir = project_dirs.get(tool).cloned().unwrap_or_default();
                    let d = if !pdir.is_empty() {
                        vec![PathBuf::from(target.path.as_deref().unwrap_or("")).join(pdir)]
                    } else {
                        Vec::new()
                    };
                    (d, target.name.clone())
                };

                let mut combined: HashMap<String, BTreeSet<String>> = HashMap::new();
                for (key, asset) in &skills {
                    if asset.imported_scope == origin {
                        combined
                            .entry(asset.name.clone())
                            .or_default()
                            .insert(key.clone());
                    }
                }
                for key in assigned {
                    if let Some(asset) = skills.get(key) {
                        combined
                            .entry(asset.name.clone())
                            .or_insert_with(BTreeSet::new);
                        // Active assignment overrides imported_scope of same name just like Python `by_name | active`
                        combined.insert(asset.name.clone(), {
                            let mut s = combined
                                .get(&asset.name)
                                .cloned()
                                .unwrap_or_default();
                            // Note: in Python `active[name].add(key)` then `(by_name | active)` replaces `by_name[name]` with `active[name]`!
                            s.clear();
                            for k2 in assigned {
                                if let Some(a2) = skills.get(k2) {
                                    if a2.name == asset.name {
                                        s.insert(k2.clone());
                                    }
                                }
                            }
                            s
                        });
                    }
                }

                for (name, keys) in combined {
                    for key in keys {
                        names
                            .entry((tool.clone(), scope.clone(), name.clone()))
                            .or_default()
                            .insert(key.clone());
                        if let Some(repo) = skills
                            .get(&key)
                            .and_then(|s| s.upstream.as_ref())
                            .map(|u| u.repo.as_str())
                        {
                            if !repo.is_empty() {
                                let short_repo = repo.rsplit('/').next().unwrap_or(repo);
                                names
                                    .entry((
                                        tool.clone(),
                                        scope.clone(),
                                        format!("{short_repo}:{name}"),
                                    ))
                                    .or_default()
                                    .insert(key.clone());
                            }
                        }
                        for dir in &dirs {
                            let p = lexical_norm_path(&dir.join(&name).join("SKILL.md"));
                            paths
                                .entry(p)
                                .or_default()
                                .insert((key.clone(), scope.clone()));
                        }
                    }
                }
            }
        }

        let homes_str: BTreeMap<String, String> = homes
            .iter()
            .map(|(k, v)| (k.clone(), v.to_string_lossy().to_string()))
            .collect();
        let mut proj_sorted: Vec<(String, String)> = projects
            .iter()
            .map(|(k, v)| (k.to_string_lossy().to_string(), v.clone()))
            .collect();
        proj_sorted.sort();
        let mut paths_sorted: Vec<(String, Vec<(String, String)>)> = paths
            .iter()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().to_string(),
                    v.iter().cloned().collect(),
                )
            })
            .collect();
        paths_sorted.sort_by(|a, b| a.0.cmp(&b.0));
        let mut names_sorted: Vec<((String, String, String), Vec<String>)> = names
            .iter()
            .map(|(k, v)| (k.clone(), v.iter().cloned().collect()))
            .collect();
        names_sorted.sort_by(|a, b| a.0.cmp(&b.0));
        let mut all_names_sorted: Vec<(String, Vec<String>)> = all_names
            .iter()
            .map(|(k, v)| (k.clone(), v.iter().cloned().collect()))
            .collect();
        all_names_sorted.sort_by(|a, b| a.0.cmp(&b.0));

        let version = hash_key(&serde_json::json!([
            3,
            scan_logs,
            home.to_string_lossy(),
            homes_str,
            proj_sorted,
            paths_sorted,
            names_sorted,
            all_names_sorted,
        ]));

        Ok(Self {
            homes,
            home,
            projects,
            paths,
            names,
            all_names,
            version,
        })
    }

    fn resolve(&self, tool: &str, evidence: &Evidence, fallback_cwd: &str) -> Option<(String, String)> {
        let raw_cwd = if evidence.cwd.is_empty() {
            fallback_cwd
        } else {
            &evidence.cwd
        };
        let current = lexical_norm_path(Path::new(raw_cwd));
        let scope = current
            .ancestors()
            .find_map(|p| self.projects.get(p).cloned())
            .unwrap_or_else(|| "global".into());

        let mut name = evidence.name.clone();
        if !evidence.path.is_empty() {
            let mut raw = evidence.path.clone();
            for prefix in ["~/", "$HOME/", "${HOME}/"] {
                if let Some(rest) = raw.strip_prefix(prefix) {
                    raw = self.home.join(rest).to_string_lossy().to_string();
                    break;
                }
            }
            let joined = current.join(&raw);
            let norm = lexical_norm_path(&joined);
            if let Some(matched) = self.paths.get(&norm) {
                if matched.len() != 1 {
                    return None;
                }
                let (key, target) = matched.iter().next().unwrap();
                let eff_scope = if target != "global" {
                    target.clone()
                } else {
                    scope
                };
                return Some((key.clone(), eff_scope));
            }
            let tool_home = self.homes.get(tool)?;
            let cache = lexical_norm_path(&tool_home.join("plugins/cache"));
            let rel = norm.strip_prefix(&cache).ok()?;
            let parts: Vec<String> = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy().to_string())
                .collect();
            if parts.len() != 6
                || parts[3] != "skills"
                || !parts[5].eq_ignore_ascii_case("skill.md")
            {
                return None;
            }
            name = format!("{}:{}", parts[1], parts[4]);
        }

        let candidates = self
            .names
            .get(&(tool.to_string(), scope.clone(), name.clone()))
            .or_else(|| self.names.get(&(tool.to_string(), "global".into(), name.clone())))
            .or_else(|| self.all_names.get(&name))?;
        if candidates.len() == 1 {
            Some((candidates.iter().next().unwrap().clone(), scope))
        } else {
            None
        }
    }
}

fn legacy_codex_command(
    payload: &serde_json::Map<String, Value>,
    pending: &mut HashMap<String, Value>,
    cwd: &str,
) -> Vec<Evidence> {
    let call_id = val_str(payload.get("call_id"));
    if call_id.is_empty() {
        return Vec::new();
    }
    let ptype = val_str(payload.get("type"));
    if ptype == "function_call"
        && matches!(
            val_str(payload.get("name")),
            "exec_command" | "shell" | "shell_command"
        )
    {
        let args = match payload.get("arguments") {
            Some(Value::String(s)) => serde_json::from_str::<Value>(s).ok(),
            Some(v @ Value::Object(_)) => Some(v.clone()),
            _ => None,
        };
        if let Some(Value::Object(a)) = args {
            let cmd = a.get("cmd").or_else(|| a.get("command")).cloned().unwrap_or(Value::Null);
            let wdir = val_str(a.get("workdir"));
            pending.insert(
                call_id.to_string(),
                serde_json::json!({
                    "type": "CommandExecution",
                    "status": "completed",
                    "exit_code": 0,
                    "command": cmd,
                    "cwd": if wdir.is_empty() { cwd } else { wdir },
                    "id": call_id,
                }),
            );
        }
    } else if ptype == "function_call_output" {
        if let Some(item) = pending.remove(call_id) {
            let output = val_str(payload.get("output"));
            if output.starts_with('{') {
                let Ok(meta) = serde_json::from_str::<Value>(output) else {
                    return Vec::new();
                };
                if meta
                    .get("metadata")
                    .and_then(|m| m.get("exit_code"))
                    .and_then(Value::as_i64)
                    != Some(0)
                {
                    return Vec::new();
                }
            } else {
                let prefix: String = output.chars().take(512).collect();
                if !prefix.lines().any(|l| l == "Process exited with code 0") {
                    return Vec::new();
                }
            }
            let synthetic = serde_json::json!({
                "type": "event_msg",
                "payload": { "type": "item_completed", "item": item }
            });
            if let Some(obj) = synthetic.as_object() {
                return extract_evidence(obj, "codex");
            }
        }
    }
    Vec::new()
}

type ScanHits = HashMap<String, (String, i64, String, String, String)>;

fn scan_hook_events_file(path: &Path, resolver: &Resolver) -> Result<(i64, i64, ScanHits), String> {
    const MAX_LINE: usize = 256 * 1024;
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(file);
    let mut skipped: i64 = 0;
    let mut unmatched: i64 = 0;
    let mut hits: ScanHits = HashMap::new();
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let n = reader
            .by_ref()
            .take((MAX_LINE + 1) as u64)
            .read_until(b'\n', &mut buf)
            .map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        if buf.len() > MAX_LINE && !buf.ends_with(b"\n") {
            let mut discard = Vec::new();
            while reader
                .read_until(b'\n', &mut discard)
                .map(|m| m > 0 && !discard.ends_with(b"\n"))
                .unwrap_or(false)
            {
                discard.clear();
            }
            skipped += 1;
            continue;
        }
        let line_trim = buf.iter().any(|b| !b.is_ascii_whitespace());
        if !line_trim {
            continue;
        }
        let Ok(ev) = serde_json::from_slice::<hooks::NormalizedHookEvent>(&buf) else {
            skipped += 1;
            continue;
        };
        let Ok(dt) = DateTime::parse_from_rfc3339(&ev.ts) else {
            skipped += 1;
            continue;
        };
        let utc_iso = dt.with_timezone(&Utc).to_rfc3339();
        let item = Evidence {
            kind: if ev.kind == "read" { "read" } else { "call" },
            name: ev.name,
            path: ev.path,
            cwd: ev.cwd.clone(),
            event_id: ev.event_id,
        };
        let Some((asset, target)) = resolver.resolve(&ev.tool, &item, &ev.cwd) else {
            unmatched += 1;
            continue;
        };
        let turn_id = if !ev.turn.is_empty() {
            ev.turn.as_str()
        } else if !item.event_id.is_empty() {
            item.event_id.as_str()
        } else {
            utc_iso.as_str()
        };
        let group = hash_key(&serde_json::json!([ev.tool, ev.session, turn_id, asset]));
        let hit = (
            ev.tool.clone(),
            i64::from(item.kind == "call"),
            utc_iso,
            asset,
            target,
        );
        match hits.get(&group) {
            Some(existing) if (existing.1, &existing.2) >= (hit.1, &hit.2) => {}
            _ => {
                hits.insert(group, hit);
            }
        }
    }
    Ok((skipped, unmatched, hits))
}

fn scan_log_file(path: &Path, tool: &str, resolver: &Resolver) -> Result<(i64, i64, ScanHits), String> {
    const MAX_LINE: usize = 8 * 1024 * 1024;
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(file);
    let mut session = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut turn = String::new();
    let mut cwd = String::new();
    let mut skipped: i64 = 0;
    let mut unmatched: i64 = 0;
    let mut pending: HashMap<String, Value> = HashMap::new();
    let mut failed: HashSet<String> = HashSet::new();
    let mut evidence_list: Vec<(String, String, String, Evidence, String)> = Vec::new();

    let mut buf = Vec::new();
    loop {
        buf.clear();
        let n = reader
            .by_ref()
            .take((MAX_LINE + 1) as u64)
            .read_until(b'\n', &mut buf)
            .map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        if buf.len() > MAX_LINE && !buf.ends_with(b"\n") {
            let mut discard = Vec::new();
            while reader
                .read_until(b'\n', &mut discard)
                .map(|m| m > 0 && !discard.ends_with(b"\n"))
                .unwrap_or(false)
            {
                discard.clear();
            }
            skipped += 1;
            continue;
        }

        if tool == "codex" {
            let header_len = buf.len().min(384);
            let header = String::from_utf8_lossy(&buf[..header_len]);
            if header.contains("\"custom_tool_call_output\"")
                || (pending.is_empty() && header.contains("\"function_call_output\""))
            {
                continue;
            }
            let raw_str = String::from_utf8_lossy(&buf);
            let interesting = header.contains("session_meta")
                || header.contains("turn_context")
                || header.contains("task_started")
                || (!pending.is_empty() && header.contains("function_call_output"))
                || header.to_ascii_lowercase().contains("skill")
                || raw_str.contains("SKILL.md")
                || (header.contains("\"message\"")
                    && (raw_str.contains("<skill>") || raw_str.contains("\"skill\"")));
            if !interesting {
                continue;
            }
        }

        let step = (|| -> Result<(), ()> {
            let row_val: Value = serde_json::from_slice(&buf).map_err(|_| ())?;
            let row = row_val.as_object().ok_or(())?;
            let kind = val_str(row.get("type"));
            let mut found = Vec::new();

            if tool == "codex" {
                let Some(payload) = row.get("payload").and_then(Value::as_object) else {
                    return Ok(());
                };
                if kind == "session_meta" {
                    let sid = val_str(payload.get("id"));
                    if !sid.is_empty() {
                        session = sid.to_string();
                    }
                    cwd = val_str(payload.get("cwd")).to_string();
                    return Ok(());
                }
                if kind == "turn_context"
                    || (kind == "event_msg" && val_str(payload.get("type")) == "task_started")
                {
                    let tid = val_str(payload.get("turn_id"));
                    let ts = val_str(row.get("timestamp"));
                    if !tid.is_empty() {
                        turn = tid.to_string();
                    } else if !ts.is_empty() {
                        turn = ts.to_string();
                    }
                    let pcwd = val_str(payload.get("cwd"));
                    if !pcwd.is_empty() {
                        cwd = pcwd.to_string();
                    }
                    return Ok(());
                }
                if kind == "response_item" {
                    found.extend(legacy_codex_command(payload, &mut pending, &cwd));
                }
            } else {
                let sid = val_str(row.get("sessionId"));
                if !sid.is_empty() {
                    session = sid.to_string();
                }
                let rcwd = val_str(row.get("cwd"));
                if !rcwd.is_empty() {
                    cwd = rcwd.to_string();
                }
                if kind == "user" {
                    if let Some(msg) = row.get("message").and_then(Value::as_object) {
                        if let Some(arr) = msg.get("content").and_then(Value::as_array) {
                            let tool_results: Vec<&serde_json::Map<String, Value>> = arr
                                .iter()
                                .filter_map(Value::as_object)
                                .filter(|x| val_str(x.get("type")) == "tool_result")
                                .collect();
                            if !tool_results.is_empty() {
                                for tr in tool_results {
                                    if tr.get("is_error").and_then(Value::as_bool) == Some(true) {
                                        failed.insert(val_str(tr.get("tool_use_id")).to_string());
                                    }
                                }
                                return Ok(());
                            }
                        }
                        if row.get("isMeta").and_then(Value::as_bool) != Some(true) {
                            let u = val_str(row.get("uuid"));
                            turn = if !u.is_empty() {
                                u.to_string()
                            } else {
                                val_str(row.get("timestamp")).to_string()
                            };
                        }
                    }
                }
            }

            found.extend(extract_evidence(row, tool));
            if found.is_empty() {
                return Ok(());
            }
            let raw_ts = val_str(row.get("timestamp"));
            let dt = DateTime::parse_from_rfc3339(raw_ts).map_err(|_| ())?;
            let utc_iso = dt.with_timezone(&Utc).to_rfc3339();
            for item in found {
                evidence_list.push((
                    session.clone(),
                    turn.clone(),
                    utc_iso.clone(),
                    item,
                    cwd.clone(),
                ));
            }
            Ok(())
        })();

        if step.is_err() {
            skipped += 1;
        }
    }

    let mut hits: ScanHits = HashMap::new();
    for (sess, trn, ts, item, c) in evidence_list {
        if !item.event_id.is_empty() && failed.contains(&item.event_id) {
            continue;
        }
        let Some((asset, target)) = resolver.resolve(tool, &item, &c) else {
            unmatched += 1;
            continue;
        };
        let turn_id = if !trn.is_empty() {
            &trn
        } else if !item.event_id.is_empty() {
            &item.event_id
        } else {
            &ts
        };
        let group = hash_key(&serde_json::json!([tool, sess, turn_id, asset]));
        let hit = (tool.to_string(), i64::from(item.kind == "call"), ts, asset, target);
        match hits.get(&group) {
            Some(existing) if (existing.1, &existing.2) >= (hit.1, &hit.2) => {}
            _ => {
                hits.insert(group, hit);
            }
        }
    }
    Ok((skipped, unmatched, hits))
}

fn collect_log_files(
    homes: &BTreeMap<String, PathBuf>,
    warnings: &mut BTreeSet<String>,
) -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    for (tool, subdir) in [
        ("codex", "sessions"),
        ("codex", "archived_sessions"),
        ("claude", "projects"),
    ] {
        let Some(home) = homes.get(tool) else {
            continue;
        };
        let root = home.join(subdir);
        if root.ancestors().any(is_link) || !root.is_dir() {
            continue;
        }
        let mut stack = vec![root];
        while let Some(dir) = stack.pop() {
            let entries = match fs::read_dir(&dir) {
                Ok(rd) => rd,
                Err(_) => {
                    warnings.insert("部分日志目录无法读取，统计可能不完整。".into());
                    continue;
                }
            };
            for entry in entries {
                let Ok(entry) = entry else {
                    warnings.insert("部分日志目录无法读取，统计可能不完整。".into());
                    continue;
                };
                let p = entry.path();
                if is_link(&p) {
                    continue;
                }
                if p.is_dir() {
                    stack.push(p);
                } else if p
                    .file_name()
                    .map(|n| n.to_string_lossy().ends_with(".jsonl"))
                    .unwrap_or(false)
                {
                    out.push((tool.to_string(), p));
                }
            }
        }
    }
    out
}

fn file_stamp(meta: &fs::Metadata) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!("{}:{}:{}", meta.ino(), meta.len(), meta.mtime_nsec())
    }
    #[cfg(not(unix))]
    {
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        format!("0:{}:{mtime}", meta.len())
    }
}

pub fn report(hub: &Hub, refresh: bool) -> Result<Value, String> {
    let _guard = USAGE_MUTEX.lock().unwrap();
    hub.config.ensure_safe()?;
    let db_path = hub.config.local.join("usage.sqlite");
    for ext in ["", "-wal", "-shm", "-journal"] {
        let p = hub.config.local.join(format!("usage.sqlite{ext}"));
        if is_link(&p) {
            return Err("统计缓存不能使用符号链接".into());
        }
    }
    if !hub.config.local.exists() {
        fs::create_dir_all(&hub.config.local).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&hub.config.local, fs::Permissions::from_mode(0o700));
        }
    }
    let db = Connection::open(&db_path).map_err(|e| e.to_string())?;
    db.execute_batch(
        "PRAGMA foreign_keys = ON;
         CREATE TABLE IF NOT EXISTS metadata (id INTEGER PRIMARY KEY, version TEXT, updated TEXT, warnings TEXT);
         CREATE TABLE IF NOT EXISTS logs (id TEXT PRIMARY KEY, stamp TEXT, skipped INTEGER, unmatched INTEGER);
         CREATE TABLE IF NOT EXISTS hits (
             log_id TEXT REFERENCES logs(id) ON DELETE CASCADE,
             turn TEXT,
             tool TEXT,
             called INTEGER,
             ts TEXT,
             asset TEXT,
             target TEXT,
             PRIMARY KEY(log_id, turn)
         );",
    )
    .map_err(|e| e.to_string())?;

    let prefs = hooks::load_prefs(&hub.config.local);
    let hook_events_path = hub.config.local.join(hooks::HOOK_EVENTS_FILE);
    if is_link(&hook_events_path) || is_link(&hub.config.local.join(hooks::HOOKS_PREF_FILE)) {
        return Err("Hook 统计文件不能使用符号链接".into());
    }

    if refresh {
        let resolver = {
            let _ws_guard = hub.lock.acquire()?;
            Resolver::new(hub, prefs.scan_logs)?
        };
        db.execute_batch("BEGIN IMMEDIATE;")
            .map_err(|e| e.to_string())?;
        let refresh_res = (|| -> Result<(), String> {
            let mut warnings = BTreeSet::new();
            let prev_ver: Option<String> = db
                .query_row("SELECT version FROM metadata WHERE id = 1", [], |r| r.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            if prev_ver.as_deref() != Some(&resolver.version) {
                db.execute("DELETE FROM logs", [])
                    .map_err(|e| e.to_string())?;
            }
            let mut cached: HashMap<String, String> = HashMap::new();
            {
                let mut stmt = db
                    .prepare("SELECT id, stamp FROM logs")
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .map_err(|e| e.to_string())?;
                for r in rows {
                    let (k, s) = r.map_err(|e| e.to_string())?;
                    cached.insert(k, s);
                }
            }

            if prefs.scan_logs {
                for (tool, path) in collect_log_files(&resolver.homes, &mut warnings) {
                    let key = hash_key(&serde_json::json!([tool, path.to_string_lossy()]));
                    if is_link(&path) || !path.is_file() {
                        continue;
                    }
                    let Ok(meta) = fs::metadata(&path) else {
                        warnings.insert("部分日志文件无法读取，统计可能不完整。".into());
                        continue;
                    };
                    let stamp = file_stamp(&meta);
                    if cached.remove(&key).as_deref() == Some(&stamp) {
                        continue;
                    }
                    let Ok((skipped, unmatched, hits)) = scan_log_file(&path, &tool, &resolver) else {
                        warnings.insert("部分日志文件无法读取，统计可能不完整。".into());
                        continue;
                    };
                    db.execute("DELETE FROM logs WHERE id = ?1", params![key])
                        .map_err(|e| e.to_string())?;
                    db.execute(
                        "INSERT INTO logs VALUES (?1, ?2, ?3, ?4)",
                        params![key, stamp, skipped, unmatched],
                    )
                    .map_err(|e| e.to_string())?;
                    for (group, (hit_tool, called, ts, asset, target)) in hits {
                        db.execute(
                            "INSERT INTO hits VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                            params![key, group, hit_tool, called, ts, asset, target],
                        )
                        .map_err(|e| e.to_string())?;
                    }
                }
            }

            if hook_events_path.is_file() && !is_link(&hook_events_path) {
                let key = hash_key(&serde_json::json!(["hooks", hook_events_path.to_string_lossy()]));
                match fs::metadata(&hook_events_path) {
                    Ok(meta) => {
                        let stamp = file_stamp(&meta);
                        if cached.remove(&key).as_deref() != Some(&stamp) {
                            match scan_hook_events_file(&hook_events_path, &resolver) {
                                Ok((skipped, unmatched, hits)) => {
                                    db.execute("DELETE FROM logs WHERE id = ?1", params![key])
                                        .map_err(|e| e.to_string())?;
                                    db.execute(
                                        "INSERT INTO logs VALUES (?1, ?2, ?3, ?4)",
                                        params![key, stamp, skipped, unmatched],
                                    )
                                    .map_err(|e| e.to_string())?;
                                    for (group, (hit_tool, called, ts, asset, target)) in hits {
                                        db.execute(
                                            "INSERT INTO hits VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                                            params![key, group, hit_tool, called, ts, asset, target],
                                        )
                                        .map_err(|e| e.to_string())?;
                                    }
                                }
                                Err(_) => {
                                    warnings.insert("Hook 事件文件无法读取，统计可能不完整。".into());
                                }
                            }
                        }
                    }
                    Err(_) => {
                        warnings.insert("Hook 事件文件无法读取，统计可能不完整。".into());
                    }
                }
            }

            for stale_key in cached.keys() {
                db.execute("DELETE FROM logs WHERE id = ?1", params![stale_key])
                    .map_err(|e| e.to_string())?;
            }
            let warn_vec: Vec<String> = warnings.into_iter().collect();
            let warn_json = serde_json::to_string(&warn_vec).map_err(|e| e.to_string())?;
            db.execute(
                "INSERT OR REPLACE INTO metadata VALUES (1, ?1, ?2, ?3)",
                params![resolver.version, Utc::now().to_rfc3339(), warn_json],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })();
        match refresh_res {
            Ok(()) => db.execute_batch("COMMIT;").map_err(|e| e.to_string())?,
            Err(e) => {
                let _ = db.execute_batch("ROLLBACK;");
                return Err(e);
            }
        }
    }

    let mut result = build_report(&db)?;
    let (hook_events, _) = hooks::count_hook_events(&hub.config.local);
    let bound_tools = hooks::bound_tool_ids(hub);
    if let Some(obj) = result.as_object_mut() {
        obj.insert("hook_enabled".into(), serde_json::json!(prefs.enabled));
        obj.insert("scan_logs".into(), serde_json::json!(prefs.scan_logs));
        obj.insert("hook_events".into(), serde_json::json!(hook_events));
        obj.insert("bound_tools".into(), serde_json::json!(bound_tools));
    }
    Ok(result)
}

fn build_report(db: &Connection) -> Result<Value, String> {
    let meta: Option<(String, String)> = db
        .query_row(
            "SELECT updated, warnings FROM metadata WHERE id = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let (files, skipped, unmatched): (i64, i64, i64) = db
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(skipped), 0), COALESCE(SUM(unmatched), 0) FROM logs",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|e| e.to_string())?;

    let mut stmt = db
        .prepare(
            "SELECT ts, asset, tool, target, called FROM (
               SELECT *, ROW_NUMBER() OVER (PARTITION BY turn ORDER BY called DESC, ts DESC, log_id) AS n
               FROM hits
             ) WHERE n = 1 ORDER BY ts, asset, tool, target",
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

    let now_utc = Utc::now();
    let local_today = now_utc.with_timezone(&Local).date_naive();
    let midnight_utc = Local
        .from_local_datetime(&local_today.and_time(NaiveTime::MIN))
        .earliest()
        .map(|dt| dt.with_timezone(&Utc))
        .unwrap_or_else(|| now_utc - Duration::hours(24));
    let recent_since = midnight_utc.min(now_utc - Duration::hours(24));

    #[derive(Clone)]
    struct DailyAccum {
        date: String,
        asset_id: String,
        tool: String,
        target_id: String,
        calls: i64,
        reads: i64,
        last_used: String,
    }
    let mut daily_order: Vec<(String, String, String, String)> = Vec::new();
    let mut daily_map: HashMap<(String, String, String, String), DailyAccum> = HashMap::new();
    let mut recent: Vec<Value> = Vec::new();

    for r in rows {
        let (ts, asset, tool, target, called) = r.map_err(|e| e.to_string())?;
        let Ok(occurred_fixed) = DateTime::parse_from_rfc3339(&ts) else {
            continue;
        };
        let occurred = occurred_fixed.with_timezone(&Utc);
        let date = occurred
            .with_timezone(&Local)
            .date_naive()
            .format("%Y-%m-%d")
            .to_string();
        let key = (date.clone(), asset.clone(), tool.clone(), target.clone());
        let entry = daily_map.entry(key.clone()).or_insert_with(|| {
            daily_order.push(key);
            DailyAccum {
                date: date.clone(),
                asset_id: asset.clone(),
                tool: tool.clone(),
                target_id: target.clone(),
                calls: 0,
                reads: 0,
                last_used: String::new(),
            }
        });
        if called != 0 {
            entry.calls += 1;
        } else {
            entry.reads += 1;
        }
        entry.last_used = ts.clone();

        if occurred >= recent_since && occurred <= now_utc {
            recent.push(serde_json::json!({
                "date": date,
                "asset_id": asset,
                "tool": tool,
                "target_id": target,
                "calls": called,
                "reads": 1 - called,
                "last_used": ts,
            }));
        }
    }

    let daily_json: Vec<Value> = daily_order
        .into_iter()
        .filter_map(|k| daily_map.remove(&k))
        .map(|d| {
            serde_json::json!({
                "date": d.date,
                "asset_id": d.asset_id,
                "tool": d.tool,
                "target_id": d.target_id,
                "calls": d.calls,
                "reads": d.reads,
                "last_used": d.last_used,
            })
        })
        .collect();

    let (updated_at, warnings): (Option<String>, Vec<String>) = match meta {
        Some((u, w)) => (Some(u), serde_json::from_str(&w).unwrap_or_default()),
        None => (None, Vec::new()),
    };

    Ok(serde_json::json!({
        "daily": daily_json,
        "recent": recent,
        "updated_at": updated_at,
        "files": files,
        "skipped": skipped,
        "unmatched": unmatched,
        "warnings": warnings,
    }))
}
