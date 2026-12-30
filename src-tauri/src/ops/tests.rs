use super::*;
use serde_json::json;
use std::fs;

fn setup_workspace() -> (tempfile::TempDir, Operations, PathBuf, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("带 空格的资源库");
    let home = tmp.path().join("home");
    // A fresh workspace only requires `library/`; `targets/` is created on demand.
    fs::create_dir_all(root.join("library")).unwrap();
    fs::create_dir_all(&home).unwrap();
    let ops = Operations::new(&root, Some(home.clone()));
    (tmp, ops, root, home)
}

fn sample_skill(name: &str) -> String {
    format!("---\nname: {name}\ndescription: 中文测试技能\n---\n# 使用说明\n")
}

fn sample_agent(name: &str) -> String {
    format!("name = \"{name}\"\ndescription = \"代码审查\"\ndeveloper_instructions = \"Check changes.\"\n")
}

#[test]
fn parses_both_sha1_and_sha256_git_refs() {
    // 40-char SHA-1 packet
    let sha1 = "52e407ee3be892200aafadb19ad912189f5ada1c";
    let line1 = format!("{sha1} HEAD\0multi_ack\n");
    let pkt1 = format!("001e# service=git-upload-pack\n0000{:04x}{line1}0000", line1.len() + 4);
    let refs1 = upstream_fetch::parse_git_refs(pkt1.as_bytes()).unwrap();
    assert_eq!(refs1.get("HEAD").map(String::as_str), Some(sha1));

    // 64-char SHA-256 packet (like AllenDEricDAlexander/LocalSkillHub)
    let sha256 = "82df2d94afbeaeb2111fc85f93dc6ffacfbd835f0d7f7bbc05d3dfb51976b34f";
    let line2 = format!("{sha256} HEAD\0multi_ack object-format=sha256\n");
    let line2_main = format!("{sha256} refs/heads/main\n");
    let pkt2 = format!(
        "001e# service=git-upload-pack\n0000{:04x}{line2}{:04x}{line2_main}0000",
        line2.len() + 4,
        line2_main.len() + 4
    );
    let refs2 = upstream_fetch::parse_git_refs(pkt2.as_bytes()).unwrap();
    assert_eq!(refs2.get("HEAD").map(String::as_str), Some(sha256));
    assert_eq!(refs2.get("refs/heads/main").map(String::as_str), Some(sha256));
}

