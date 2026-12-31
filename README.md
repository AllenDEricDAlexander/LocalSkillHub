# LocalSkillHub

<p align="center">
  <img src="public/mark.svg" alt="LocalSkillHub" width="72" height="72">
</p>

<p align="center">
  <a href="https://github.com/AllenDEricDAlexander/LocalSkillHub/actions/workflows/check.yml"><img src="https://img.shields.io/github/actions/workflow/status/AllenDEricDAlexander/LocalSkillHub/check.yml?branch=main&amp;label=CI" alt="CI Status"></a>
  <a href="https://github.com/AllenDEricDAlexander/LocalSkillHub/releases"><img src="https://img.shields.io/github/v/release/AllenDEricDAlexander/LocalSkillHub" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/AllenDEricDAlexander/LocalSkillHub" alt="MIT License"></a>
</p>

English | [简体中文](README.zh-CN.md)

Native Rust + Tauri 2 desktop app and CLI for managing AI Skills, Subagents, MCP, Plugins, and Prompts across 15 tools.

LocalSkillHub stores your Skills (`SKILL.md` directories), multi-tool Subagents (`.md` / `.agent.md` Markdown + YAML frontmatter or Codex `.toml`), MCP server definitions (`library/mcp/`), Plugins (`library/plugin/`), and per-tool Default Prompts (`library/prompts/`) inside a local or Git-backed resource repository (such as a personal `MyHub` repo), binds project roots via native folder pickers, and distributes resources to **15 AI coding tools**. No background daemon, browser, Python runtime, or local HTTP server is required.

This application source repository ships with a sample `obra/superpowers` collection (15 Skills) under `library/` for out-of-the-box exploration, plus the official [`skills/localskillhub/`](skills/localskillhub/SKILL.md) CLI Skill so your personal hub can track and update it from upstream. The desktop UI supports **6 languages** (`zh`, `en`, `fr`, `ru`, `es`, `ar`, including full RTL layout for Arabic), and built-in usage analytics combine **15-tool opt-in Hook Usage Monitoring (`#/hooks`)** with offline session-log backfill and startup/focus auto-refresh.

## Features

- **Single-repo resource ownership and no-Git local init**: Keep Skills, Subagents, MCP servers, Plugins, and Default Prompts in one Git-backed or pure-local (`localskillhub init`) repository (`library/` + on-demand `targets/`), with redacted-by-default `.zip` migration bundles (`export` / `import-bundle` preview and merge).
- **15-tool Subagent projection across 7 dialects**: Author or import canonical Subagents in Markdown + YAML frontmatter (`.md` / `.agent.md`) or Codex `.toml`, preview all **7 dialects** live in the UI (`Codex`, `Claude`, `Gemini`, `Antigravity` synthesized `localskillhub-agents` plugin, `OpenCode`, `Copilot`, and generic `.md`), and project read-only sandbox rules automatically across all 15 tools.
- **Explicit two-step symlink distribution, adoption, and rollback**: Assign Skills and Subagents globally or per project (including dynamic whole-group subscriptions), preview the link plan (`create` / `relink` / `remove` / `adopt` / `conflict`), back up adopted installs to `.local/backups/`, track rollbackable actions in `.local/state.sqlite`, and deduplicate shared `.agents/skills` directories.
- **MCP, Plugin, and Default Prompts workbenches**:
  - **MCP Workbench**: Store server definitions under `library/mcp/`, isolate secrets in `.local/mcp-secrets.toml` (`0600` permissions), and merge non-destructively across **5 config schemas** (standard JSON `mcpServers`, Gemini JSON, OpenCode JSON `mcp`, Codex TOML `mcp_servers`, and Hermes YAML).
  - **Plugin Workbench**: Author, scan, and symlink-distribute **9 plugin/extension formats** (`Antigravity`, `Claude`, `Codex` `.codex-plugin/plugin.json`, `Gemini`, `OpenCode`, `OpenClaw`, `Hermes`, `Pi` / `omp`, and generic bundles) with a multi-tool `plugin_scan` discovery modal featuring per-tool filter pills.
  - **Default Prompts Workbench**: Manage per-tool global and project instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `GROK.md`, `copilot-instructions.md`) with inline secret-leak blocking.
