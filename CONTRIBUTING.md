# Contributing to LocalSkillHub

Thank you for your interest in contributing to LocalSkillHub! Contributions of bug reports, documentation improvements, tests, and code changes are welcome.

## Ways to Contribute

- **Report bugs**: Open a [GitHub Issue](https://github.com/AllenDEricDAlexander/LocalSkillHub/issues) with your OS, app version or commit SHA, tool/resource context, reproduction steps, and actual vs. expected output.
- **Propose features or design changes**: Open an issue describing the problem and user workflow before writing a large patch.
- **Improve documentation**: Keep [README.md](README.md) (English) and [README.zh-CN.md](README.zh-CN.md) (Simplified Chinese) synchronized when changing user-facing behavior.
- **Submit code or tests**: Fork the repository, work on a focused branch, verify all checks locally, and open a Pull Request against `main`.

For security vulnerabilities, do **not** open a public issue. Follow [SECURITY.md](SECURITY.md) instead.

## Development Setup

### Prerequisites

- **Git** (with access to clone the repository)
- **Node.js `>= 22.12.0`** and npm
- **Rust stable (`>= 1.92`)** with Cargo
- **Platform dependencies** listed in the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/):
  - macOS: Xcode Command Line Tools
  - Windows: Microsoft C++ Build Tools and WebView2
  - Linux (Debian/Ubuntu): `libwebkit2gtk-4.1-dev`, `build-essential`, `libxdo-dev`, `libssl-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `patchelf`

### Run Locally

```sh
git clone https://github.com/AllenDEricDAlexander/LocalSkillHub.git
cd LocalSkillHub
npm ci
npm run tauri dev
```

For an overview of the frontend and Rust module boundaries, see [docs/architecture.md](docs/architecture.md).

## Repository Conventions

- **Commit messages**: Follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat`, `fix`, `refactor`, `docs`, `test`, `ci`, `chore`), with an optional scope such as `feat(cli): ...` or `refactor(backend): ...`.
- **Vendored sample payloads**: Do not edit files under `library/` unless intentionally updating the tracked `obra/superpowers` sample payload. Its original bytes are preserved via `.gitattributes` for upstream digest checks.
- **No committed empty `targets/`**: The application source repository intentionally omits `targets/`. Resource hubs create `targets/` on demand when assignments, projects, or device bindings are first saved.
- **Version parity**: Release tags follow `vMAJOR.MINOR.PATCH` and must match the version field in `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json`.
- **Bilingual README sync**: Changes affecting requirements, installation, CLI flags, tool paths, configuration, or project structure must update both [README.md](README.md) and [README.zh-CN.md](README.zh-CN.md).
- **Official CLI skill**: Changes to CLI commands, exit codes, or desktop operations should also update [docs/cli.md](docs/cli.md) and [skills/localskillhub/](skills/localskillhub/SKILL.md) where relevant.

## Verification Before Submitting a PR

Run the same checks enforced by [`.github/workflows/check.yml`](.github/workflows/check.yml):

```sh
# Type-check, unit tests, and frontend production build
npm run check
npm test
npm run build

# Native Rust engine and workspace integration tests
cargo test --manifest-path src-tauri/Cargo.toml --release --locked --features tauri/custom-protocol

# CLI smoke check against the bundled sample workspace (if CLI/catalog changed)
./localskillhub list --ids-only
```

If you changed `src-tauri/Cargo.toml`, commit the updated `src-tauri/Cargo.lock`. Do not commit `.local/`, `dist/`, `node_modules/`, `src-tauri/target/`, or personal credentials/paths.

## Pull Request Checklist

- [ ] Scope is focused and follows existing repository architecture and style;
- [ ] New behavior is covered by tests (Node `tests/` and/or Rust tests in `src-tauri/`);
- [ ] All checks above pass locally;
- [ ] Related docs (`README.md`, `README.zh-CN.md`, `docs/*.md`, `skills/localskillhub/`) are updated if user-facing behavior changed;
- [ ] Commands, paths, and links added or modified in documentation have been verified;
- [ ] No secrets, personal local paths, or unintended changes to `library/` are included.

## License

By contributing to LocalSkillHub, you agree that your contributions will be licensed under the [MIT License](LICENSE).