#[test]
fn crud_tags_batch_assign_links_rollback_and_snapshot() {
    let (_tmp, ops, root, home) = setup_workspace();

    // 1. Create single skill + mixed batch
    let created = ops
        .dispatch(
            "asset_save",
            json!({
                "kind": "skill",
                "slug": "standalone",
                "content": sample_skill("standalone"),
                "category": "前端",
                "tags": ["UI"],
                "summary": "独立组件",
                "group": "核心组"
            }),
        )
        .unwrap();
    assert_eq!(created["id"], "skill/standalone");
    let ver = created["updated_at"].as_str().unwrap().to_string();

    // Optimistic concurrency update
    let updated = ops
        .dispatch(
            "asset_save",
            json!({
                "kind": "skill",
                "slug": "standalone",
                "content": format!("{}\n补充说明\n", sample_skill("standalone")),
                "category": "前端",
                "tags": ["UI"],
                "summary": "独立组件",
                "group": "核心组",
                "updated_at": ver
            }),
        )
        .unwrap();
    assert_ne!(updated["updated_at"], ver);
    assert!(ops
        .dispatch(
            "asset_save",
            json!({
                "kind": "skill",
                "slug": "standalone",
                "content": sample_skill("standalone"),
                "updated_at": ver
            }),
        )
        .is_err());

    // Batch create mixed skill + subagent
    let batch = ops
        .dispatch(
            "asset_create_batch",
            json!({
                "group": "核心组",
                "items": [
                    { "kind": "skill", "slug": "helper", "content": sample_skill("helper") },
                    { "kind": "subagent", "slug": "reviewer", "content": sample_agent("reviewer") }
                ]
            }),
        )
        .unwrap();
    assert_eq!(batch["assets"].as_array().unwrap().len(), 2);

    // Tag operations
    let tag_res = ops
        .dispatch(
            "tag_create",
            json!({ "name": "高频", "asset_ids": ["skill/helper"] }),
        )
        .unwrap();
    assert_eq!(tag_res["updated"], 1);

    // 2. Group subscription & symlink plan/apply/rollback
    let ws0 = ops.dispatch("workspace", json!({})).unwrap();
    let prev_direct = ws0["targets"][0]["direct_assignments"].clone();
    let prev_groups = ws0["targets"][0]["group_assignments"].clone();
    ops.dispatch(
        "assign",
        json!({
            "key": "global",
            "codex": [],
            "claude": [],
            "previous": prev_direct,
            "previous_groups": prev_groups,
            "group_assignments": {
                "codex": ["local-group:核心组"],
                "claude": ["local-group:核心组"]
            }
        }),
    )
    .unwrap();

    let ws1 = ops.dispatch("workspace", json!({})).unwrap();
    let plan = ws1["plan"].as_array().unwrap();
    // Codex gets 2 skills + 1 subagent (.toml) = 3; Claude gets 2 skills + 1 subagent (.md) = 3 -> total 6 create rows
    assert_eq!(plan.len(), 6);
    assert!(plan.iter().all(|r| r["action"] == "create"));
    let keys: Vec<String> = plan
        .iter()
        .map(|r| r["key"].as_str().unwrap().to_string())
        .collect();
    let rev = ws1["revision"].as_str().unwrap();

    let applied = ops
        .dispatch("apply", json!({ "revision": rev, "keys": keys }))
        .unwrap();
    assert_eq!(applied["applied"], 6);
    assert_eq!(applied["failed"], 0);
    assert!(home.join(".codex/skills/standalone/SKILL.md").is_file());
    assert!(home.join(".codex/agents/reviewer.toml").is_file());
    assert!(home.join(".claude/skills/helper/SKILL.md").is_file());
    assert!(home.join(".claude/agents/reviewer.md").is_file());

    // Paginated history & rollback one link
    let hist = ops
        .dispatch("history", json!({ "page": 1, "status": "rollbackable" }))
        .unwrap();
    assert_eq!(hist["total"], 6);
    let first_event_id = hist["items"][0]["id"].as_i64().unwrap();
    let first_dest = PathBuf::from(hist["items"][0]["destination"].as_str().unwrap());
    assert!(fs::symlink_metadata(&first_dest).is_ok());

    let rb = ops
        .dispatch("rollback", json!({ "event_id": first_event_id }))
        .unwrap();
    assert_eq!(rb["applied"], 1);
    assert!(fs::symlink_metadata(&first_dest).is_err());

    // 3. Snapshot SQLite v4 integrity check
    let snap_path = root.parent().unwrap().join("catalog.sqlite");
    ops.hub.snapshot(&snap_path, "deadbeef").unwrap();
    let conn = rusqlite::Connection::open(&snap_path).unwrap();
    let ok: String = conn
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .unwrap();
    assert_eq!(ok, "ok");
    let commit: String = conn
        .query_row("SELECT value FROM metadata WHERE key = 'commit'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(commit, "deadbeef");
}

#[test]
fn usage_indexes_codex_and_claude_jsonl_logs() {
    let (_tmp, ops, _root, home) = setup_workspace();
    ops.dispatch(
        "asset_save",
        json!({
            "kind": "skill",
            "slug": "demo-skill",
            "content": sample_skill("demo-skill")
        }),
    )
    .unwrap();
    let ws = ops.dispatch("workspace", json!({})).unwrap();
    let prev = ws["targets"][0]["direct_assignments"].clone();
    ops.dispatch(
        "assign",
        json!({
            "key": "global",
            "codex": ["skill/demo-skill"],
            "claude": ["skill/demo-skill"],
            "previous": prev
        }),
    )
    .unwrap();

    let codex_sessions = home.join(".codex/sessions");
    fs::create_dir_all(&codex_sessions).unwrap();
    let now = chrono::Utc::now().to_rfc3339();
    let log_line = json!({
        "timestamp": now,
        "type": "event_msg",
        "payload": {
            "type": "user_message",
            "id": "evt-1",
            "message": format!("[$demo-skill]({}/.codex/skills/demo-skill/SKILL.md)", home.display())
        }
    });
    fs::write(
        codex_sessions.join("s1.jsonl"),
        format!("{}\n", serde_json::to_string(&log_line).unwrap()),
    )
    .unwrap();

    let usage = ops.dispatch("usage", json!({ "refresh": true })).unwrap();
    assert_eq!(usage["files"], 1);
    assert_eq!(usage["daily"].as_array().unwrap().len(), 1);
    assert_eq!(usage["daily"][0]["asset_id"], "skill/demo-skill");
    assert_eq!(usage["daily"][0]["calls"], 1);
}

#[test]
fn hooks_bind_preserve_existing_config_and_unbind_cleanly() {
    let (_tmp, ops, root, home) = setup_workspace();

    // Default state: opt-in, nothing bound automatically.
    let initial = ops.dispatch("hooks_status", json!({})).unwrap();
    assert_eq!(initial["enabled"], true);
    assert_eq!(initial["scan_logs"], true);
    assert_eq!(initial["auto_total"], 15);
    assert_eq!(initial["bound_count"], 0);

    // Seed existing user configs that must remain intact across bind + unbind.
    fs::create_dir_all(home.join(".claude")).unwrap();
    let claude_path = home.join(".claude/settings.json");
    fs::write(
        &claude_path,
        serde_json::to_string_pretty(&json!({
            "model": "sonnet",
            "hooks": {
                "PreToolUse": [{
                    "matcher": "Bash",
                    "hooks": [{ "type": "command", "command": "echo user-hook" }]
                }]
            }
        }))
        .unwrap(),
    )
    .unwrap();

    fs::create_dir_all(home.join(".gemini/config")).unwrap();
    let agy_path = home.join(".gemini/config/hooks.json");
    fs::write(
        &agy_path,
        serde_json::to_string_pretty(&json!({
            "user-lint": { "PostToolUse": [] }
        }))
        .unwrap(),
    )
    .unwrap();

    fs::create_dir_all(home.join(".kimi")).unwrap();
    let kimi_path = home.join(".kimi/config.toml");
    let kimi_orig = "# user comment\nmodel = \"kimi-k2\"\n\n[[hooks]]\nevent = \"PreToolUse\"\nmatcher = \"Bash\"\ncommand = \"echo keep\"\ntimeout = 10\n";
    fs::write(&kimi_path, kimi_orig).unwrap();

    let auto_tools = [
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
    for tool in auto_tools {
        let st = ops.dispatch("hooks_bind", json!({ "tool": tool })).unwrap();
        let entry = st["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["tool"] == tool)
            .unwrap();
        assert_eq!(entry["state"], "bound", "expected {tool} to be bound");
    }

    // Re-checking reports all 15 bound.
    let bound_all = ops.dispatch("hooks_status", json!({})).unwrap();
    assert_eq!(bound_all["bound_count"], 15);
    assert_eq!(bound_all["outdated_count"], 0);

    // OpenClaw drop-in package contains manifest, package.json and index.js.
    assert!(home.join(".openclaw/extensions/localskillhub-usage/openclaw.plugin.json").is_file());
    assert!(home.join(".openclaw/extensions/localskillhub-usage/package.json").is_file());
    assert!(home.join(".openclaw/extensions/localskillhub-usage/index.js").is_file());
    // MiniMax & DeepSeek write official user-level hooks.json.
    assert!(home.join(".minimax/hooks.json").is_file());
    let dsh_hooks: Value =
        serde_json::from_str(&fs::read_to_string(home.join(".dsh/hooks.json")).unwrap()).unwrap();
    assert_eq!(dsh_hooks["hooks"]["PostToolUse"][0]["matcher"], ".*");

    // User data preserved alongside managed hooks.
    let claude_after: Value =
        serde_json::from_str(&fs::read_to_string(&claude_path).unwrap()).unwrap();
    assert_eq!(claude_after["model"], "sonnet");
    assert_eq!(claude_after["hooks"]["PreToolUse"].as_array().unwrap().len(), 1);
    assert_eq!(claude_after["hooks"]["PostToolUse"].as_array().unwrap().len(), 1);

    let agy_after: Value = serde_json::from_str(&fs::read_to_string(&agy_path).unwrap()).unwrap();
    assert!(agy_after.get("user-lint").is_some());
    assert!(agy_after.get("localskillhub-usage").is_some());

    let kimi_after = fs::read_to_string(&kimi_path).unwrap();
    assert!(kimi_after.contains("# user comment"));
    assert!(kimi_after.contains("command = \"echo keep\""));
    assert!(kimi_after.contains("localskillhub-hook"));
    let _parsed: toml::Value = toml::from_str(&kimi_after).unwrap();

    // WorkBuddy writes to ~/.codebuddy/settings.json.
    assert!(home.join(".codebuddy/settings.json").is_file());
    // Backups exist under .local/hook-backups/.
    assert!(root.join(".local/hook-backups/claude").is_dir());

    // Unknown tool refuses bind.
    assert!(ops.dispatch("hooks_bind", json!({ "tool": "unknown-tool" })).is_err());

    // Unbind all restores clean state and removes drop-ins.
    let cleared = ops.dispatch("hooks_unbind_all", json!({})).unwrap();
    assert_eq!(cleared["bound_count"], 0);

    let claude_restored: Value =
        serde_json::from_str(&fs::read_to_string(&claude_path).unwrap()).unwrap();
    assert_eq!(claude_restored["model"], "sonnet");
    assert_eq!(claude_restored["hooks"]["PreToolUse"].as_array().unwrap().len(), 1);
    assert!(claude_restored["hooks"].get("PostToolUse").is_none());
    assert!(claude_restored["hooks"].get("UserPromptSubmit").is_none());

    let agy_restored: Value = serde_json::from_str(&fs::read_to_string(&agy_path).unwrap()).unwrap();
    assert!(agy_restored.get("user-lint").is_some());
    assert!(agy_restored.get("localskillhub-usage").is_none());

    let kimi_restored = fs::read_to_string(&kimi_path).unwrap();
    assert_eq!(kimi_restored, kimi_orig);

    assert!(!home.join(".grok/hooks/localskillhub.json").exists());
    assert!(!home.join(".copilot/hooks/localskillhub.json").exists());
    assert!(!home.join(".config/opencode/plugins/localskillhub-usage.js").exists());
    assert!(!home.join(".openclaw/extensions/localskillhub-usage").exists());
    assert!(!home.join(".minimax/hooks.json").exists());
    assert!(!home.join(".dsh/hooks.json").exists());
    assert!(!home.join(".pi/agent/extensions/localskillhub-usage.ts").exists());
    assert!(!home.join(".omp/agent/extensions/localskillhub-usage.ts").exists());
    assert!(!home.join(".hermes/plugins/localskillhub-usage").exists());
}

#[test]
fn hooks_refuse_conflicts_and_symlinks() {
    let (_tmp, ops, _root, home) = setup_workspace();

    // Corrupt JSON in Claude settings.
    fs::create_dir_all(home.join(".claude")).unwrap();
    fs::write(home.join(".claude/settings.json"), "{ invalid json").unwrap();

    // Foreign file at OpenCode drop-in path.
    fs::create_dir_all(home.join(".config/opencode/plugins")).unwrap();
    let foreign = home.join(".config/opencode/plugins/localskillhub-usage.js");
    fs::write(&foreign, "export const custom = () => {};").unwrap();

    let st = ops.dispatch("hooks_status", json!({})).unwrap();
    let claude = st["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["tool"] == "claude")
        .unwrap();
    assert_eq!(claude["state"], "conflict");
    let opencode = st["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["tool"] == "opencode")
        .unwrap();
    assert_eq!(opencode["state"], "conflict");

    assert!(ops.dispatch("hooks_bind", json!({ "tool": "claude" })).is_err());
    assert!(ops.dispatch("hooks_bind", json!({ "tool": "opencode" })).is_err());
    assert!(ops.dispatch("hooks_unbind", json!({ "tool": "opencode" })).is_err());
    assert_eq!(fs::read_to_string(&foreign).unwrap(), "export const custom = () => {};");

    #[cfg(unix)]
    {
        fs::create_dir_all(home.join(".codex")).unwrap();
        let real = home.join("real-hooks.json");
        fs::write(&real, "{}").unwrap();
        std::os::unix::fs::symlink(&real, home.join(".codex/hooks.json")).unwrap();
        let st2 = ops.dispatch("hooks_status", json!({})).unwrap();
        let codex = st2["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["tool"] == "codex")
            .unwrap();
        assert_eq!(codex["state"], "conflict");
        assert!(ops.dispatch("hooks_bind", json!({ "tool": "codex" })).is_err());
    }
}

#[test]
fn hooks_record_merges_multi_tool_events_and_respects_toggles() {
    let (_tmp, ops, root, home) = setup_workspace();
    ops.dispatch(
        "asset_save",
        json!({
            "kind": "skill",
            "slug": "demo-skill",
            "content": sample_skill("demo-skill")
        }),
    )
    .unwrap();
    let ws = ops.dispatch("workspace", json!({})).unwrap();
    let prev = ws["targets"][0]["direct_assignments"].clone();
    ops.dispatch(
        "assign",
        json!({
            "key": "global",
            "codex": ["skill/demo-skill"],
            "claude": ["skill/demo-skill"],
            "gemini": ["skill/demo-skill"],
            "agy": ["skill/demo-skill"],
            "copilot": ["skill/demo-skill"],
            "previous": prev
        }),
    )
    .unwrap();

    // Seed a Codex JSONL log entry to test `scan_logs` toggle.
    let codex_sessions = home.join(".codex/sessions");
    fs::create_dir_all(&codex_sessions).unwrap();
    let now = chrono::Utc::now().to_rfc3339();
    let log_line = json!({
        "timestamp": now,
        "type": "event_msg",
        "payload": {
            "type": "user_message",
            "id": "log-evt-1",
            "message": format!("[$demo-skill]({}/.codex/skills/demo-skill/SKILL.md)", home.display())
        }
    });
    fs::write(
        codex_sessions.join("s1.jsonl"),
        format!("{}\n", serde_json::to_string(&log_line).unwrap()),
    )
    .unwrap();

    // Record multi-tool native hook payloads.
    let gemini_payload = json!({
        "hook_event_name": "AfterTool",
        "session_id": "gem-1",
        "cwd": home.display().to_string(),
        "tool_name": "activate_skill",
        "tool_input": { "name": "demo-skill" },
        "tool_response": { "llmContent": "ok" }
    });
    assert_eq!(
        usage::hooks::record_payload(&root, "gemini", serde_json::to_vec(&gemini_payload).unwrap().as_slice()).unwrap(),
        1
    );

    let agy_payload = json!({
        "hookEventName": "PostToolUse",
        "conversationId": "agy-1",
        "stepIdx": 7,
        "cwd": home.display().to_string(),
        "toolCall": {
            "id": "tc-7",
            "name": "read_file",
            "args": { "Path": format!("{}/.gemini/config/skills/demo-skill/SKILL.md", home.display()) }
        }
    });
    assert_eq!(
        usage::hooks::record_payload(&root, "agy", serde_json::to_vec(&agy_payload).unwrap().as_slice()).unwrap(),
        1
    );

    let copilot_payload = json!({
        "hookEventName": "postToolUse",
        "sessionId": "cp-1",
        "cwd": home.display().to_string(),
        "toolName": "view",
        "toolArgs": json!({ "path": format!("{}/.copilot/skills/demo-skill/SKILL.md", home.display()) }).to_string(),
        "toolResult": { "resultType": "success" }
    });
    assert_eq!(
        usage::hooks::record_payload(&root, "copilot", serde_json::to_vec(&copilot_payload).unwrap().as_slice()).unwrap(),
        1
    );

    // Failed call and unrelated tool call must be ignored.
    let failed_payload = json!({
        "hook_event_name": "PostToolUse",
        "session_id": "cl-err",
        "tool_name": "Skill",
        "tool_input": { "skill": "demo-skill" },
        "tool_response": { "is_error": true }
    });
    assert_eq!(
        usage::hooks::record_payload(&root, "claude", serde_json::to_vec(&failed_payload).unwrap().as_slice()).unwrap(),
        0
    );

    let noise_payload = json!({
        "hook_event_name": "PostToolUse",
        "session_id": "cl-noise",
        "tool_name": "Read",
        "tool_input": { "file_path": "/tmp/src/index.ts" }
    });
    assert_eq!(
        usage::hooks::record_payload(&root, "claude", serde_json::to_vec(&noise_payload).unwrap().as_slice()).unwrap(),
        0
    );

    // Pausing ingestion suppresses further hook writes.
    ops.dispatch("hooks_settings", json!({ "enabled": false })).unwrap();
    let paused_payload = json!({ "kind": "call", "name": "demo-skill", "session": "ignored" });
    assert_eq!(
        usage::hooks::record_payload(&root, "claude", serde_json::to_vec(&paused_payload).unwrap().as_slice()).unwrap(),
        0
    );

    // Both log backfill and hook events merge together.
    let combined = ops.dispatch("usage", json!({ "refresh": true })).unwrap();
    assert_eq!(combined["hook_enabled"], false);
    assert_eq!(combined["scan_logs"], true);
    assert_eq!(combined["hook_events"], 3);
    let tools_seen: BTreeSet<String> = combined["daily"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["tool"].as_str().unwrap().to_string())
        .collect();
    assert!(tools_seen.contains("codex"));
    assert!(tools_seen.contains("gemini"));
    assert!(tools_seen.contains("agy"));
    assert!(tools_seen.contains("copilot"));

    // Turning off `scan_logs` switches to pure Hook mode.
    ops.dispatch("hooks_settings", json!({ "scan_logs": false })).unwrap();
    let hook_only = ops.dispatch("usage", json!({ "refresh": true })).unwrap();
    let hook_tools: BTreeSet<String> = hook_only["daily"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["tool"].as_str().unwrap().to_string())
        .collect();
    assert!(!hook_tools.contains("codex"));
    assert_eq!(hook_tools.len(), 3);

    // Clearing hook events drops them on next refresh.
    ops.dispatch("hooks_clear_events", json!({})).unwrap();
    let after_clear = ops.dispatch("usage", json!({ "refresh": true })).unwrap();
    assert_eq!(after_clear["hook_events"], 0);
    assert_eq!(after_clear["daily"].as_array().unwrap().len(), 0);
}

#[test]
fn per_tool_default_prompts_global_and_project_lifecycle() {
    let (_tmp, ops, root, home) = setup_workspace();

    // Seed pre-existing local prompt files for Claude and Codex
    fs::create_dir_all(home.join(".claude")).unwrap();
    fs::write(home.join(".claude/CLAUDE.md"), "# Claude Rules\nAlways run tests.\n").unwrap();
    fs::create_dir_all(home.join(".codex")).unwrap();
    fs::write(home.join(".codex/AGENTS.md"), "# Codex Rules\nUse Rust idioms.\n").unwrap();

    let st0 = ops.dispatch("prompts_status", json!({ "target_id": "global" })).unwrap();
    assert_eq!(st0["disk_only_count"], 2);
    assert_eq!(st0["managed_count"], 0);

    // Import all existing local prompts into Hub
    let imported = ops
        .dispatch(
            "prompt_import",
            json!({ "target_id": "global", "overwrite": false }),
        )
        .unwrap();
    assert_eq!(imported["imported"], 2);
    assert_eq!(imported["managed_count"], 2);
    assert_eq!(imported["synced_count"], 2);
    assert!(root.join("library/prompts/global/claude.md").is_file());
    assert!(root.join("library/prompts/global/codex.md").is_file());

    // Independently edit Gemini's default prompt and sync to disk
    let saved = ops
        .dispatch(
            "prompt_save",
            json!({
                "target_id": "global",
                "tool": "gemini",
                "content": "# Gemini Prompt\nPrefer concise Chinese explanations.\n",
                "sync_to_disk": true
            }),
        )
        .unwrap();
    assert_eq!(saved["managed_count"], 3);
    assert_eq!(
        fs::read_to_string(home.join(".gemini/GEMINI.md")).unwrap(),
        "# Gemini Prompt\nPrefer concise Chinese explanations.\n"
    );

    // Reject raw API tokens in prompts so Git publishing stays safe
    let fake_token = format!("ghp_{}", "A".repeat(38));
    assert!(ops
        .dispatch(
            "prompt_save",
            json!({
                "target_id": "global",
                "tool": "claude",
                "content": format!("Token: {fake_token}"),
                "sync_to_disk": false
            }),
        )
        .is_err());

    // Project-scoped prompts
    let proj_dir = home.join("my-app");
    fs::create_dir_all(&proj_dir).unwrap();
    ops.dispatch(
        "project_create",
        json!({
            "id": "my-app",
            "name": "My App",
            "path": proj_dir.to_string_lossy()
        }),
    )
    .unwrap();

    ops.dispatch(
        "prompt_save",
        json!({
            "target_id": "my-app",
            "tool": "copilot",
            "content": "# Copilot Project Instructions\n",
            "sync_to_disk": true
        }),
    )
    .unwrap();
    assert!(proj_dir.join(".github/copilot-instructions.md").is_file());

    // Remove managed prompt while keeping disk file
    ops.dispatch(
        "prompt_remove",
        json!({
            "target_id": "my-app",
            "tool": "copilot",
            "remove_disk": false
        }),
    )
    .unwrap();
    assert!(!root.join("library/prompts/projects/my-app/copilot.md").exists());
    assert!(proj_dir.join(".github/copilot-instructions.md").is_file());
}

#[test]
fn mcp_scan_secret_isolation_and_nondestructive_multi_format_sync() {
    let (_tmp, ops, root, home) = setup_workspace();

    let fake_gh_pat = format!("ghp_{}", "x".repeat(38));
    // 1. Seed Claude ~/.claude.json with one server to import + one unmanaged server to preserve
    fs::write(
        home.join(".claude.json"),
        serde_json::to_string_pretty(&json!({
            "theme": "dark",
            "mcpServers": {
                "github": {
                    "type": "stdio",
                    "command": "npx",
                    "args": ["-y", "@modelcontextprotocol/server-github"],
                    "env": {
                        "GITHUB_PERSONAL_ACCESS_TOKEN": fake_gh_pat,
                        "LOG_LEVEL": "info"
                    }
                },
                "unmanaged-local": {
                    "type": "stdio",
                    "command": "node",
                    "args": ["custom.js"]
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    // 2. Seed Codex ~/.codex/config.toml with unrelated settings + remote HTTP server
    fs::create_dir_all(home.join(".codex")).unwrap();
    fs::write(
        home.join(".codex/config.toml"),
        "model = \"gpt-5-codex\"\n\n[mcp_servers.docs]\nurl = \"https://mcp.example.com/mcp\"\n",
    )
    .unwrap();

    // Scan local MCP servers
    let scanned = ops.dispatch("mcp_scan", json!({ "target_id": "global" })).unwrap();
    let items = scanned["items"].as_array().unwrap();
    assert!(items.iter().any(|i| i["source_tool"] == "claude" && i["name"] == "github"));
    assert!(items.iter().any(|i| i["source_tool"] == "codex" && i["name"] == "docs"));

    // Import `github` from Claude and `docs` from Codex
    ops.dispatch(
        "mcp_import",
        json!({
            "target_id": "global",
            "items": [
                { "source_tool": "claude", "name": "github", "slug": "github" },
                { "source_tool": "codex", "name": "docs", "slug": "docs" }
            ]
        }),
    )
    .unwrap();

    // Verify raw secret is NEVER written into library/mcp/github/mcp.toml, but IS in .local/mcp-secrets.toml
    let hub_mcp_toml = fs::read_to_string(root.join("library/mcp/github/mcp.toml")).unwrap();
    assert!(!hub_mcp_toml.contains(&fake_gh_pat));
    assert!(hub_mcp_toml.contains("GITHUB_PERSONAL_ACCESS_TOKEN"));
    let local_sec_toml = fs::read_to_string(root.join(".local/mcp-secrets.toml")).unwrap();
    assert!(local_sec_toml.contains(&fake_gh_pat));

    // Assign both servers across Claude, Codex, Gemini, OpenCode, and Hermes
    for tool in ["claude", "codex", "gemini", "opencode", "hermes"] {
        ops.dispatch(
            "mcp_assign",
            json!({
                "target_id": "global",
                "tool": tool,
                "slugs": ["github", "docs"]
            }),
        )
        .unwrap();
    }

    // Sync all tools
    let sync_res = ops.dispatch("mcp_sync", json!({ "target_id": "global" })).unwrap();
    assert_eq!(sync_res["sync_errors"].as_array().unwrap().len(), 0);

    // Claude preserved `"theme": "dark"` and `"unmanaged-local"`, and wrote resolved secret
    let claude_after: Value =
        serde_json::from_str(&fs::read_to_string(home.join(".claude.json")).unwrap()).unwrap();
    assert_eq!(claude_after["theme"], "dark");
    assert!(claude_after["mcpServers"]["unmanaged-local"].is_object());
    assert_eq!(claude_after["mcpServers"]["docs"]["url"], "https://mcp.example.com/mcp");
    assert_eq!(
        claude_after["mcpServers"]["github"]["env"]["GITHUB_PERSONAL_ACCESS_TOKEN"],
        fake_gh_pat
    );

    // Codex preserved `model = "gpt-5-codex"` and merged `[mcp_servers.github]`
    let codex_after: toml::Value =
        toml::from_str(&fs::read_to_string(home.join(".codex/config.toml")).unwrap()).unwrap();
    assert_eq!(codex_after["model"].as_str(), Some("gpt-5-codex"));
    assert_eq!(codex_after["mcp_servers"]["github"]["command"].as_str(), Some("npx"));

    // Gemini CLI uses `httpUrl` for Streamable HTTP servers
    let gemini_after: Value =
        serde_json::from_str(&fs::read_to_string(home.join(".gemini/settings.json")).unwrap()).unwrap();
    assert_eq!(gemini_after["mcpServers"]["docs"]["httpUrl"], "https://mcp.example.com/mcp");

    // OpenCode uses `mcp` with `type: "local"` / `"remote"`
    let opencode_after: Value = serde_json::from_str(
        &fs::read_to_string(home.join(".config/opencode/opencode.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(opencode_after["mcp"]["github"]["type"], "local");
    assert_eq!(opencode_after["mcp"]["docs"]["type"], "remote");

    // Hermes YAML written cleanly
    assert!(home.join(".hermes/config.yaml").is_file());

    // Unassigning `docs` from Claude removes ONLY `docs` while keeping `unmanaged-local`
    ops.dispatch(
        "mcp_assign",
        json!({
            "target_id": "global",
            "tool": "claude",
            "slugs": ["github"]
        }),
    )
    .unwrap();
    ops.dispatch("mcp_sync", json!({ "target_id": "global", "tool": "claude" }))
        .unwrap();
    let claude_trimmed: Value =
        serde_json::from_str(&fs::read_to_string(home.join(".claude.json")).unwrap()).unwrap();
    assert!(claude_trimmed["mcpServers"].get("docs").is_none());
    assert!(claude_trimmed["mcpServers"]["unmanaged-local"].is_object());
    assert!(claude_trimmed["mcpServers"]["github"].is_object());
}

#[test]
fn plugins_create_scan_import_and_symlink_sync() {
    let (_tmp, ops, _root, home) = setup_workspace();

    // Seed an existing Antigravity plugin + our internal usage hook (which must be skipped!)
    let agy_plugins = home.join(".gemini/config/plugins");
    fs::create_dir_all(agy_plugins.join("my-bundle")).unwrap();
    fs::write(
        agy_plugins.join("my-bundle/plugin.json"),
        r#"{"name":"my-bundle","description":"Team bundle"}"#,
    )
    .unwrap();
    let pi_ext = home.join(".pi/agent/extensions");
    fs::create_dir_all(&pi_ext).unwrap();
    fs::write(pi_ext.join("localskillhub-usage.ts"), "// internal").unwrap();
    fs::write(pi_ext.join("custom-guard.ts"), "// Custom Pi extension\nexport default {}").unwrap();

    let scanned = ops
        .dispatch("plugin_scan", json!({ "target_id": "global" }))
        .unwrap();
    let found = scanned["items"].as_array().unwrap();
    assert_eq!(found.len(), 2);
    assert!(!found
        .iter()
        .any(|i| i["name"].as_str().unwrap().contains("localskillhub-usage")));

    // Import `my-bundle` and create a new Claude plugin template
    ops.dispatch(
        "plugin_import",
        json!({
            "path": agy_plugins.join("my-bundle").to_string_lossy(),
            "slug": "my-bundle",
            "source_tool": "agy",
            "assign_target": "global"
        }),
    )
    .unwrap();

    ops.dispatch(
        "plugin_create",
        json!({
            "slug": "review-kit",
            "format": "claude",
            "description": "Code review plugin"
        }),
    )
    .unwrap();
    ops.dispatch(
        "plugin_assign",
        json!({
            "target_id": "global",
            "tool": "claude",
            "slugs": ["review-kit", "my-bundle"]
        }),
    )
    .unwrap();

    // Sync with `allow_adopt: true` so existing `my-bundle` in agy is backed up and replaced by symlink
    let synced = ops
        .dispatch(
            "plugin_sync",
            json!({
                "target_id": "global",
                "allow_adopt": true
            }),
        )
        .unwrap();
    assert_eq!(synced["sync_errors"].as_array().unwrap().len(), 0);
    assert!(catalog::is_link(&agy_plugins.join("my-bundle")));
    assert!(catalog::is_link(&home.join(".claude/plugins/review-kit")));

    // Unassigning removes the managed symlink cleanly
    ops.dispatch(
        "plugin_assign",
        json!({
            "target_id": "global",
            "tool": "claude",
            "slugs": []
        }),
    )
    .unwrap();
    ops.dispatch(
        "plugin_sync",
        json!({
            "target_id": "global",
            "tool": "claude",
            "allow_adopt": false
        }),
    )
    .unwrap();
    assert!(!home.join(".claude/plugins/review-kit").exists());
}

#[test]
fn no_git_init_and_zip_bundle_export_import_with_secret_controls() {
    let tmp = tempfile::tempdir().unwrap();
    let hub_a_dir = tmp.path().join("pure-local-hub-a");
    let home_a = tmp.path().join("home-a");
    fs::create_dir_all(&home_a).unwrap();

    // 1. Initialize a pure-local workspace with NO Git repository
    let root_a = bundle::init_local_workspace(&hub_a_dir).unwrap();
    let ops_a = Operations::new(&root_a, Some(home_a));

    ops_a
        .dispatch(
            "asset_save",
            json!({
                "kind": "skill",
                "slug": "portable-skill",
                "content": sample_skill("portable-skill")
            }),
        )
        .unwrap();
    let secret_tok = format!("sk-proj-{}", "Z".repeat(42));
    ops_a
        .dispatch(
            "mcp_save",
            json!({
                "slug": "openai-mcp",
                "name": "openai-mcp",
                "description": "Test MCP",
                "transport": "stdio",
                "command": "npx",
                "args": ["-y", "openai-mcp"],
                "env": {},
                "headers": {},
                "secret_env": ["OPENAI_API_KEY"],
                "secret_headers": [],
                "secret_env_values": { "OPENAI_API_KEY": secret_tok },
                "secret_header_values": {},
                "tags": []
            }),
        )
        .unwrap();
    ops_a
        .dispatch(
            "mcp_assign",
            json!({ "target_id": "global", "tool": "codex", "slugs": ["openai-mcp"] }),
        )
        .unwrap();
    ops_a
        .dispatch(
            "plugin_create",
            json!({ "slug": "portable-plugin", "format": "agy", "description": "Portable" }),
        )
        .unwrap();
    ops_a
        .dispatch(
            "prompt_save",
            json!({
                "target_id": "global",
                "tool": "claude",
                "content": "# Portable Claude Prompt\n",
                "sync_to_disk": false
            }),
        )
        .unwrap();

    // 2. Export redacted ZIP (default: `include_secrets = false`)
    let zip_redacted = tmp.path().join("redacted.zip");
    let exp1 = ops_a
        .dispatch(
            "bundle_export",
            json!({
                "path": zip_redacted.to_string_lossy(),
                "include_secrets": false,
                "include_devices": true
            }),
        )
        .unwrap();
    assert_eq!(exp1["manifest"]["includes_secrets"], false);
    assert_eq!(exp1["manifest"]["counts"]["skills"], 1);
    assert_eq!(exp1["manifest"]["counts"]["mcp_servers"], 1);
    assert_eq!(exp1["manifest"]["counts"]["plugins"], 1);
    assert_eq!(exp1["manifest"]["counts"]["prompts"], 1);

    // Export full offline migration ZIP (`include_secrets = true`)
    let zip_full = tmp.path().join("full-offline.zip");
    let exp2 = ops_a
        .dispatch(
            "bundle_export",
            json!({
                "path": zip_full.to_string_lossy(),
                "include_secrets": true,
                "include_devices": true
            }),
        )
        .unwrap();
    assert_eq!(exp2["manifest"]["includes_secrets"], true);

    // 3. Restore a brand-new pure-local workspace on Machine B directly from `full-offline.zip`
    let hub_b_dir = tmp.path().join("pure-local-hub-b");
    let root_b = bundle::init_workspace_from_bundle(&hub_b_dir, &zip_full, true).unwrap();
    let home_b = tmp.path().join("home-b");
    fs::create_dir_all(&home_b).unwrap();
    let ops_b = Operations::new(&root_b, Some(home_b));

    let ws_b = ops_b.dispatch("workspace", json!({})).unwrap();
    assert_eq!(ws_b["assets"].as_array().unwrap().len(), 1);
    let mcp_b = ops_b.dispatch("mcp_status", json!({ "target_id": "global" })).unwrap();
    assert_eq!(mcp_b["servers"].as_array().unwrap().len(), 1);
    assert_eq!(
        mcp_b["servers"][0]["missing_secrets"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        mcp_b["assignments"]["codex"].as_array().unwrap(),
        &vec![json!("openai-mcp")]
    );
    let plg_b = ops_b
        .dispatch("plugins_status", json!({ "target_id": "global" }))
        .unwrap();
    assert_eq!(plg_b["plugins"].as_array().unwrap().len(), 1);
    let prm_b = ops_b
        .dispatch("prompts_status", json!({ "target_id": "global" }))
        .unwrap();
    assert_eq!(prm_b["managed_count"], 1);

    // 4. Preview & Merge import into an already-populated workspace C
    let hub_c_dir = tmp.path().join("pure-local-hub-c");
    let root_c = bundle::init_local_workspace(&hub_c_dir).unwrap();
    let home_c = tmp.path().join("home-c");
    fs::create_dir_all(&home_c).unwrap();
    let ops_c = Operations::new(&root_c, Some(home_c));
    ops_c
        .dispatch(
            "asset_save",
            json!({
                "kind": "skill",
                "slug": "existing-only",
                "content": sample_skill("existing-only")
            }),
        )
        .unwrap();
    ops_c
        .dispatch(
            "asset_save",
            json!({
                "kind": "skill",
                "slug": "portable-skill",
                "content": sample_skill("portable-skill")
            }),
        )
        .unwrap();

    let prev_c = ops_c
        .dispatch(
            "bundle_preview",
            json!({ "path": zip_redacted.to_string_lossy() }),
        )
        .unwrap();
    assert!(prev_c["conflicts"]
        .as_array()
        .unwrap()
        .contains(&json!("skill/portable-skill")));

    let merged_c = ops_c
        .dispatch(
            "bundle_import",
            json!({
                "path": zip_redacted.to_string_lossy(),
                "mode": "merge",
                "overwrite_conflicts": false,
                "import_secrets": false
            }),
        )
        .unwrap();
    assert!(merged_c["skipped"]
        .as_array()
        .unwrap()
        .contains(&json!("skill/portable-skill")));
    let ws_c = ops_c.dispatch("workspace", json!({})).unwrap();
    assert_eq!(ws_c["assets"].as_array().unwrap().len(), 2);
}

#[test]
fn global_order_persists_and_applies_across_tools_assets_mcp_plugins_hooks_and_prompts() {
    let (_tmp, ops, root, _home) = setup_workspace();

    // Seed 2 skills, 2 MCP servers, and 2 Plugins
    for slug in ["alpha-skill", "zeta-skill"] {
        ops.dispatch(
            "asset_save",
            json!({
                "kind": "skill",
                "slug": slug,
                "content": sample_skill(slug)
            }),
        )
        .unwrap();
    }
    for slug in ["alpha-mcp", "zeta-mcp"] {
        ops.dispatch(
            "mcp_save",
            json!({
                "slug": slug,
                "name": slug,
                "transport": "http",
                "url": format!("https://example.com/{slug}")
            }),
        )
        .unwrap();
    }
    for slug in ["alpha-plugin", "zeta-plugin"] {
        ops.dispatch(
            "plugin_create",
            json!({
                "slug": slug,
                "format": "agy",
                "description": slug
            }),
        )
        .unwrap();
    }

    // Save global custom order putting `agy` & `claude` first, and `zeta-*` before `alpha-*`
    let saved_ord = ops
        .dispatch(
            "order_save",
            json!({
                "tools": ["agy", "claude", "gemini"],
                "assets": ["skill/zeta-skill", "skill/alpha-skill"],
                "mcp": ["zeta-mcp", "alpha-mcp"],
                "plugins": ["zeta-plugin", "alpha-plugin"]
            }),
        )
        .unwrap();
    assert_eq!(saved_ord["customized"], true);
    assert_eq!(saved_ord["tools"][0], "agy");
    assert_eq!(saved_ord["tools"][1], "claude");
    assert_eq!(saved_ord["tools"].as_array().unwrap().len(), 15);
    assert!(root.join("targets/order.toml").is_file());

    // 1. Workspace returns ordered assets + `order` object
    let ws = ops.dispatch("workspace", json!({})).unwrap();
    assert_eq!(ws["assets"][0]["id"], "skill/zeta-skill");
    assert_eq!(ws["assets"][1]["id"], "skill/alpha-skill");
    assert_eq!(ws["order"]["tools"][0], "agy");

    // 2. MCP status returns servers in `zeta-mcp -> alpha-mcp` order AND tools starting with `agy`
    let mcp_st = ops.dispatch("mcp_status", json!({ "target_id": "global" })).unwrap();
    assert_eq!(mcp_st["servers"][0]["slug"], "zeta-mcp");
    assert_eq!(mcp_st["servers"][1]["slug"], "alpha-mcp");
    assert_eq!(mcp_st["tools"][0]["tool"], "agy");

    // 3. Plugins status returns plugins in `zeta-plugin -> alpha-plugin` order AND tools starting with `agy`
    let plg_st = ops
        .dispatch("plugins_status", json!({ "target_id": "global" }))
        .unwrap();
    assert_eq!(plg_st["plugins"][0]["slug"], "zeta-plugin");
    assert_eq!(plg_st["plugins"][1]["slug"], "alpha-plugin");
    assert_eq!(plg_st["tools"][0]["tool"], "agy");

    // 4. Prompts status & Hooks status also return tools starting with `agy`, `claude`, `gemini`
    let prm_st = ops
        .dispatch("prompts_status", json!({ "target_id": "global" }))
        .unwrap();
    assert_eq!(prm_st["tools"][0]["tool"], "agy");
    assert_eq!(prm_st["tools"][1]["tool"], "claude");

    let hk_st = ops.dispatch("hooks_status", json!({})).unwrap();
    assert_eq!(hk_st["tools"][0]["tool"], "agy");
    assert_eq!(hk_st["tools"][1]["tool"], "claude");

    // 5. Hiding unused tools persists in targets/order.toml and rejects hiding all 15 tools
    let hid_ord = ops
        .dispatch(
            "order_save",
            json!({
                "hidden_tools": ["grok", "openclaw", "hermes", "workbuddy"]
            }),
        )
        .unwrap();
    assert_eq!(
        hid_ord["hidden_tools"].as_array().unwrap().len(),
        4
    );
    let all_15: Vec<&str> = crate::config::tool_profiles::TOOLS.to_vec();
    assert!(ops
        .dispatch("order_save", json!({ "hidden_tools": all_15 }))
        .is_err());

    // 6. Resetting `all` cleans up `targets/order.toml` and restores default order
    let rst = ops
        .dispatch("order_save", json!({ "reset": "all" }))
        .unwrap();
    assert_eq!(rst["customized"], false);
    assert_eq!(rst["hidden_tools"].as_array().unwrap().len(), 0);
    assert_eq!(rst["tools"][0], "codex");
    assert!(!root.join("targets/order.toml").exists());
}

#[test]
fn multi_tool_subagents_support_markdown_toml_and_antigravity_plugin_projection() {
    let (_tmp, ops, root, home) = setup_workspace();

    // 1. Author a Markdown-defined read-only subagent directly
    let md_agent = "---\nname: security-auditor\ndescription: Read-only security auditor\ntools:\n  - read_file\n  - search_web\n---\n\nAudit code changes without modifying files.\n";
    let saved_md = ops
        .dispatch(
            "asset_save",
            json!({
                "kind": "subagent",
                "slug": "security-auditor",
                "category": "core",
                "tags": ["安全"],
                "content": md_agent
            }),
        )
        .unwrap();
    assert_eq!(saved_md["id"], "subagent/security-auditor");
    assert!(root
        .join("library/subagent/security-auditor/security-auditor.md")
        .is_file());

    // 2. Detail returns multi-tool rendered_formats
    let detail = ops
        .dispatch(
            "asset_detail",
            json!({ "asset_id": "subagent/security-auditor" }),
        )
        .unwrap();
    assert_eq!(detail["rendered_formats"]["source_format"], "markdown");
    assert_eq!(detail["rendered_formats"]["read_only"], true);
    assert!(detail["rendered_formats"]["formats"]["codex"]["content"]
        .as_str()
        .unwrap()
        .contains("sandbox_mode = \"read-only\""));
    assert!(detail["rendered_formats"]["formats"]["agy"]["content"]
        .as_str()
        .unwrap()
        .contains("subagent: true"));

    // 3. Scan & import an external Copilot `.agent.md` file
    let ext_dir = root.parent().unwrap().join("ext-agents");
    fs::create_dir_all(&ext_dir).unwrap();
    let copilot_file = ext_dir.join("ui-architect.agent.md");
    fs::write(
        &copilot_file,
        "---\nname: ui-architect\ndescription: Frontend architecture specialist\n---\n\nDesign accessible component systems.\n",
    )
    .unwrap();
    let scanned = ops
        .dispatch(
            "scan",
            json!({ "path": ext_dir.to_string_lossy(), "kind": "subagent" }),
        )
        .unwrap();
    assert_eq!(scanned.as_array().unwrap().len(), 1);
    assert_eq!(scanned[0]["name"], "ui-architect");

    ops.dispatch(
        "import_asset",
        json!({
            "path": copilot_file.to_string_lossy(),
            "kind": "subagent",
            "slug": "ui-architect",
            "category": "core",
            "tags": ["前端"]
        }),
    )
    .unwrap();

    // 4. Assign both subagents across codex, claude, agy, gemini, opencode, copilot, workbuddy
    let ws0 = ops.dispatch("workspace", json!({})).unwrap();
    let prev = ws0["targets"][0]["direct_assignments"].clone();
    let both = json!(["subagent/security-auditor", "subagent/ui-architect"]);
    ops.dispatch(
        "assign",
        json!({
            "key": "global",
            "codex": both,
            "claude": both,
            "agy": both,
            "gemini": both,
            "opencode": both,
            "copilot": both,
            "workbuddy": both,
            "previous": prev
        }),
    )
    .unwrap();

    let ws1 = ops.dispatch("workspace", json!({})).unwrap();
    let plan = ws1["plan"].as_array().unwrap();
    assert_eq!(plan.len(), 14);
    assert!(plan.iter().all(|r| r["action"] == "create"));
    let keys: Vec<String> = plan
        .iter()
        .map(|r| r["key"].as_str().unwrap().to_string())
        .collect();
    let rev = ws1["revision"].as_str().unwrap();

    let applied = ops
        .dispatch("apply", json!({ "revision": rev, "keys": keys }))
        .unwrap();
    assert_eq!(applied["applied"], 14);
    assert_eq!(applied["failed"], 0);

    // Verify per-tool native files & Antigravity auto-managed plugin.json
    assert!(home.join(".codex/agents/security-auditor.toml").is_file());
    assert!(home.join(".claude/agents/security-auditor.md").is_file());
    assert!(home.join(".gemini/agents/security-auditor.md").is_file());
    assert!(home
        .join(".config/opencode/agents/security-auditor.md")
        .is_file());
    assert!(home
        .join(".copilot/agents/ui-architect.agent.md")
        .is_file());
    assert!(home.join(".workbuddy/agents/ui-architect.md").is_file());

    let agy_plugin_dir = home.join(".gemini/config/plugins/localskillhub-agents");
    assert!(agy_plugin_dir.join("plugin.json").is_file());
    assert!(agy_plugin_dir
        .join("agents/security-auditor.md")
        .is_file());

    // 5. Removing all `agy` subagent assignments cleans up `localskillhub-agents/plugin.json`
    let ws2 = ops.dispatch("workspace", json!({})).unwrap();
    let prev2 = ws2["targets"][0]["direct_assignments"].clone();
    ops.dispatch(
        "assign",
        json!({
            "key": "global",
            "codex": both,
            "claude": both,
            "agy": [],
            "gemini": both,
            "opencode": both,
            "copilot": both,
            "workbuddy": both,
            "previous": prev2
        }),
    )
    .unwrap();
    let ws3 = ops.dispatch("workspace", json!({})).unwrap();
    let rm_keys: Vec<String> = ws3["plan"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["action"] == "remove")
        .map(|r| r["key"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(rm_keys.len(), 2);
    let rev3 = ws3["revision"].as_str().unwrap();
    ops.dispatch("apply", json!({ "revision": rev3, "keys": rm_keys }))
        .unwrap();
    assert!(!agy_plugin_dir.join("plugin.json").exists());
}