- **Global drag-and-drop ordering and tool visibility**: Reorder tools, resource groups, Skills/Subagents, MCP servers, and Plugins or hide unused tools globally via `targets/order.toml` (`hidden_tools`) and the `order` CLI.
- **15-tool Hook usage monitoring and upstream tracking**: Bind opt-in fail-open usage Hooks across all 15 tools (`#/hooks`) alongside offline session backfill and startup/focus auto-refresh; track public GitHub repos (SHA-1 40-char and SHA-256 64-char object formats) and [SkillHub](https://skillhub.cn/install/skillhub.md) packages with content-digest comparison and `.local/upstream-backups/`.
- **6-language UI (with RTL) and 65-operation headless CLI**: Switch live between `zh`, `en`, `fr`, `ru`, `es`, and `ar` (RTL), run the headless Rust CLI emitting UTF-8 JSON across all **65 typed operations (`16` read-only)**, and publish via scoped Git sync (`library/` + `targets/` only with secret blocking, `--ff-only` pull, and MAC-addressed `targets/devices.toml`).

## Project Status

> [!IMPORTANT]
> LocalSkillHub is currently at `v0.2.2` (Beta). Core workflows are tested across macOS, Windows, and Linux in CI, while CLI schemas and on-disk formats may continue evolving before `v1.0.0`. All symlink changes remain strictly preview-confirmed.

## Contents

- [Quick Start](#quick-start)
- [Requirements](#requirements)
- [Installation](#installation)
- [Configuration](#configuration)
- [Usage](#usage)
- [Supported Tools](#supported-tools)
- [Project Structure](#project-structure)
- [Architecture](#architecture)
- [Testing and Verification](#testing-and-verification)
- [Build and Release](#build-and-release)
- [Compatibility](#compatibility)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)
- [Maintainers](#maintainers)
- [License](#license)

## Quick Start

### Prerequisites

- Git (optional for pure-local hubs via `localskillhub init`; required for cloning or built-in Git sync)
- Node.js `>= 22.12.0` (with npm) and Rust stable `>= 1.92` if building from source
- Windows users: enable Developer Mode (or use an account permitted to create symbolic links) and ensure WebView2 is installed

### 1. Get the app or clone the repository

Download the installer for your platform from [GitHub Releases](https://github.com/AllenDEricDAlexander/LocalSkillHub/releases), or clone the source repository to test the headless CLI right away:

```sh
git clone https://github.com/AllenDEricDAlexander/LocalSkillHub.git
cd LocalSkillHub
```

### 2. Verify with the headless CLI

Run the bundled launcher against the repository's sample `obra/superpowers` library (no desktop window opens):

```sh
./localskillhub list --ids-only
```

Expected output:

```json
{"count":15,"ids":["skill/brainstorming","skill/diagnosing-superpowers","skill/dispatching-parallel-agents","skill/executing-plans","skill/finishing-a-development-branch","skill/receiving-code-review","skill/requesting-code-review","skill/subagent-driven-development","skill/systematic-debugging","skill/test-driven-development","skill/using-git-worktrees","skill/using-superpowers","skill/verification-before-completion","skill/writing-plans","skill/writing-skills"],"issues":[]}
```

### 3. Open or initialize your resource hub in the desktop app

1. Launch **LocalSkillHub** (use the top-bar switcher to pick any of the 6 UI languages: `zh`, `en`, `fr`, `ru`, `es`, `ar`).
2. Select an existing resource hub containing `library/` (such as `MyHub` or this repository), create a pure-local workspace without Git, or restore directly from a `.zip` migration bundle. The app remembers this path for future launches.
3. Review tool paths and tool visibility under **Settings** (`本机设置`), then proceed to [Usage](#usage).

## Requirements

### End Users (Prebuilt Installers)

| Requirement | Minimum | Recommended | Notes |
| --- | --- | --- | --- |
| macOS | 12.0 | Latest | Separate `aarch64` (Apple Silicon) and `x86_64` (Intel) DMGs |
| Windows | Windows 10 x64 | Windows 11 x64 | Requires WebView2 and Developer Mode (or symlink privilege) |
| Linux | x86_64 with WebKitGTK 4.1 | Ubuntu 22.04+ / Fedora | `.deb` and `.rpm` pull in desktop dependencies automatically |
| Git | 2.x | Latest | Required only for built-in Git sync and credentials |

### Building from Source

| Dependency | Minimum | Notes |
| --- | --- | --- |
| Node.js | `22.12.0` | Enforced in `package.json` (`engines.node`) |
| Rust (stable) | `1.92` | Enforced in `src-tauri/Cargo.toml` (`rust-version`) |
| Tauri 2 OS deps | Current | See [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) (Xcode CLT, MSVC Build Tools, or Linux WebKitGTK packages) |

## Installation

### Prebuilt Installers

Download the package matching your OS and architecture from [GitHub Releases](https://github.com/AllenDEricDAlexander/LocalSkillHub/releases) and verify it against the release `SHA256SUMS` file:

| Platform | Artifact | Install Steps |
| --- | --- | --- |
| macOS (Apple Silicon) | `LocalSkillHub_vX.Y.Z_aarch64.dmg` | Open the DMG, drag `LocalSkillHub.app` to `Applications` (choose **Replace** if upgrading), eject the disk image, and launch. |
| macOS (Intel) | `LocalSkillHub_vX.Y.Z_x86_64.dmg` | Same steps as Apple Silicon. |
| Windows (x64) | `LocalSkillHub_vX.Y.Z_windows_x64-setup.exe` | Run the installer for the current user and launch from the Start Menu. |
| Linux (Debian/Ubuntu) | `LocalSkillHub_vX.Y.Z_linux_amd64.deb` | Install with `sudo apt install ./LocalSkillHub_vX.Y.Z_linux_amd64.deb`. |
| Linux (Fedora/RHEL) | `LocalSkillHub_vX.Y.Z_linux_x86_64.rpm` | Install with `sudo dnf install ./LocalSkillHub_vX.Y.Z_linux_x86_64.rpm`. |

### From Source

```sh
git clone https://github.com/AllenDEricDAlexander/LocalSkillHub.git
cd LocalSkillHub
npm ci
npm run tauri dev                  # Start development window
npm run tauri build                # Build native bundle for the current platform
./scripts/build-install-macos.sh   # macOS: build and atomically install to /Applications
```

## Configuration

### Resource Repository Resolution Order

When invoking the CLI, LocalSkillHub resolves the workspace root in the following order:

1. Explicit `--root /path/to/MyHub` flag (does not overwrite the desktop app's remembered workspace);
2. `LOCALSKILLHUB_ROOT` environment variable;
3. Desktop preference `workspace.json` (`app.localskillhub.desktop/workspace.json`), when invoked via the installed desktop binary's `cli` subcommand;
4. Source repository root, when invoked via `./localskillhub` without `--root` or `LOCALSKILLHUB_ROOT`.

### Environment Variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `LOCALSKILLHUB_ROOT` | No | Active desktop workspace / source repo | Override the resource repository root for CLI invocations |
| `LOCALSKILLHUB_INSTALL_DIR` | No | `/Applications` | Target directory for `./scripts/build-install-macos.sh` |
| Tool-specific path overrides | No | Tool defaults | Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GEMINI_CLI_HOME`, `GROK_HOME`, `XDG_CONFIG_HOME`, `OPENCLAW_STATE_DIR`, `HERMES_HOME`, `PI_CODING_AGENT_DIR`, `MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR`, `MINIMAX_PROFILE`, `DSH_HOME`, `PI_CONFIG_DIR`, `OMP_PROFILE` / `PI_PROFILE`, and `COPILOT_HOME`. See [docs/tool-paths.md](docs/tool-paths.md). |

### Workspace Directory Layout

A resource repository only needs a `library/` directory to open (created automatically by `localskillhub init` or the desktop workspace initializer). `targets/` is created on demand when you save assignments, ordering, projects, or device bindings. Local-only state under `.local/` is Git-ignored.

```text
MyHub/
├── library/                    # Tracked Skills, Subagents (.md/.toml), MCP (mcp/), Plugins (plugin/), Prompts (prompts/), tags.toml
├── targets/                    # Created on demand: global.toml, devices.toml, order.toml, mcp.toml, plugins.toml, projects/*.toml
└── .local/                     # Git-ignored: workspace.lock, state.sqlite, usage.sqlite, mcp-secrets.toml (0600), rendered-agents/, backups/
```

## Usage

### First-Time Desktop Workflow

1. **Settings (`本机设置`)**: Confirm active tools (reorder via drag-and-drop or hide unused tools via `targets/order.toml`), check global config roots and project directories, and review shared-directory hints.
2. **Library (`资源库`)**: Create a Skill or Subagent from a template (`.md` Markdown + YAML frontmatter or Codex `.toml` with live 7-dialect preview), or scan a folder containing a `SKILL.md` directory, a Subagent `.md` / `.agent.md` / `.toml`, or a parent folder for batch import. Original files stay untouched.
   - Shortcuts: `⌘F` / `Ctrl+F` to search; `⌘R` / `Ctrl+R` to refresh the workspace.
3. **Ecosystem Workbenches (`MCP` / `Plugin` / `默认提示词`)**:
   - **MCP**: Scan existing tool configs, isolate secrets into `.local/mcp-secrets.toml` (`0600`), and non-destructively sync assigned servers across 5 config schemas.
   - **Plugin**: Create from 9 templates or open the multi-tool discovery modal (`plugin_scan`) with per-tool filter pills, then symlink-sync assigned plugins.
   - **Default Prompts**: Edit or import per-tool global and project instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `GROK.md`, `copilot-instructions.md`) with secret-leak blocking.
4. **Assignments (`全局分配` / `项目管理`)**: Choose a tool and toggle groups (with optional auto-inclusion for future group members) or individual items. Create and bind project roots first for project-scoped assignments.
5. **Preview and sync links**: Inspect target path, source path, and operation type (`create`, `relink`, `remove`, `adopt`, `conflict`) before confirming.
6. **Hooks, Usage, Sync & History (`#/hooks` / `统计分析` / `数据同步与迁移` / `操作记录`)**: Bind opt-in 15-tool usage Hooks, inspect analytics (auto-refreshed on startup and window focus with offline backfill), sync via Git or export/merge redacted `.zip` bundles, and roll back link operations from `.local/backups/`.

> [!NOTE]
> When adopting existing installations, LocalSkillHub moves the original directory into `.local/backups/` before creating the symlink. Cross-volume moves, content or permission mismatches, and unexpected extra files are left untouched and reported as conflicts.

### Organizing and Tracking Upstreams

- Filter resources by **全部来源** (All), **本地维护** (Local), or **跟踪上游** (Upstream-tracked).
- Import public GitHub repositories (supporting both SHA-1 40-char and SHA-256 64-char Git object formats) and [SkillHub](https://skillhub.cn/install/skillhub.md) packages (`slug` or `@namespace/slug`).
- Update checks compare actual file-content digests and back up previous files and metadata under `.local/upstream-backups/`.
- Switch upstream-tracked resources in place to local maintenance or a personal GitHub fork without changing active symlink paths.

### Headless CLI and AI Integration

The installed desktop binary includes the headless CLI directly (`cli` subcommand), and the source repo provides `./localskillhub`. All commands (except `--help`) print a single UTF-8 JSON value to `stdout` and errors (`{"error": "..."}`) to `stderr`.

```sh
# Installed desktop app (macOS example; reads the active desktop workspace such as MyHub)
LSH="/Applications/LocalSkillHub.app/Contents/MacOS/localskillhub"
"$LSH" cli groups
"$LSH" cli list --local --ids-only

# Source repo launcher (defaults to the repo's sample library unless --root is passed)
./localskillhub groups
./localskillhub create skill release-notes --group "研发" --category "研发工具" --file ./SKILL.md
./localskillhub create agent reviewer --group "研发" --file ./reviewer.md
./localskillhub assign --group "研发" --tool claude --dry-run
./localskillhub plan --pretty
./localskillhub apply --revision "<revision>" --key "<key>"

# No-Git workspace init, redacted .zip bundle migration, workbenches, hooks & ordering
./localskillhub init ~/MyHub
./localskillhub export ./backup.zip
./localskillhub mcp status --target global
./localskillhub plugin scan --target global
./localskillhub prompt status --target global
./localskillhub hook status
./localskillhub order status

# Inspect and invoke any of the 65 typed desktop operations (16 read-only)
./localskillhub schema
./localskillhub call git_status
```

Exit codes: `0` completed (still inspect `issues` / `skipped` / `errors`), `1` partial failure (`stdout` retains completed results), `2` argument or validation error. See [docs/cli.md](docs/cli.md) and the official AI Skill at [`skills/localskillhub/SKILL.md`](skills/localskillhub/SKILL.md) for complete examples and payloads.

## Supported Tools

LocalSkillHub manages Skills, Subagents (projected across **7 native dialects**), MCP servers, Plugins, Default Prompts, and usage Hooks for **15 AI coding tools**:

Codex, Claude Code, Gemini CLI, Grok, OpenCode, OpenClaw, Hermes, Pi, MiniMax Code, Kimi Code, DeepSeek Harness, agy (Antigravity), omp (oh-my-pi), Copilot CLI, and WorkBuddy.

Default global paths, project directories, environment overrides, and client-specific symlink trust notes are documented in [docs/tool-paths.md](docs/tool-paths.md).

## Project Structure

```text
.
├── src/                  # React + TypeScript UI organized by domain
│   ├── app/              # Root shell, hash router, startup auto-sync & theme
│   ├── assignments/      # Global & project assignment matrix and link plan preview
│   ├── components/       # Shared modals, ordering dialogs, and accessible primitives
│   ├── ecosystem/        # MCP, Plugin, and Default Prompts workbenches
│   ├── hooks/            # 15-tool Hook usage monitoring workbench (#/hooks)
│   ├── i18n/             # 6-locale dictionaries (zh, en, fr, ru, es, ar) & RTL switcher
│   ├── library/          # Skill & dual-format Subagent catalog + 7-dialect preview
│   ├── management/       # Git sync, .zip migration bundles, history, and settings
│   ├── platform/         # Tauri IPC typed client and domain types
│   ├── sources/          # GitHub & SkillHub upstream import/update flows
│   └── usage/            # Hook + session-log usage analytics dashboard
├── src-tauri/src/        # Native Rust Tauri host, headless CLI, and core workspace engine
│   ├── bundle/           # No-Git local workspace init and .zip export/preview/merge
│   ├── catalog/          # Asset inventory, validation, tags, and 7-dialect agent_formats
│   ├── cli/              # Headless clap CLI (JSON stdout/stderr)
│   ├── config/           # Tool profiles, MAC device bindings, and global order.toml
│   ├── distribution/     # Two-step symlink planner, safe adoption, and rollback
│   ├── mcp/              # MCP workbench, 0600 secret store, and 5-schema config merge
│   ├── ops/              # 65 typed operations (16 read-only) + WorkspaceLock
│   ├── plugins/          # 9-format Plugin workbench, multi-tool scan, and symlink sync
│   ├── prompts/          # Per-tool Default Prompts workbench with secret-leak blocking
│   ├── sync/             # Scoped library/ + targets/ Git publish and --ff-only pull
│   ├── upstream/         # SHA-1/SHA-256 GitHub & SkillHub fetch, diff, and backups
│   └── usage/            # 15-tool Hook adapters (hooks.rs) and session-log backfill
├── skills/localskillhub/ # Official AI CLI Skill for upstream tracking from personal hubs
├── docs/                 # Architecture, CLI reference, tool discovery paths, and batch-create example
├── library/              # Sample obra/superpowers payload (vendored; preserved via .gitattributes)
├── scripts/              # Local macOS build and atomic /Applications install helper
└── tests/                # Frontend domain and SSR smoke tests (node --test)
```

## Architecture

```mermaid
flowchart TB
    subgraph repo["Local or Git Resource Repo (e.g. MyHub or .zip Bundle)"]
        main["main: library/ (skill, subagent, mcp, plugin, prompts) and targets/"] -->|Actions| snapshot["catalog branch: catalog.sqlite"]
    end
    subgraph device["Local Machine (Single Native Tauri 2 Binary)"]
        ui["React UI (src/, 6 languages + RTL)"] -->|Tauri IPC| rust["Rust Engine (src-tauri/src/, 65 ops)"]
        cli["Headless CLI (localskillhub cli)"] --> rust
        rust --> local[".local/ (lock, state.sqlite, usage.sqlite, mcp-secrets.toml, rendered-agents, backups)"]
        rust -->|HTTPS allowlist| upstream["Public GitHub (SHA-1/SHA-256) / SkillHub"]
        rust <-->|scoped Git sync or .zip bundle| main
        rust -->|confirmed symlinks & non-destructive merge| links["15-Tool Symlinks, 7-Dialect Subagents, MCP, Plugins, Prompts & Hooks"]
    end
```

See [docs/architecture.md](docs/architecture.md) for full package responsibilities, concurrency locking (`WorkspaceLock`), and data layouts.

## Testing and Verification

Run the same checks executed by CI across `ubuntu-latest`, `macos-latest`, and `windows-latest`:

```sh
npm run check                                                                              # TypeScript type-check
npm test                                                                                   # Frontend & SSR tests
npm run build                                                                              # Type-check + Vite production build
cargo test --manifest-path src-tauri/Cargo.toml --release --locked --features tauri/custom-protocol
./localskillhub list --ids-only                                                            # Headless CLI smoke check
```

## Build and Release

Native installers are written under `src-tauri/target/release/bundle/` (`dmg/`, `nsis/`, `deb/`, `rpm/`).

Automated releases are triggered by pushing a SemVer tag matching `vMAJOR.MINOR.PATCH` (see [`.github/workflows/release.yml`](.github/workflows/release.yml)):

- Tag version must match `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json`.
- Builds and verifies 5 release artifacts (`aarch64.dmg`, `x86_64.dmg`, `windows_x64-setup.exe`, `linux_amd64.deb`, `linux_x86_64.rpm`) plus a consolidated `SHA256SUMS` digest file.

## Compatibility

| Area | Supported Range | Notes |
| --- | --- | --- |
| App Version | `0.2.x` (`v0.2.2`) | Active Beta release line |
| UI Languages | `zh`, `en`, `fr`, `ru`, `es`, `ar` | Live switching across 6 languages with full RTL layout for Arabic |
| macOS | 12.0+ (`arm64`, `x86_64`) | Ad-hoc signed (`signingIdentity: "-"`) |
| Windows | Windows 10/11 (`x64`) | WebView2 + Developer Mode or symlink privilege |
| Linux | `x86_64` (`.deb`, `.rpm`) | WebKitGTK 4.1 runtime required |
| Git Upstream Formats | SHA-1 (40-char) & SHA-256 (64-char) | Public GitHub repositories and SkillHub packages |
| Subagent Target Tools | All 15 tools (`7` dialects) | Dual `.md` / `.agent.md` & `.toml` authoring, read-only sandbox mapping, live UI preview |
| Ecosystem Workbenches | MCP (`5` schemas), Plugins (`9` formats), Prompts | `.local/mcp-secrets.toml` (`0600`) isolation, `plugin_scan` discovery, inline secret blocking |
| Usage Analytics & Hooks | All 15 tools | Opt-in Hook Usage Monitoring (`#/hooks`) + offline session-log backfill + startup/focus auto-refresh |
| Headless Operations | `65` typed operations (`16` read-only) | Shared Rust engine and `.local/workspace.lock` across GUI and CLI |

## Security

Do **not** disclose security vulnerabilities in public issues. Please follow [SECURITY.md](SECURITY.md) to submit a private report via GitHub Security Advisories.

Key safety guarantees include explicit confirmation before symlink writes, no silent fallback to file copying, strict `library/` + `targets/` Git publish boundaries with secret/private-key blocking, HTTPS-only allowlisted upstream fetches, and a restrictive WebView CSP.

## Troubleshooting

### `./localskillhub` shows only `obra/superpowers` instead of my personal hub

When invoked without `--root` or `LOCALSKILLHUB_ROOT`, the source repo launcher `./localskillhub` defaults to the `LocalSkillHub` source repository itself. Pass `--root /path/to/MyHub`, or invoke the installed desktop binary (`.../localskillhub cli ...`), which reads the active workspace selected in the desktop app.

### macOS says the app cannot be opened or is from an unidentified developer

Prebuilt `v0.2.x` (including `v0.2.2`) macOS installers are ad-hoc signed (`-`) rather than Apple-notarized. Verify the DMG checksum against `SHA256SUMS` from the release page, then allow it via **System Settings → Privacy & Security** or run `xattr -dr com.apple.quarantine /Applications/LocalSkillHub.app` if you trust the downloaded binary.

### Windows fails to create symbolic links

Enable **Developer Mode** in Windows Settings (or run under an account with symlink creation permission) and ensure the target filesystem supports symbolic links. LocalSkillHub reports the error and restores the prior state rather than silently copying files.

### OpenClaw or Hermes does not load symlinked project Skills

- **OpenClaw**: Add your trusted resource repository's `library/` path to `skills.load.allowSymlinkTargets` and reopen the session.
- **Hermes**: Run `hermes skills trust` inside the trusted project workspace and restart the session.

See [docs/tool-paths.md](docs/tool-paths.md) for full client-specific discovery conditions.

## Contributing

Contributions are welcome! Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a Pull Request, and please:

1. Follow Conventional Commits;
2. Run type-check, frontend tests, Rust tests, and CLI checks;
3. Keep `README.md` and `README.zh-CN.md` synchronized for user-facing changes;
4. Avoid modifying vendored files under `library/` unless intentionally updating upstream samples.

## Maintainers

- [@AllenDEricDAlexander](https://github.com/AllenDEricDAlexander) — Project maintenance and architecture

## License

Licensed under the [MIT License](LICENSE).
