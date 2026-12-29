# LocalSkillHub Operations & Path Reference

Use `lsh schema <operation>` at any time to inspect the live Pydantic JSON Schema. Pass JSON payloads via `--file -` on `stdin`, and pass `--yes` for every non-read-only operation.

Read-only operations (`--yes` not needed): `workspace`, `asset_detail`, `scan`, `history`, `git_status`, `usage`, `upstream_check`, `upstream_preview`.

---

## 1. Upstream Discovery, Import, Bind & Fork

### Import from a New Public GitHub Repo or SkillHub Package
1. **Preview** (`provider`: `"github"` with `"owner/repo"`, or `"skillhub"` with `"slug"` / `"@namespace/slug"`):
   ```sh
   printf '{"provider":"github","repo":"owner/repo","kind":"skill","ref":"","channel":"default"}\n' \
     | lsh call upstream_preview --file -
   ```
   Returns `token` (valid for 1 hour) and `items` (`key`, `name`, `path`, `asset_id`, `status`, `reason`). Select items where `status` is `"new"` or `"update"` (or `sync_metadata` is `true`).
2. **Apply selected keys**:
   ```sh
   printf '{"token":"<32-hex-token>","keys":["<item-key-1>"]}\n' \
     | lsh call upstream_apply --yes --file -
   ```
3. **Discard unused preview cache** (if not applying):
   ```sh
   printf '{"token":"<32-hex-token>"}\n' | lsh call upstream_discard --yes --file -
   ```

### Bind an Existing Unlinked Local Resource to Upstream
Requires removing active managed symlinks for that asset first if its payload hasn't been moved to an upstream path yet:
```sh
printf '{"asset_id":"skill/my-skill","provider":"github","kind":"skill","repo":"owner/repo","path":"skills/my-skill","ref":"","channel":"default","updated_at":"<updated_at>"}\n' \
  | lsh call upstream_bind --yes --file -
```

### Switch Upstream Resources to a GitHub Fork (Preserves Installed Symlinks)
```sh
printf '{"action":"fork","group":"default","repo":"my-user/forked-repo","ref":"main","assets":[{"id":"skill/foo","updated_at":"<updated_at>"}]}\n' \
  | lsh call resource_group --yes --file -
```

---

## 2. Projects & Multi-Device Binding

`project_create`, `project_edit`, `device_save`, `device_scan_projects`, and `git_pull` automatically apply safe symlink changes (`create`, `relink`, `remove`) on the current machine.

```sh
# Create a project and bind its local directory (path must be a real directory, not a symlink)
printf '{"id":"my-app","name":"My App","path":"/abs/path/to/my-app"}\n' \
  | lsh call project_create --yes --file -

# Update project name or rebind local path (pass null to unbind on this machine)
printf '{"id":"my-app","name":"My App","path":"/new/abs/path"}\n' \
  | lsh call project_edit --yes --file -

# Auto-match unbound projects under a parent workspace folder on a new device
printf '{"parent_dir":"/Users/me/Projects"}\n' \
  | lsh call device_scan_projects --yes --file -

# Remove a project (must unassign all resources and remove project symlinks first)
printf '{"key":"my-app"}\n' | lsh call project_remove --yes --file -
```

---

## 3. Metadata, Tags & Safe Asset Removal

```sh
# Edit category, tags, and summary without touching content (works on upstream-tracked assets too)
printf '{"asset_id":"skill/my-skill","category":"前端","tags":["React","UI"],"summary":"组件审查","updated_at":"<updated_at>"}\n' \
  | lsh call asset_labels --yes --file -

# Tag CRUD across assets
printf '{"name":"高频","asset_ids":["skill/a","skill/b"]}\n' | lsh call tag_create --yes --file -
printf '{"old_name":"高频","new_name":"核心"}\n'            | lsh call tag_rename --yes --file -
printf '{"name":"核心","asset_ids":["skill/a"]}\n'          | lsh call tag_set_assets --yes --file -
printf '{"name":"核心"}\n'                                  | lsh call tag_delete --yes --file -

# Remove a resource (moves files to .local/trash/; MUST unassign and apply symlink removal first!)
printf '{"asset_id":"skill/obsolete"}\n' | lsh call asset_remove --yes --file -
```

---

## 4. Operation History & Rollback

```sh
# Query paginated link history (status: "" | "success" | "error" | "rollbackable")
printf '{"page":1,"page_size":20,"status":"rollbackable"}\n' | lsh call history --file -

# Roll back a specific event (restores previous symlink or backed-up adopted files; keeps manifest unchanged)
printf '{"event_id":42}\n' | lsh call rollback --yes --file -
```

---

## 5. Git Sync (`library/` & `targets/` Only)

LocalSkillHub's built-in Git sync strictly publishes `library/` and `targets/` (blocking secrets, private keys, `.env.*`, caches, symlinks, and any commits touching code outside `library/` or `targets/`). Pulls are fast-forward only (`--ff-only`) with automatic merge of `targets/devices.toml`.

```sh
lsh call git_status
lsh call git_fetch --yes
lsh call git_pull --yes
printf '{"message":"chore(library): add release-notes skill"}\n' | lsh call git_publish --yes --file -
```

---

## 6. Supported 15 Tools & Default Paths

| Tool ID | Name | Global Root (appends `skills/<name>`) | Default Project Skill Dir |
|---|---|---|---|
| `codex` | Codex | `~/.codex` (`agents/<name>.toml` for subagents) | `.agents/skills` (`.codex/agents` for subagents) |
| `claude` | Claude Code | `~/.claude` | `.claude/skills` |
| `gemini` | Gemini CLI | `~/.gemini` | `.agents/skills` |
| `grok` | Grok | `~/.grok` | `.grok/skills` |
| `opencode` | OpenCode | `~/.config/opencode` | `.agents/skills` |
| `openclaw` | OpenClaw | `~/.openclaw` | `.agents/skills` |
| `hermes` | Hermes | `~/.hermes` | `.agents/skills` |
| `pi` | Pi | `~/.pi/agent` | `.agents/skills` |
| `minimax` | MiniMax Code | `~/.minimax` | `.agents/skills` |
| `kimi` | Kimi Code | `~/.kimi` | `.agents/skills` |
| `deepseek` | DeepSeek Harness | `~/.dsh` | `.agents/skills` |
| `agy` | agy (Antigravity) | `~/.gemini/config` | `.agents/skills` |
| `omp` | omp | `~/.omp/agent` | `.omp/skills` |
| `copilot` | Copilot CLI | `~/.copilot` | `.agents/skills` |
| `workbuddy` | WorkBuddy | `~/.workbuddy` | `.codebuddy/skills` |

*Shared directory deduplication*: Multiple tools sharing `.agents/skills` produce a **single physical symlink** in `plan` (`tools` lists all sharing tools), and the symlink is removed only when the last tool sharing that destination is unassigned.
