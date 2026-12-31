use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use super::{check_portable_name, is_blocked_name, is_ignored_name, is_link, INLINE_CODE_COLON_RE};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubagentFormat {
    Toml,
    Markdown,
}

impl SubagentFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Toml => "toml",
            Self::Markdown => "md",
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Toml => "toml",
            Self::Markdown => "markdown",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSubagentSpec {
    pub name: String,
    pub description: String,
    pub instructions: String,
    pub read_only: bool,
    pub subagent_tools: bool,
    pub model: Option<String>,
    pub format: SubagentFormat,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubagentDialectPreview {
    pub dialect: String,
    pub label: String,
    pub file_name: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubagentRenderedPreviews {
    pub source_format: String,
    pub read_only: bool,
    #[serde(default)]
    pub subagent_tools: bool,
    pub formats: BTreeMap<String, SubagentDialectPreview>,
}

const AGY_RESERVED_AGENTS: &[&str] = &["self", "browser", "research", "image-generator"];

const WRITE_TOOL_TOKENS: &[&str] = &[
    "edit",
    "edit_file",
    "multiedit",
    "multi_edit",
    "write",
    "write_file",
    "create_file",
    "replace",
    "patch",
    "notebookedit",
];

pub fn is_subagent_extension(path: &Path) -> bool {
    let lower = path
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    lower.ends_with(".toml") || lower.ends_with(".md")
}

pub fn is_reserved_markdown_doc(path: &Path) -> bool {
    let lower = path
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        lower.as_str(),
        "skill.md"
            | "readme.md"
            | "readme.zh-cn.md"
            | "agents.md"
            | "claude.md"
            | "gemini.md"
            | "grok.md"
            | "copilot-instructions.md"
            | "changelog.md"
            | "contributing.md"
            | "security.md"
            | "code_of_conduct.md"
            | "license.md"
    )
}

pub fn strip_agent_stem(path: &Path) -> String {
    let fname = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let lower = fname.to_ascii_lowercase();
    if lower.ends_with(".agent.md") && fname.len() > ".agent.md".len() {
        fname[..fname.len() - ".agent.md".len()].to_string()
    } else {
        path.file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default()
    }
}

pub fn parse_subagent_content(content: &str) -> Result<ParsedSubagentSpec, String> {
    let stripped = content.trim_start_matches('\u{feff}');
    let first_line = stripped.lines().next().map(str::trim).unwrap_or("");
    if first_line == "---" {
        parse_markdown_subagent(stripped)
    } else {
        parse_toml_subagent(stripped)
    }
}

fn validate_agent_name(raw_name: &str) -> Result<String, String> {
    let name = check_portable_name(raw_name)?;
    for ext in ["toml", "md"] {
        let candidate = format!("{name}.{ext}");
        if candidate.eq_ignore_ascii_case("meta.toml") || candidate.eq_ignore_ascii_case("skill.md")
        {
            return Err("这是资源元数据的保留名称".into());
        }
        let p = Path::new(&candidate);
        if is_ignored_name(p) || is_blocked_name(p) {
            return Err("请避免使用系统保留名称".into());
        }
    }
    Ok(name)
}

fn parse_toml_subagent(stripped: &str) -> Result<ParsedSubagentSpec, String> {
    let val: toml::Value = toml::from_str(stripped).map_err(|e| e.to_string())?;
    let Some(tbl) = val.as_table() else {
        return Err("资源元数据需要键值对".into());
    };
    let raw_name = tbl
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "请在资源正文中填写 name 字段".to_string())?;
    let name = validate_agent_name(raw_name)?;
    let desc = tbl
        .get("description")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "以下字段不能为空：'description'".to_string())?;
    let instr = tbl
        .get("developer_instructions")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "以下字段不能为空：'developer_instructions'".to_string())?;
    let sandbox_ro = tbl
        .get("sandbox_mode")
        .and_then(|v| v.as_str())
        .is_some_and(|s| s.trim().eq_ignore_ascii_case("read-only"));
    let flag_ro = tbl
        .get("read_only")
        .or_else(|| tbl.get("readonly"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let read_only = sandbox_ro || flag_ro;
    let raw_subagent_tools = tbl
        .get("subagent_tools")
        .and_then(|v| v.as_bool())
        .or_else(|| tbl.get("can_spawn_subagents").and_then(|v| v.as_bool()))
        .unwrap_or(false);
    let subagent_tools = !read_only && raw_subagent_tools;
    let model = tbl
        .get("model")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    Ok(ParsedSubagentSpec {
        name,
        description: desc.to_string(),
        instructions: instr.to_string(),
        read_only,
        subagent_tools,
        model,
        format: SubagentFormat::Toml,
    })
}

fn extract_yaml_string_list(val: &serde_yaml::Value) -> Vec<String> {
    match val {
        serde_yaml::Value::Sequence(seq) => seq
            .iter()
            .filter_map(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        serde_yaml::Value::String(s) => s
            .split(',')
            .map(|item| item.trim().trim_matches(|c| c == '"' || c == '\'').to_string())
            .filter(|item| !item.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

fn parse_markdown_subagent(stripped: &str) -> Result<ParsedSubagentSpec, String> {
    let normalized = stripped.replace("\r\n", "\n").replace('\r', "\n");
    let after_open = normalized
        .strip_prefix("---\n")
        .ok_or_else(|| "Subagent Markdown 需要以 --- 开始的 YAML 元数据".to_string())?;
    let (raw_header, raw_body) = if let Some(idx) = after_open.find("\n---\n") {
        (&after_open[..idx], &after_open[idx + 5..])
    } else if let Some( without_end ) = after_open.strip_suffix("\n---") {
        (without_end, "")
    } else {
        return Err("Subagent Markdown 的 YAML 元数据缺少结束分隔符 ---".into());
    };

    let mut header: Vec<String> = raw_header.lines().map(ToString::to_string).collect();
    let yaml_val: serde_yaml::Value = match serde_yaml::from_str(&header.join("\n")) {
        Ok(v) => v,
        Err(first_err) => {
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
    let get_val = |k: &str| map.get(serde_yaml::Value::String(k.into()));

    let raw_name = get_val("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "请在资源正文中填写 name 字段".to_string())?;
    let name = validate_agent_name(raw_name)?;

    let desc = get_val("description")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "以下字段不能为空：'description'".to_string())?;

    let instructions = raw_body.trim();
    if instructions.is_empty() {
        return Err("以下字段不能为空：'developer_instructions'（或 Markdown 正文提示词）".into());
    }

    let explicit_ro = get_val("readonly")
        .or_else(|| get_val("read_only"))
        .and_then(|v| v.as_bool());

    let explicit_subagent_tools = get_val("subagent_tools")
        .and_then(|v| v.as_bool())
        .or_else(|| get_val("can_spawn_subagents").and_then(|v| v.as_bool()));

    let disallowed = get_val("disallowedTools")
        .map(extract_yaml_string_list)
        .unwrap_or_default();
    let disallow_writes = disallowed.iter().any(|t| {
        let lower = t.to_ascii_lowercase();
        WRITE_TOOL_TOKENS.contains(&lower.as_str())
    });

    let tools = get_val("tools")
        .map(extract_yaml_string_list)
        .unwrap_or_default();
    let tools_has_invoke_subagent = tools
        .iter()
        .any(|t| t.eq_ignore_ascii_case("invoke_subagent"));
    let tools_imply_ro = !tools.is_empty()
        && !tools.iter().any(|t| {
            let lower = t.to_ascii_lowercase();
            WRITE_TOOL_TOKENS.contains(&lower.as_str())
                || lower == "*"
                || (lower == "invoke_subagent" && explicit_subagent_tools != Some(false))
        });

    let perm_ro = get_val("permissions")
        .and_then(|v| v.as_sequence())
        .is_some_and(|seq| {
            seq.iter().any(|entry| {
                let Some(m) = entry.as_mapping() else {
                    return false;
                };
                let action = m
                    .get(serde_yaml::Value::String("action".into()))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let effect = m
                    .get(serde_yaml::Value::String("effect".into()))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                action.eq_ignore_ascii_case("edit") && effect.eq_ignore_ascii_case("deny")
            })
        });

    let read_only = explicit_ro.unwrap_or(disallow_writes || tools_imply_ro || perm_ro);
    let subagent_tools =
        !read_only && explicit_subagent_tools.unwrap_or(tools_has_invoke_subagent);
    let model = get_val("model")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("inherit"))
        .map(ToString::to_string);

    Ok(ParsedSubagentSpec {
        name,
        description: desc.to_string(),
        instructions: instructions.to_string(),
        read_only,
        subagent_tools,
        model,
        format: SubagentFormat::Markdown,
    })
}

pub fn tool_agent_dialect(tool: &str) -> &'static str {
    match tool {
        "codex" => "codex",
        "claude" => "claude",
        "agy" => "agy",
        "gemini" => "gemini",
        "opencode" => "opencode",
        "copilot" => "copilot",
        _ => "markdown",
    }
}

pub fn tool_global_agent_rel(tool: &str) -> &'static str {
    match tool {
        "agy" => "plugins/localskillhub-agents/agents",
        _ => "agents",
    }
}

pub fn tool_project_agent_dir(tool: &str) -> &'static str {
    match tool {
        "codex" => ".codex/agents",
        "claude" => ".claude/agents",
        "agy" => ".agents/plugins/localskillhub-agents/agents",
        "gemini" => ".gemini/agents",
        "opencode" => ".opencode/agents",
        "copilot" => ".github/agents",
        "workbuddy" => ".codebuddy/agents",
        "kimi" => ".kimi/agents",
        "grok" => ".grok/agents",
        "openclaw" => ".openclaw/agents",
        "hermes" => ".hermes/agents",
        "pi" => ".pi/agents",
        "omp" => ".omp/agents",
        "minimax" => ".minimax/agents",
        "deepseek" => ".dsh/agents",
        _ => ".agents/agents",
    }
}

pub fn agy_safe_agent_name(install_name: &str) -> String {
    if AGY_RESERVED_AGENTS
        .iter()
        .any(|reserved| install_name.eq_ignore_ascii_case(reserved))
    {
        format!("lsh-{install_name}")
    } else {
        install_name.to_string()
    }
}

pub fn tool_agent_filename(tool: &str, install_name: &str) -> String {
    match tool_agent_dialect(tool) {
        "codex" => format!("{install_name}.toml"),
        "agy" => format!("{}.md", agy_safe_agent_name(install_name)),
        "copilot" => format!("{install_name}.agent.md"),
        _ => format!("{install_name}.md"),
    }
}

fn yaml_scalar(value: &str) -> String {
    let single_line = value
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    serde_json::to_string(&single_line).unwrap_or_else(|_| format!("\"{}\"", single_line.replace('"', "\\\"")))
}

pub fn render_dialect(spec: &ParsedSubagentSpec, install_name: &str, dialect: &str) -> (String, String) {
    let clean_body = spec.instructions.trim();
    match dialect {
        "codex" => {
            let mut tbl = toml::map::Map::new();
            tbl.insert("name".into(), toml::Value::String(install_name.to_string()));
            tbl.insert(
                "description".into(),
                toml::Value::String(spec.description.clone()),
            );
            if spec.read_only {
                tbl.insert("sandbox_mode".into(), toml::Value::String("read-only".into()));
            }
            tbl.insert(
                "developer_instructions".into(),
                toml::Value::String(format!("{clean_body}\n")),
            );
            let encoded = toml::to_string(&toml::Value::Table(tbl)).unwrap_or_default();
            (format!("{install_name}.toml"), encoded)
        }
        "agy" => {
            let agy_name = agy_safe_agent_name(install_name);
            let tools_line = if spec.read_only {
                "tools: [read_file, run_command, search_web]"
            } else if spec.subagent_tools {
                "tools: [read_file, edit_file, write_file, run_command, manage_task, search_web, invoke_subagent, manage_subagents, send_message]"
            } else {
                "tools: [read_file, edit_file, write_file, run_command, manage_task, search_web]"
            };
            let out = format!(
                "---\nname: {agy_name}\ndescription: {}\nsubagent: true\nmainAgent: false\n{tools_line}\n---\n\n{clean_body}\n",
                yaml_scalar(&spec.description)
            );
            (format!("{agy_name}.md"), out)
        }
        "claude" => {
            let ro_block = if spec.read_only {
                "\ndisallowedTools: [Write, Edit, MultiEdit]"
            } else {
                ""
            };
            let out = format!(
                "---\nname: {install_name}\ndescription: {}{ro_block}\n---\n\n{clean_body}\n",
                yaml_scalar(&spec.description)
            );
            (format!("{install_name}.md"), out)
        }
        "gemini" => {
            let ro_block = if spec.read_only {
                "\ntools:\n  - read_file\n  - glob\n  - grep"
            } else {
                ""
            };
            let out = format!(
                "---\nname: {install_name}\ndescription: {}{ro_block}\n---\n\n{clean_body}\n",
                yaml_scalar(&spec.description)
            );
            (format!("{install_name}.md"), out)
        }
        "opencode" => {
            let ro_block = if spec.read_only {
                "\npermissions:\n  - action: edit\n    resource: \"*\"\n    effect: deny"
            } else {
                ""
            };
            let out = format!(
                "---\nname: {install_name}\ndescription: {}\nmode: subagent{ro_block}\n---\n\n{clean_body}\n",
                yaml_scalar(&spec.description)
            );
            (format!("{install_name}.md"), out)
        }
        "copilot" => {
            let ro_block = if spec.read_only {
                "\ntools: [\"read\", \"search\"]"
            } else {
                ""
            };
            let out = format!(
                "---\nname: {install_name}\ndescription: {}{ro_block}\n---\n\n{clean_body}\n",
                yaml_scalar(&spec.description)
            );
            (format!("{install_name}.agent.md"), out)
        }
        _ => {
            let ro_block = if spec.read_only {
                "\nreadonly: true"
            } else {
                ""
            };
            let out = format!(
                "---\nname: {install_name}\ndescription: {}{ro_block}\n---\n\n{clean_body}\n",
                yaml_scalar(&spec.description)
            );
            (format!("{install_name}.md"), out)
        }
    }
}

fn toml_has_custom_subagent_keys(content: &str) -> bool {
    toml::from_str::<toml::Value>(content.trim_start_matches('\u{feff}'))
        .ok()
        .and_then(|v| {
            v.as_table().map(|tbl| {
                tbl.contains_key("subagent_tools") || tbl.contains_key("can_spawn_subagents")
            })
        })
        .unwrap_or(false)
}

pub fn build_rendered_previews(
    content: &str,
    install_name_override: Option<&str>,
) -> Result<SubagentRenderedPreviews, String> {
    let spec = parse_subagent_content(content)?;
    let install_name = install_name_override.unwrap_or(&spec.name);
    let dialects = [
        ("claude", "Claude Code (.claude/agents/*.md)"),
        ("agy", "Antigravity (plugins/.../agents/*.md)"),
        ("codex", "Codex (.codex/agents/*.toml)"),
        ("gemini", "Gemini CLI (.gemini/agents/*.md)"),
        ("opencode", "OpenCode (.opencode/agents/*.md)"),
        ("copilot", "GitHub Copilot (.copilot/agents/*.agent.md)"),
        ("markdown", "通用 Markdown (WorkBuddy / Kimi / Pi / 其他)"),
    ];
    let mut formats = BTreeMap::new();
    for (dialect, label) in dialects {
        let (file_name, rendered) = if dialect == "codex"
            && spec.format == SubagentFormat::Toml
            && spec.name == install_name
            && !spec.subagent_tools
            && !toml_has_custom_subagent_keys(content)
        {
            (format!("{install_name}.toml"), content.to_string())
        } else {
            render_dialect(&spec, install_name, dialect)
        };
        formats.insert(
            dialect.to_string(),
            SubagentDialectPreview {
                dialect: dialect.to_string(),
                label: label.to_string(),
                file_name,
                content: rendered,
            },
        );
    }
    Ok(SubagentRenderedPreviews {
        source_format: spec.format.as_str().to_string(),
        read_only: spec.read_only,
        subagent_tools: spec.subagent_tools,
        formats,
    })
}

pub fn materialize_subagent_for_tool(
    root: &Path,
    slug: &str,
    install_name: &str,
    raw_source_path: &Path,
    tool: &str,
) -> Result<PathBuf, String> {
    let bytes = fs::read(raw_source_path).map_err(|e| e.to_string())?;
    let content = String::from_utf8(bytes).map_err(|e| e.to_string())?;
    let spec = parse_subagent_content(&content)?;
    let dialect = tool_agent_dialect(tool);

    // Keep direct library file link when canonical format already matches Codex TOML without rename or custom subagent_tools keys.
    if dialect == "codex"
        && spec.format == SubagentFormat::Toml
        && spec.name == install_name
        && !spec.subagent_tools
        && !toml_has_custom_subagent_keys(&content)
    {
        return Ok(raw_source_path.to_path_buf());
    }

    let clean_slug = super::check_slug(slug)?;
    let (file_name, rendered) = render_dialect(&spec, install_name, dialect);
    let out_dir = root
        .join(".local")
        .join("rendered-agents")
        .join(dialect)
        .join(&clean_slug);
    super::assert_real_path(&out_dir, true)?;
    if is_link(&out_dir) {
        return Err(format!("拒绝写入符号链接缓存目录：{}", out_dir.display()));
    }
    fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    let out_file = out_dir.join(&file_name);
    super::assert_real_path(&out_file, true)?;
    if is_link(&out_file) {
        return Err(format!("拒绝覆盖符号链接缓存文件：{}", out_file.display()));
    }
    let needs_write = match fs::read(&out_file) {
        Ok(existing) => existing != rendered.as_bytes(),
        Err(_) => true,
    };
    if needs_write {
        let mut tmp = tempfile::Builder::new()
            .prefix(".agent-")
            .tempfile_in(&out_dir)
            .map_err(|e| e.to_string())?;
        tmp.write_all(rendered.as_bytes()).map_err(|e| e.to_string())?;
        tmp.as_file().sync_all().map_err(|e| e.to_string())?;
        fs::rename(tmp.into_temp_path(), &out_file).map_err(|e| e.to_string())?;
    }
    Ok(out_file)
}

pub fn refresh_materialized_subagent(root: &Path, slug: &str, install_name: &str, raw_source_path: &Path) {
    let cache_base = root.join(".local").join("rendered-agents");
    if !cache_base.is_dir() {
        return;
    }
    for tool in ["codex", "claude", "agy", "gemini", "opencode", "copilot", "workbuddy"] {
        let dialect = tool_agent_dialect(tool);
        if cache_base.join(dialect).join(slug).is_dir() {
            let _ = materialize_subagent_for_tool(root, slug, install_name, raw_source_path, tool);
        }
    }
}

pub fn reconcile_agy_agent_plugin(agents_dir: &Path, target_id: &str) -> Result<(), String> {
    let Some(plugin_dir) = agents_dir.parent() else {
        return Ok(());
    };
    if is_link(plugin_dir) {
        return Ok(());
    }
    let has_agents = fs::read_dir(agents_dir)
        .ok()
        .map(|rd| {
            rd.flatten().any(|entry| {
                let name = entry.file_name().to_string_lossy().to_string();
                !name.starts_with('.') && name.to_ascii_lowercase().ends_with(".md")
            })
        })
        .unwrap_or(false);

    let manifest_path = plugin_dir.join("plugin.json");
    if has_agents {
        let plugin_name = if target_id == "global" {
            "localskillhub-agents".to_string()
        } else {
            format!("localskillhub-agents-{target_id}")
        };
        let manifest = serde_json::json!({
            "name": plugin_name,
            "displayName": if target_id == "global" {
                "LocalSkillHub Agents".to_string()
            } else {
                format!("LocalSkillHub Agents ({target_id})")
            },
            "version": "1.0.0",
            "description": "Custom subagents managed and synchronized across tools by LocalSkillHub."
        });
        let text = format!(
            "{}\n",
            serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?
        );
        if !is_link(&manifest_path) {
            let needs_write = match fs::read(&manifest_path) {
                Ok(existing) => existing != text.as_bytes(),
                Err(_) => true,
            };
            if needs_write {
                fs::create_dir_all(plugin_dir).map_err(|e| e.to_string())?;
                fs::write(&manifest_path, text.as_bytes()).map_err(|e| e.to_string())?;
            }
        }
    } else {
        if manifest_path.is_file() && !is_link(&manifest_path) {
            let _ = fs::remove_file(&manifest_path);
        }
        let _ = fs::remove_dir(agents_dir);
        let _ = fs::remove_dir(plugin_dir);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_both_toml_and_markdown_subagents_and_renders_all_dialects() {
        let toml_src = r#"
name = "rust-engineer"
description = "Senior Rust systems specialist"
sandbox_mode = "read-only"
developer_instructions = """
Own Rust work with strict ownership and type safety.
"""
"#;
        let spec_toml = parse_subagent_content(toml_src).unwrap();
        assert_eq!(spec_toml.name, "rust-engineer");
        assert_eq!(spec_toml.format, SubagentFormat::Toml);
        assert!(spec_toml.read_only);

        let (_, agy_md) = render_dialect(&spec_toml, "rust-engineer", "agy");
        assert!(agy_md.contains("subagent: true"));
        assert!(agy_md.contains("mainAgent: false"));
        assert!(agy_md.contains("tools: [read_file, run_command, search_web]"));
        assert!(!agy_md.contains("edit_file"));

        let md_parsed_back = parse_subagent_content(&agy_md).unwrap();
        assert_eq!(md_parsed_back.name, "rust-engineer");
        assert_eq!(md_parsed_back.format, SubagentFormat::Markdown);
        assert!(md_parsed_back.read_only);

        let (codex_fname, codex_toml) = render_dialect(&md_parsed_back, "rust-engineer", "codex");
        assert_eq!(codex_fname, "rust-engineer.toml");
        let reparsed_toml = parse_subagent_content(&codex_toml).unwrap();
        assert_eq!(reparsed_toml.name, "rust-engineer");
        assert!(reparsed_toml.read_only);

        let (copilot_fname, copilot_md) = render_dialect(&spec_toml, "rust-engineer", "copilot");
        assert_eq!(copilot_fname, "rust-engineer.agent.md");
        assert!(copilot_md.contains("tools: [\"read\", \"search\"]"));

        let (_, opencode_md) = render_dialect(&spec_toml, "rust-engineer", "opencode");
        assert!(opencode_md.contains("mode: subagent"));

        // Reserved Antigravity name prefixing
        assert_eq!(agy_safe_agent_name("research"), "lsh-research");
        assert_eq!(agy_safe_agent_name("rust-engineer"), "rust-engineer");
    }

    #[test]
    fn toml_subagent_tools_renders_agy_spawners_without_define_and_sanitizes_codex_materialization() {
        let tmp = tempfile::tempdir().unwrap();
        let root_buf = fs::canonicalize(tmp.path()).unwrap();
        let root = root_buf.as_path();
        let lib_dir = root.join("library/subagent/sogf-orchestrator");
        fs::create_dir_all(&lib_dir).unwrap();

        let coord_toml = r#"
name = "sogf-orchestrator"
description = "Wave-based Level-2 coordinator"
subagent_tools = true
developer_instructions = """
Coordinate Wave 1 scouts, Wave 2 makers, and Wave 3 checkers.
"""
"#;
        let raw_coord_path = lib_dir.join("sogf-orchestrator.toml");
        fs::write(&raw_coord_path, coord_toml).unwrap();

        let spec = parse_subagent_content(coord_toml).unwrap();
        assert_eq!(spec.name, "sogf-orchestrator");
        assert!(!spec.read_only);
        assert!(spec.subagent_tools);

        // Alias `can_spawn_subagents = true` also enables `subagent_tools`
        let alias_toml = r#"
name = "wave-lead"
description = "Alias coordinator"
can_spawn_subagents = true
developer_instructions = "Lead wave."
"#;
        let alias_spec = parse_subagent_content(alias_toml).unwrap();
        assert!(!alias_spec.read_only);
        assert!(alias_spec.subagent_tools);

        // Antigravity (`agy`) rendering gets invoke_subagent, manage_subagents, send_message, NEVER define_subagent
        let (agy_fname, agy_md) = render_dialect(&spec, "sogf-orchestrator", "agy");
        assert_eq!(agy_fname, "sogf-orchestrator.md");
        assert!(agy_md.contains(
            "tools: [read_file, edit_file, write_file, run_command, manage_task, search_web, invoke_subagent, manage_subagents, send_message]"
        ));
        assert!(!agy_md.contains("define_subagent"));

        // Round-tripping rendered `agy` Markdown preserves `subagent_tools == true`
        let reparsed_agy = parse_subagent_content(&agy_md).unwrap();
        assert!(!reparsed_agy.read_only);
        assert!(reparsed_agy.subagent_tools);

        // Codex rendering omits `subagent_tools` and `can_spawn_subagents`
        let (codex_fname, codex_toml) = render_dialect(&spec, "sogf-orchestrator", "codex");
        assert_eq!(codex_fname, "sogf-orchestrator.toml");
        assert!(!codex_toml.contains("subagent_tools"));
        assert!(!codex_toml.contains("can_spawn_subagents"));
        let codex_tbl: toml::Value = toml::from_str(&codex_toml).unwrap();
        assert!(codex_tbl.get("subagent_tools").is_none());

        // Previews expose `subagent_tools = true` and sanitized Codex preview
        let previews = build_rendered_previews(coord_toml, None).unwrap();
        assert!(previews.subagent_tools);
        assert!(!previews.read_only);
        assert!(!previews.formats["codex"].content.contains("subagent_tools"));
        assert!(previews.formats["agy"].content.contains("invoke_subagent"));
        assert!(!previews.formats["agy"].content.contains("define_subagent"));

        // `materialize_subagent_for_tool` for `codex` writes sanitized file into `.local/rendered-agents/codex/`
        let materialized_codex = materialize_subagent_for_tool(
            root,
            "sogf-orchestrator",
            "sogf-orchestrator",
            &raw_coord_path,
            "codex",
        )
        .unwrap();
        assert_ne!(materialized_codex, raw_coord_path);
        assert_eq!(
            materialized_codex,
            root.join(".local/rendered-agents/codex/sogf-orchestrator/sogf-orchestrator.toml")
        );
        let disk_codex = fs::read_to_string(&materialized_codex).unwrap();
        assert!(!disk_codex.contains("subagent_tools"));
        assert_eq!(disk_codex, codex_toml);

        // Standard leaf TOML without `subagent_tools` still links directly to `raw_source_path` and omits spawner tools
        let leaf_dir = root.join("library/subagent/sogf-maker");
        fs::create_dir_all(&leaf_dir).unwrap();
        let leaf_toml = r#"
name = "sogf-maker"
description = "Leaf read-write maker"
developer_instructions = "Implement changes."
"#;
        let raw_leaf_path = leaf_dir.join("sogf-maker.toml");
        fs::write(&raw_leaf_path, leaf_toml).unwrap();
        let leaf_spec = parse_subagent_content(leaf_toml).unwrap();
        assert!(!leaf_spec.read_only);
        assert!(!leaf_spec.subagent_tools);
        let (_, leaf_agy) = render_dialect(&leaf_spec, "sogf-maker", "agy");
        assert!(leaf_agy.contains(
            "tools: [read_file, edit_file, write_file, run_command, manage_task, search_web]"
        ));
        assert!(!leaf_agy.contains("invoke_subagent"));
        assert!(!leaf_agy.contains("manage_subagents"));
        assert!(!leaf_agy.contains("send_message"));
        assert!(!leaf_agy.contains("define_subagent"));
        let leaf_codex_path = materialize_subagent_for_tool(
            root,
            "sogf-maker",
            "sogf-maker",
            &raw_leaf_path,
            "codex",
        )
        .unwrap();
        assert_eq!(leaf_codex_path, raw_leaf_path);

        // Read-only TOML containing a stray `subagent_tools = true` forces `spec.subagent_tools == false`
        // AND still sanitizes `subagent_tools` out of Codex materialization.
        let ro_dir = root.join("library/subagent/ro-sanitized");
        fs::create_dir_all(&ro_dir).unwrap();
        let ro_custom_toml = r#"
name = "ro-sanitized"
description = "Read-only with custom key"
sandbox_mode = "read-only"
subagent_tools = true
developer_instructions = "Inspect only."
"#;
        let raw_ro_path = ro_dir.join("ro-sanitized.toml");
        fs::write(&raw_ro_path, ro_custom_toml).unwrap();
        let ro_codex_path = materialize_subagent_for_tool(
            root,
            "ro-sanitized",
            "ro-sanitized",
            &raw_ro_path,
            "codex",
        )
        .unwrap();
        assert_ne!(ro_codex_path, raw_ro_path);
        let ro_codex_disk = fs::read_to_string(&ro_codex_path).unwrap();
        assert!(!ro_codex_disk.contains("subagent_tools"));
        assert!(ro_codex_disk.contains("sandbox_mode = \"read-only\""));
    }

    #[test]
    fn markdown_and_readonly_subagent_tools_enforce_depth_and_readonly_invariants() {
        // 1. Markdown with explicit `subagent_tools: true`
        let md_flag = "---\nname: md-coord\ndescription: Markdown coordinator\nsubagent_tools: true\n---\n\nCoordinate tasks.\n";
        let spec_flag = parse_subagent_content(md_flag).unwrap();
        assert!(!spec_flag.read_only);
        assert!(spec_flag.subagent_tools);

        // 2. Markdown with `can_spawn_subagents: true`
        let md_alias = "---\nname: md-alias\ndescription: Alias coordinator\ncan_spawn_subagents: true\n---\n\nCoordinate tasks.\n";
        let spec_alias = parse_subagent_content(md_alias).unwrap();
        assert!(!spec_alias.read_only);
        assert!(spec_alias.subagent_tools);

        // 3. Markdown with `tools: [..., invoke_subagent]` (both with and without edit_file)
        let md_tools_rw = "---\nname: md-tools-rw\ndescription: Tools coordinator\ntools: [read_file, edit_file, invoke_subagent, send_message]\n---\n\nCoordinate tasks.\n";
        let spec_tools_rw = parse_subagent_content(md_tools_rw).unwrap();
        assert!(!spec_tools_rw.read_only);
        assert!(spec_tools_rw.subagent_tools);

        let md_tools_pure = "---\nname: md-tools-pure\ndescription: Pure coordinator\ntools:\n  - read_file\n  - invoke_subagent\n  - manage_subagents\n  - send_message\n---\n\nCoordinate tasks without direct edits.\n";
        let spec_tools_pure = parse_subagent_content(md_tools_pure).unwrap();
        assert!(!spec_tools_pure.read_only);
        assert!(spec_tools_pure.subagent_tools);

        // Explicit `subagent_tools: false` overrides `invoke_subagent` in tools
        let md_explicit_off = "---\nname: md-off\ndescription: Disabled coordinator\nsubagent_tools: false\ntools: [read_file, edit_file, invoke_subagent]\n---\n\nLeaf only.\n";
        let spec_off = parse_subagent_content(md_explicit_off).unwrap();
        assert!(!spec_off.read_only);
        assert!(!spec_off.subagent_tools);

        // 4. Read-only subagents ALWAYS force `subagent_tools == false` across TOML and Markdown
        let ro_toml = r#"
name = "sogf-scout"
description = "Read-only scout"
sandbox_mode = "read-only"
subagent_tools = true
developer_instructions = "Scout only."
"#;
        let spec_ro_toml = parse_subagent_content(ro_toml).unwrap();
        assert!(spec_ro_toml.read_only);
        assert!(!spec_ro_toml.subagent_tools);
        let (_, ro_agy) = render_dialect(&spec_ro_toml, "sogf-scout", "agy");
        assert!(ro_agy.contains("tools: [read_file, run_command, search_web]"));
        assert!(!ro_agy.contains("invoke_subagent"));

        let ro_toml_flag = r#"
name = "sogf-checker"
description = "Read-only checker"
read_only = true
can_spawn_subagents = true
developer_instructions = "Check only."
"#;
        let spec_ro_flag = parse_subagent_content(ro_toml_flag).unwrap();
        assert!(spec_ro_flag.read_only);
        assert!(!spec_ro_flag.subagent_tools);

        let ro_md_explicit = "---\nname: ro-md-1\ndescription: Read-only MD\nreadonly: true\nsubagent_tools: true\ntools: [read_file, edit_file, invoke_subagent]\n---\n\nCheck only.\n";
        let spec_ro_md1 = parse_subagent_content(ro_md_explicit).unwrap();
        assert!(spec_ro_md1.read_only);
        assert!(!spec_ro_md1.subagent_tools);

        let ro_md_disallowed = "---\nname: ro-md-2\ndescription: Disallowed writes\ndisallowedTools: [Write, Edit, MultiEdit]\nsubagent_tools: true\n---\n\nCheck only.\n";
        let spec_ro_md2 = parse_subagent_content(ro_md_disallowed).unwrap();
        assert!(spec_ro_md2.read_only);
        assert!(!spec_ro_md2.subagent_tools);

        let ro_md_tools = "---\nname: ro-md-3\ndescription: Read tools only\ntools: [read_file, search_web]\nsubagent_tools: true\n---\n\nCheck only.\n";
        let spec_ro_md3 = parse_subagent_content(ro_md_tools).unwrap();
        assert!(spec_ro_md3.read_only);
        assert!(!spec_ro_md3.subagent_tools);

        // 5. Leaf read-write Markdown defaults to `subagent_tools == false` and omits `invoke_subagent`
        let leaf_md = "---\nname: leaf-maker\ndescription: Leaf maker\n---\n\nBuild feature.\n";
        let spec_leaf_md = parse_subagent_content(leaf_md).unwrap();
        assert!(!spec_leaf_md.read_only);
        assert!(!spec_leaf_md.subagent_tools);
        let (_, leaf_md_agy) = render_dialect(&spec_leaf_md, "leaf-maker", "agy");
        assert!(leaf_md_agy.contains(
            "tools: [read_file, edit_file, write_file, run_command, manage_task, search_web]"
        ));
        assert!(!leaf_md_agy.contains("invoke_subagent"));
        assert!(!leaf_md_agy.contains("define_subagent"));
    }
}
