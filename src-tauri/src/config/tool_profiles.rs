use std::collections::BTreeMap;
use std::env;
use std::path::{Path, PathBuf};

pub const TOOLS: [&str; 15] = [
    "codex",
    "claude",
    "gemini",
    "grok",
    "opencode",
    "openclaw",
    "hermes",
    "pi",
    "minimax",
    "kimi",
    "deepseek",
    "agy",
    "omp",
    "copilot",
    "workbuddy",
];

pub fn is_valid_tool(tool: &str) -> bool {
    TOOLS.contains(&tool)
}

pub fn label(tool: &str) -> &'static str {
    match tool {
        "codex" => "Codex",
        "claude" => "Claude Code",
        "gemini" => "Gemini CLI",
        "grok" => "Grok",
        "opencode" => "OpenCode",
        "openclaw" => "OpenClaw",
        "hermes" => "Hermes",
        "pi" => "Pi",
        "minimax" => "MiniMax Code",
        "kimi" => "Kimi Code",
        "deepseek" => "DeepSeek Harness",
        "agy" => "Antigravity",
        "omp" => "omp",
        "copilot" => "Copilot CLI",
        "workbuddy" => "WorkBuddy",
        _ => "Unknown",
    }
}

pub fn default_project_dir(tool: &str) -> &'static str {
    match tool {
        "codex" => ".agents/skills",
        "claude" => ".claude/skills",
        "gemini" => ".agents/skills",
        "grok" => ".grok/skills",
        "opencode" => ".agents/skills",
        "openclaw" => ".agents/skills",
        "hermes" => ".agents/skills",
        "pi" => ".agents/skills",
        "minimax" => ".agents/skills",
        "kimi" => ".agents/skills",
        "deepseek" => ".agents/skills",
        "agy" => ".agents/skills",
        "omp" => ".omp/skills",
        "copilot" => ".agents/skills",
        "workbuddy" => ".codebuddy/skills",
        _ => "",
    }
}

pub fn expand_tilde(raw: &str, home: &Path) -> PathBuf {
    if raw == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        return home.join(rest);
    }
    PathBuf::from(raw)
}

pub fn user_home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(val) = env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return PathBuf::from(val);
        }
    }
    if let Some(val) = env::var_os("HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(val);
    }
    #[cfg(not(windows))]
    {
        if let Some(val) = env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return PathBuf::from(val);
        }
    }
    PathBuf::from("/")
}

pub fn default_homes(home: &Path, use_env: bool) -> BTreeMap<String, PathBuf> {
    let env_val = |name: &str, default: &str| -> String {
        if !use_env {
            return default.to_string();
        }
        env::var(name)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| default.to_string())
    };

    let env_path = |name: &str, default: PathBuf| -> PathBuf {
        let v = env_val(name, "");
        if v.is_empty() {
            default
        } else {
            expand_tilde(&v, home)
        }
    };

    let named_profile = |v: &str| -> bool {
        !v.is_empty()
            && v != "default"
            && v != "."
            && v != ".."
            && !v.contains(['/', '\\', ':'])
    };

    let minimax_profile = env_val("MINIMAX_PROFILE", "");
    let minimax_dir = if named_profile(&minimax_profile) {
        home.join(format!(".minimax-{minimax_profile}"))
    } else {
        home.join(".minimax")
    };

    let pi_cfg = env_val("PI_CONFIG_DIR", "");
    let omp_root = home.join(if pi_cfg.is_empty() { ".omp" } else { &pi_cfg });
    let pi_prof = env_val("PI_PROFILE", "");
    let omp_profile = env_val("OMP_PROFILE", &pi_prof);
    let omp_dir = if named_profile(&omp_profile) {
        omp_root.join("profiles").join(omp_profile).join("agent")
    } else {
        env_path("PI_CODING_AGENT_DIR", omp_root.join("agent"))
    };

    let mut map = BTreeMap::new();
    map.insert("codex".into(), env_path("CODEX_HOME", home.join(".codex")));
    map.insert(
        "claude".into(),
        env_path("CLAUDE_CONFIG_DIR", home.join(".claude")),
    );
    map.insert(
        "gemini".into(),
        env_path("GEMINI_CLI_HOME", home.to_path_buf()).join(".gemini"),
    );
    map.insert("grok".into(), env_path("GROK_HOME", home.join(".grok")));
    map.insert(
        "opencode".into(),
        env_path("XDG_CONFIG_HOME", home.join(".config")).join("opencode"),
    );
    map.insert(
        "openclaw".into(),
        env_path("OPENCLAW_STATE_DIR", home.join(".openclaw")),
    );
    map.insert(
        "hermes".into(),
        env_path("HERMES_HOME", home.join(".hermes")),
    );
    map.insert(
        "pi".into(),
        env_path("PI_CODING_AGENT_DIR", home.join(".pi").join("agent")),
    );
    let mavis_fallback = env_path("MAVIS_DATA_DIR", minimax_dir);
    map.insert(
        "minimax".into(),
        env_path("MINIMAX_DATA_DIR", mavis_fallback),
    );
    map.insert("kimi".into(), home.join(".kimi"));
    map.insert("deepseek".into(), env_path("DSH_HOME", home.join(".dsh")));
    map.insert("agy".into(), home.join(".gemini").join("config"));
    map.insert("omp".into(), omp_dir);
    map.insert(
        "copilot".into(),
        env_path("COPILOT_HOME", home.join(".copilot")),
    );
    map.insert("workbuddy".into(), home.join(".workbuddy"));
    map
}
