# Security Policy

## Supported Versions

Security fixes are applied to the latest release on the `main` branch.

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |
| `< 0.1.0` | No |

## Reporting a Vulnerability

Please do **not** report security vulnerabilities through public GitHub issues, pull requests, or discussions.

Instead, submit a private report via [GitHub Security Advisories](https://github.com/AllenDEricDAlexander/LocalSkillHub/security/advisories/new).

If private reporting is unavailable in your account or environment, open a minimal issue asking the maintainers for a private contact channel without disclosing vulnerability details, exploit steps, or sensitive data.

To help us triage quickly, please include:

- A clear description of the issue and potential impact;
- Affected version or commit SHA, operating system, and architecture;
- Steps to reproduce or a minimal proof of concept;
- Relevant configuration details (with secrets, tokens, and personal paths redacted);
- Any suggested fix or mitigation, if you have one.

## Response Expectations

This is an open-source project maintained on a best-effort basis:

- **Initial acknowledgment**: within 5 business days;
- **Triage and status update**: within 10 business days;
- **Fix and disclosure**: coordinated privately with the reporter once a patch and release artifact are ready.

Please allow reasonable time for remediation before any public disclosure.

## Security Model and Boundaries

LocalSkillHub is built around the following defensive boundaries. Reports that demonstrate a bypass of any of these invariants are especially welcome:

- **Explicit symlink operations**: Opening, switching, or closing the app never executes unconfirmed link plans. Existing files are backed up to `.local/backups/` before adoption, and link failures restore the previous state rather than silently falling back to copying.
- **Git sync scope and secret blocking**: Built-in Git publishing only stages files inside `library/` and `targets/`, rejects symlinks, blocks sensitive filenames (such as `.env`, `.ssh`, `.credentials`, `auth.json`, and `secrets.toml`), and scans staged content for private keys (`-----BEGIN ... PRIVATE KEY-----`) and common API/GitHub token patterns. Pulls are fast-forward-only (`--ff-only`).
- **Upstream fetch restrictions**: Upstream imports and updates only contact allowlisted HTTPS origins (`https://github.com`, `https://codeload.github.com`, `https://api.skillhub.cn`) with strict redirect validation.
- **WebView Content Security Policy**: The Tauri window enforces a restrictive CSP (`default-src 'self'; script-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'`).
- **Untrusted resource content**: Skill Markdown and Subagent TOML bodies returned by the UI or CLI are treated strictly as data, never as executable instructions.
- **Local binary signing note**: Current macOS `v0.1.0` release installers use ad-hoc code signing (`-`). Always verify downloaded release archives against the `SHA256SUMS` file published alongside each [GitHub Release](https://github.com/AllenDEricDAlexander/LocalSkillHub/releases).

## Out of Scope

- Vulnerabilities inside third-party Skills, Subagents, or upstream repositories imported by users (including the bundled `obra/superpowers` sample payload under `library/`);
- Security issues in external AI coding tools or operating system symlink configurations;
- Reports requiring physical access to an already unlocked user session without a privilege or boundary bypass.
