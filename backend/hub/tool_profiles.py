"""Default Agent Skills discovery paths; source references in docs/tool-paths.md."""

from __future__ import annotations

import os
from pathlib import Path

LABELS: dict[str, str] = {
    "codex": "Codex",
    "claude": "Claude Code",
    "gemini": "Gemini CLI",
    "grok": "Grok",
    "opencode": "OpenCode",
    "openclaw": "OpenClaw",
    "hermes": "Hermes",
    "pi": "Pi",
    "minimax": "MiniMax Code",
    "kimi": "Kimi Code",
    "deepseek": "DeepSeek Harness",
    "agy": "agy",
    "omp": "omp",
    "copilot": "Copilot CLI",
    "workbuddy": "WorkBuddy",
}
TOOLS = tuple(LABELS)

# Use the documented Agent Skills compatibility location when available.
# Clients without a verified project discovery path require local configuration.
PROJECT_DIRS: dict[str, str] = {
    "codex": ".agents/skills",
    "claude": ".claude/skills",
    "gemini": ".agents/skills",
    "grok": ".grok/skills",
    "opencode": ".agents/skills",
    "openclaw": ".agents/skills",
    "hermes": ".agents/skills",
    "pi": ".agents/skills",
    "minimax": ".agents/skills",
    "kimi": ".agents/skills",
    "deepseek": ".agents/skills",
    "agy": ".agents/skills",
    "omp": ".omp/skills",
    "copilot": ".agents/skills",
    "workbuddy": ".codebuddy/skills",
}


def default_homes(home: Path, *, use_env: bool) -> dict[str, Path]:
    """Return documented user configuration roots (the caller appends 'skills')."""

    def env_value(name: str, default: str = "") -> str:
        return os.environ.get(name, default).strip() if use_env else default

    def env_path(name: str, default: Path) -> Path:
        override = env_value(name)
        return Path(override).expanduser() if override else default

    def named_profile(value: str) -> bool:
        return bool(
            value and value not in {"default", ".", ".."} and not any(c in value for c in "/\\:")
        )

    minimax_profile = env_value("MINIMAX_PROFILE")
    minimax_dir = home / (
        f".minimax-{minimax_profile}" if named_profile(minimax_profile) else ".minimax"
    )

    omp_root = home / (env_value("PI_CONFIG_DIR") or ".omp")
    omp_profile = env_value("OMP_PROFILE", env_value("PI_PROFILE"))
    if named_profile(omp_profile):
        omp_dir = omp_root / "profiles" / omp_profile / "agent"
    else:
        omp_dir = env_path("PI_CODING_AGENT_DIR", omp_root / "agent")

    return {
        "codex": env_path("CODEX_HOME", home / ".codex"),
        "claude": env_path("CLAUDE_CONFIG_DIR", home / ".claude"),
        "gemini": env_path("GEMINI_CLI_HOME", home) / ".gemini",
        "grok": env_path("GROK_HOME", home / ".grok"),
        "opencode": env_path("XDG_CONFIG_HOME", home / ".config") / "opencode",
        "openclaw": env_path("OPENCLAW_STATE_DIR", home / ".openclaw"),
        "hermes": env_path("HERMES_HOME", home / ".hermes"),
        "pi": env_path("PI_CODING_AGENT_DIR", home / ".pi" / "agent"),
        "minimax": env_path("MINIMAX_DATA_DIR", env_path("MAVIS_DATA_DIR", minimax_dir)),
        "kimi": home / ".kimi",
        "deepseek": env_path("DSH_HOME", home / ".dsh"),
        "agy": home / ".gemini" / "config",
        "omp": omp_dir,
        "copilot": env_path("COPILOT_HOME", home / ".copilot"),
        "workbuddy": home / ".workbuddy",
    }
