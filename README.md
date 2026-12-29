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

Native Rust + Tauri 2 desktop app and CLI for managing AI Skills and Codex Subagents in a Git repo via explicit symlinks.

LocalSkillHub stores your Skills (`SKILL.md` directories) and Codex Subagents (`*.toml` definitions) inside a dedicated Git-backed resource repository (such as a personal `MyHub` repo), binds project roots via native folder pickers, and distributes resources to **15 AI coding tools** strictly through preview-confirmed symbolic links. No background daemon, browser, Python runtime, or local HTTP server is required.

This application source repository ships with a sample `obra/superpowers` collection (15 Skills) under `library/` for out-of-the-box exploration, plus the official [`skills/localskillhub/`](skills/localskillhub/SKILL.md) CLI Skill so your personal hub can track and update it from upstream. Note that the desktop UI is currently in Simplified Chinese, and built-in usage analytics currently parse local Codex and Claude Code session logs only.

## Features

- **Single-repo resource ownership**: Keep Skills and Codex Subagents in one Git repository (`library/` + on-demand `targets/`), separate from the application binary.
- **Explicit two-step symlink distribution**: Assign resources globally or per project (including dynamic whole-group subscriptions), preview the link plan with `create` / `relink` / `remove` / `adopt` / `conflict` states, and apply only confirmed keys.
- **Safe adoption and rollback**: Existing matching installs are backed up to `.local/backups/` before creating symlinks. Failures restore prior state rather than silently copying files, and rollbackable actions are tracked in `.local/state.sqlite`.
- **15-tool support with shared directory deduplication**: Manage tool global roots and project Skill directories per device; tools sharing `.agents/skills` point to a single physical symlink.
- **Upstream tracking and local authoring**: Create local resources or batch-create mixed Skill + Subagent groups, and track public GitHub repos (both SHA-1 40-char and SHA-256 64-char object formats) and [SkillHub](https://skillhub.cn/install/skillhub.md) packages with content-digest comparison and `.local/upstream-backups/`.
- **Built-in headless CLI**: Run the exact same Rust engine and `.local/workspace.lock` without opening a GUI window; emit UTF-8 JSON for AI agents and scripts across all 35 desktop operations.
- **Scoped Git sync and multi-device paths**: Publish only `library/` and `targets/` (with secret scanning and private-key blocking), pull fast-forward-only (`--ff-only`), and remember per-device project roots in `targets/devices.toml` by hardware MAC address.

## Project Status

> [!IMPORTANT]
> LocalSkillHub is currently at `v0.1.0` (early Beta). Core workflows are tested across macOS, Windows, and Linux in CI, while CLI schemas and on-disk formats may continue evolving before `v1.0.0`. All symlink changes remain strictly preview-confirmed.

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

- Git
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

### 3. Open your resource hub in the desktop app

1. Launch **LocalSkillHub**.
2. Select a local Git repository root containing a `library/` directory (for example, your personal `MyHub` repo, or this repository to explore the sample data). The app remembers this path for future launches.
3. Review tool paths under **本机设置** (Settings), then proceed to [Usage](#usage).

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

A resource repository only needs a `library/` directory to open. `targets/` is created on demand when you first save an assignment, project, or device binding. Local-only state under `.local/` is Git-ignored.

```text
MyHub/
├── library/                    # Tracked Skills, Subagents, metadata, and optional tags.toml
├── targets/                    # Created on demand: global.toml, devices.toml, projects/*.toml
└── .local/                     # Git-ignored: workspace.lock, state.sqlite, usage.sqlite, backups/
```

## Usage

### First-Time Desktop Workflow

1. **Settings (`本机设置`)**: Confirm which tools you use, check global config roots and project Skill directories, and review shared-directory hints.
2. **Library (`资源库`)**: Create a resource from a template, or scan a local folder containing a `SKILL.md` directory, a single Subagent `.toml`, or a parent folder for batch import. Original files stay untouched.
   - Shortcuts: `⌘F` / `Ctrl+F` to search; `⌘R` / `Ctrl+R` to refresh the workspace.
3. **Assignments (`全局分配` / `项目管理`)**: Choose a tool and toggle groups (with optional auto-inclusion for future group members) or individual items. Create and bind project roots first for project-scoped assignments.
4. **Preview and sync links**: Inspect target path, source path, and operation type (`create`, `relink`, `remove`, `adopt`, `conflict`) before confirming.
5. **History (`操作记录`)**: Inspect results and roll back eligible link operations or restore adopted originals from `.local/backups/`.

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
./localskillhub create agent reviewer --group "研发" --file ./reviewer.toml
./localskillhub assign --group "研发" --tool codex --dry-run
./localskillhub plan --pretty
./localskillhub apply --revision "<revision>" --key "<key>"

# Inspect and invoke any of the 35 typed desktop operations (8 read-only)
./localskillhub schema
./localskillhub call git_status
```

Exit codes: `0` completed (still inspect `issues` / `skipped` / `errors`), `1` partial failure (`stdout` retains completed results), `2` argument or validation error. See [docs/cli.md](docs/cli.md) and the official AI Skill at [`skills/localskillhub/SKILL.md`](skills/localskillhub/SKILL.md) for complete examples and payloads.

## Supported Tools

LocalSkillHub manages assignments for **15 AI coding tools**:

Codex (Skills + TOML Subagents), Claude Code, Gemini CLI, Grok, OpenCode, OpenClaw, Hermes, Pi, MiniMax Code, Kimi Code, DeepSeek Harness, agy (Antigravity), omp (oh-my-pi), Copilot CLI, and WorkBuddy.

Default global paths, project directories, environment overrides, and client-specific symlink trust notes are documented in [docs/tool-paths.md](docs/tool-paths.md).

## Project Structure

```text
.
├── src/                  # React + TypeScript UI organized by domain (app, platform, library, sources, assignments, management, usage)
├── src-tauri/src/        # Native Rust Tauri host, headless CLI, and core workspace engine
├── skills/localskillhub/ # Official AI CLI Skill for upstream tracking from personal hubs
├── docs/                 # Architecture, CLI reference, tool discovery paths, and batch-create example
├── library/              # Sample obra/superpowers payload (vendored; preserved via .gitattributes)
├── scripts/              # Local macOS build and atomic /Applications install helper
└── tests/                # Frontend domain and SSR smoke tests (node --test)
```

## Architecture

```mermaid
flowchart TB
    subgraph repo["Git Resource Repo (e.g. MyHub)"]
        main["main: library/ and on-demand targets/"] -->|Actions| snapshot["catalog branch: catalog.sqlite"]
    end
    subgraph device["Local Machine (Single Native Tauri 2 Binary)"]
        ui["React UI (src/)"] -->|Tauri IPC| rust["Rust Engine (src-tauri/src/)"]
        cli["Headless CLI (localskillhub cli)"] --> rust
        rust --> local[".local/ (lock, state.sqlite, usage.sqlite, backups)"]
        rust -->|HTTPS allowlist| upstream["Public GitHub (SHA-1/SHA-256) / SkillHub"]
        rust <-->|scoped publish / ff-only pull| main
        rust -->|confirmed symlink plan| links["Global and Project Tool Symlinks"]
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
| App Version | `0.1.x` | Active Beta release line |
| macOS | 12.0+ (`arm64`, `x86_64`) | Ad-hoc signed (`signingIdentity: "-"`) |
| Windows | Windows 10/11 (`x64`) | WebView2 + Developer Mode or symlink privilege |
| Linux | `x86_64` (`.deb`, `.rpm`) | WebKitGTK 4.1 runtime required |
| Git Upstream Formats | SHA-1 (40-char) & SHA-256 (64-char) | Public GitHub repositories and SkillHub packages |
| Subagent Target Tools | Codex only | `subagent/<slug>` (`*.toml`) definitions |
| Usage Analytics | Codex & Claude Code | Incremental local JSONL session-log scan |

## Security

Do **not** disclose security vulnerabilities in public issues. Please follow [SECURITY.md](SECURITY.md) to submit a private report via GitHub Security Advisories.

Key safety guarantees include explicit confirmation before symlink writes, no silent fallback to file copying, strict `library/` + `targets/` Git publish boundaries with secret/private-key blocking, HTTPS-only allowlisted upstream fetches, and a restrictive WebView CSP.

## Troubleshooting

### `./localskillhub` shows only `obra/superpowers` instead of my personal hub

When invoked without `--root` or `LOCALSKILLHUB_ROOT`, the source repo launcher `./localskillhub` defaults to the `LocalSkillHub` source repository itself. Pass `--root /path/to/MyHub`, or invoke the installed desktop binary (`.../localskillhub cli ...`), which reads the active workspace selected in the desktop app.

### macOS says the app cannot be opened or is from an unidentified developer

Prebuilt `v0.1.0` macOS installers are ad-hoc signed (`-`) rather than Apple-notarized. Verify the DMG checksum against `SHA256SUMS` from the release page, then allow it via **System Settings → Privacy & Security** or run `xattr -dr com.apple.quarantine /Applications/LocalSkillHub.app` if you trust the downloaded binary.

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
