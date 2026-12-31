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

#[test]
fn claude_installed_plugins_json_and_cache_fallback_preserve_name_end_to_end() {
    let (_tmp, ops, root, home) = setup_workspace();

    let claude_plugins = home.join(".claude/plugins");
    // Seed internal runtime/marketplace directories that must NOT be scanned as plugins
    fs::create_dir_all(claude_plugins.join("data/superpowers-state")).unwrap();
    fs::write(
        claude_plugins.join("data/superpowers-state/state.json"),
        r#"{"active":true}"#,
    )
    .unwrap();
    fs::create_dir_all(claude_plugins.join("marketplaces/claude-plugins-official")).unwrap();
    fs::write(
        claude_plugins.join("marketplaces/claude-plugins-official/index.json"),
        r#"{}"#,
    )
    .unwrap();

    // Multi-manifest plugin installed under Claude cache/<marketplace>/<plugin>/<version>
    let sp_v7 = claude_plugins.join("cache/claude-plugins-official/superpowers/7.0.0");
    fs::create_dir_all(sp_v7.join(".claude-plugin")).unwrap();
    fs::create_dir_all(sp_v7.join(".codex-plugin")).unwrap();
    fs::write(
        sp_v7.join(".claude-plugin/plugin.json"),
        r#"{"name":"superpowers","description":"Claude superpowers workflow"}"#,
    )
    .unwrap();
    fs::write(
        sp_v7.join(".codex-plugin/plugin.json"),
        r#"{"name":"superpowers","description":"Codex superpowers workflow"}"#,
    )
    .unwrap();
    fs::write(
        sp_v7.join("plugin.json"),
        r#"{"name":"superpowers","description":"Agy superpowers workflow"}"#,
    )
    .unwrap();

    // Single-object legacy entry without `scope`
    let leg_v1 = claude_plugins.join("cache/community/legacy-kit/1.2.3");
    fs::create_dir_all(leg_v1.join(".claude-plugin")).unwrap();
    fs::write(
        leg_v1.join(".claude-plugin/plugin.json"),
        r#"{"description":"Legacy single-object format"}"#,
    )
    .unwrap();

    // Project-scoped plugins for `my-app` and `other-app`
    let proj_dir = home.join("projects/my-app");
    let other_proj_dir = home.join("projects/other-app");
    fs::create_dir_all(&proj_dir).unwrap();
    fs::create_dir_all(&other_proj_dir).unwrap();

    let proj_linter = claude_plugins.join("cache/claude-plugins-official/proj-linter/2.1.0");
    fs::create_dir_all(proj_linter.join(".claude-plugin")).unwrap();
    fs::write(
        proj_linter.join(".claude-plugin/plugin.json"),
        r#"{"name":"proj-linter","description":"Project-scoped Claude linter"}"#,
    )
    .unwrap();

    let other_tool = claude_plugins.join("cache/claude-plugins-official/other-tool/1.0.0");
    fs::create_dir_all(other_tool.join(".claude-plugin")).unwrap();
    fs::write(
        other_tool.join(".claude-plugin/plugin.json"),
        r#"{"name":"other-tool","description":"Other project plugin"}"#,
    )
    .unwrap();

    let installed_json = json!({
        "version": 2,
        "plugins": {
            "superpowers@claude-plugins-official": [
                {
                    "scope": "user",
                    "installPath": sp_v7.to_string_lossy()
                }
            ],
            "legacy-kit@community": {
                "installPath": leg_v1.to_string_lossy()
            },
            "proj-linter@claude-plugins-official": [
                {
                    "scope": "project",
                    "projectPath": proj_dir.to_string_lossy(),
                    "installPath": proj_linter.to_string_lossy()
                }
            ],
            "other-tool@claude-plugins-official": [
                {
                    "scope": "local",
                    "projectPath": other_proj_dir.to_string_lossy(),
                    "installPath": other_tool.to_string_lossy()
                }
            ]
        }
    });
    fs::write(
        claude_plugins.join("installed_plugins.json"),
        serde_json::to_string_pretty(&installed_json).unwrap(),
    )
    .unwrap();

    // 1. Global scan finds `superpowers` and `legacy-kit` (NOT `7.0.0`, `1.2.3`, `data`, `proj-linter`, or `other-tool`)
    let global_scan = ops
        .dispatch("plugin_scan", json!({ "target_id": "global" }))
        .unwrap();
    let global_items = global_scan["items"].as_array().unwrap();
    let global_names: Vec<&str> = global_items
        .iter()
        .map(|i| i["name"].as_str().unwrap())
        .collect();
    assert!(global_names.contains(&"superpowers"), "got: {global_names:?}");
    assert!(global_names.contains(&"legacy-kit"), "got: {global_names:?}");
    assert_eq!(global_items.len(), 2, "got: {global_items:?}");

    let sp_cand = global_items
        .iter()
        .find(|i| i["name"] == "superpowers")
        .unwrap();
    assert_eq!(sp_cand["suggested_slug"], "superpowers");
    assert_eq!(sp_cand["format"], "claude");
    assert_eq!(sp_cand["description"], "Claude superpowers workflow");
    assert_eq!(sp_cand["already_managed"], false);

    // 2. Import `.../superpowers/7.0.0` WITHOUT explicit `name` or `slug` -> must preserve `"superpowers"`!
    let imported_sp = ops
        .dispatch(
            "plugin_import",
            json!({
                "path": sp_v7.to_string_lossy(),
                "source_tool": "claude",
                "assign_target": "global"
            }),
        )
        .unwrap();
    assert_eq!(imported_sp["slug"], "superpowers");
    assert_eq!(imported_sp["name"], "superpowers");
    assert_eq!(imported_sp["format"], "claude");
    assert!(
        root.join("library/plugin/superpowers/payload/superpowers/.claude-plugin/plugin.json")
            .is_file()
    );

    // Re-scanning marks `superpowers` as already_managed
    let global_scan_after = ops
        .dispatch("plugin_scan", json!({ "target_id": "global" }))
        .unwrap();
    let sp_after = global_scan_after["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["name"] == "superpowers")
        .unwrap();
    assert_eq!(sp_after["already_managed"], true);

    // 3. Project scan matches `proj-linter` from global installed_plugins.json + project-local installed_plugins.json
    ops.dispatch(
        "project_create",
        json!({
            "id": "my-app",
            "name": "My App",
            "path": proj_dir.to_string_lossy()
        }),
    )
    .unwrap();
    let proj_local_cache =
        proj_dir.join(".claude/plugins/cache/team-mkt/local-helper/0.3.0");
    fs::create_dir_all(proj_local_cache.join(".claude-plugin")).unwrap();
    fs::write(
        proj_local_cache.join(".claude-plugin/plugin.json"),
        r#"{"name":"local-helper","description":"Project local helper"}"#,
    )
    .unwrap();
    fs::write(
        proj_dir.join(".claude/plugins/installed_plugins.json"),
        serde_json::to_string_pretty(&json!({
            "version": 2,
            "plugins": {
                "local-helper@team-mkt": [
                    {
                        "scope": "local",
                        "installPath": proj_local_cache.to_string_lossy()
                    }
                ]
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let proj_scan = ops
        .dispatch("plugin_scan", json!({ "target_id": "my-app" }))
        .unwrap();
    let proj_names: Vec<&str> = proj_scan["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["name"].as_str().unwrap())
        .collect();
    assert_eq!(proj_names.len(), 2, "got: {proj_names:?}");
    assert!(proj_names.contains(&"proj-linter"));
    assert!(proj_names.contains(&"local-helper"));

    // Import with explicit `name` parameter
    let imported_linter = ops
        .dispatch(
            "plugin_import",
            json!({
                "path": proj_linter.to_string_lossy(),
                "name": "proj-linter",
                "slug": "proj-linter",
                "source_tool": "claude",
                "assign_target": "my-app"
            }),
        )
        .unwrap();
    assert_eq!(imported_linter["name"], "proj-linter");

    // 4. Fallback when `installed_plugins.json` is absent: scan `cache/<marketplace>/<plugin>/<latest_semver>`
    fs::remove_file(claude_plugins.join("installed_plugins.json")).unwrap();
    let fb_old = claude_plugins.join("cache/claude-plugins-official/fallback-kit/0.9.0");
    let fb_new = claude_plugins.join("cache/claude-plugins-official/fallback-kit/1.10.0");
    fs::create_dir_all(fb_old.join(".claude-plugin")).unwrap();
    fs::create_dir_all(fb_new.join(".claude-plugin")).unwrap();
    fs::write(
        fb_old.join(".claude-plugin/plugin.json"),
        r#"{"name":"fallback-kit","description":"Old 0.9.0"}"#,
    )
    .unwrap();
    fs::write(
        fb_new.join(".claude-plugin/plugin.json"),
        r#"{"name":"fallback-kit","description":"Latest 1.10.0"}"#,
    )
    .unwrap();

    let fb_scan = ops
        .dispatch("plugin_scan", json!({ "target_id": "global" }))
        .unwrap();
    let fb_item = fb_scan["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["name"] == "fallback-kit")
        .unwrap();
    assert_eq!(fb_item["description"], "Latest 1.10.0");
    assert!(fb_item["path"].as_str().unwrap().ends_with("1.10.0"));

    // 5. Custom-path scan directly on versioned cache dir infers `"fallback-kit"` (never `"1.10.0"`),
    //    and error paths reject hub-internal paths & secret-only empty directories cleanly.
    let custom_scan = ops
        .dispatch(
            "plugin_scan",
            json!({
                "target_id": "global",
                "path": fb_new.to_string_lossy()
            }),
        )
        .unwrap();
    assert_eq!(custom_scan["items"][0]["name"], "fallback-kit");

    assert!(ops
        .dispatch(
            "plugin_import",
            json!({
                "path": root.join("library/plugin/superpowers").to_string_lossy()
            }),
        )
        .is_err());

    let secrets_only = home.join("secrets-only-plugin");
    fs::create_dir_all(secrets_only.join(".git")).unwrap();
    fs::write(secrets_only.join(".env"), "SECRET=1").unwrap();
    fs::write(secrets_only.join("id_rsa.pem"), "PRIVATE").unwrap();
    assert!(ops
        .dispatch(
            "plugin_import",
            json!({
                "path": secrets_only.to_string_lossy(),
                "slug": "secrets-only"
            }),
        )
        .is_err());
    assert!(!root.join("library/plugin/secrets-only").exists());
}

#[test]
fn codex_cache_scan_format_create_marketplaces_dedup_and_exclusion() {
    let (_tmp, ops, root, home) = setup_workspace();

    let codex_cache = home.join(".codex/plugins/cache");

    // Built-in runtime & hidden marketplaces MUST be excluded
    for excluded in ["openai-bundled", "openai-primary-runtime", ".hidden-mkt"] {
        let p = codex_cache.join(excluded).join("internal-tool/1.0.0/.codex-plugin");
        fs::create_dir_all(&p).unwrap();
        fs::write(
            p.join("plugin.json"),
            r#"{"name":"internal-tool","description":"Should never appear"}"#,
        )
        .unwrap();
    }

    // `linear` present in both `openai-curated` (older) and `openai-curated-remote` (newer mtime)
    let curated_old = codex_cache.join("openai-curated/linear/0.5.0");
    let curated_mid = codex_cache.join("openai-curated/linear/0.6.0");
    fs::create_dir_all(curated_old.join(".codex-plugin")).unwrap();
    fs::create_dir_all(curated_mid.join(".codex-plugin")).unwrap();
    fs::write(
        codex_cache.join("openai-curated/linear/.codex-remote-plugin-install.json"),
        r#"{"installed":true}"#,
    )
    .unwrap();
    fs::write(
        curated_old.join(".codex-plugin/plugin.json"),
        r#"{"name":"linear","interface":{"shortDescription":"Linear 0.5.0"}}"#,
    )
    .unwrap();
    fs::write(
        curated_mid.join(".codex-plugin/plugin.json"),
        r#"{"name":"linear","interface":{"shortDescription":"Linear 0.6.0 curated"}}"#,
    )
    .unwrap();

    let remote_newest = codex_cache.join("openai-curated-remote/linear/0.6.0");
    fs::create_dir_all(remote_newest.join(".codex-plugin")).unwrap();
    fs::write(
        remote_newest.join(".codex-plugin/plugin.json"),
        r#"{"name":"linear","interface":{"shortDescription":"Linear remote newest"}}"#,
    )
    .unwrap();
    // Explicitly bump directory/file timestamps so `remote_newest` is strictly newer than `curated_mid`
    if let Ok(f) = fs::File::open(&curated_mid) {
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(120);
        let _ = f.set_modified(past);
    }
    if let Ok(f) = fs::File::open(&remote_newest) {
        let future = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        let _ = f.set_modified(future);
    }

    // Multi-manifest plugin under git commit SHA directory (`3fdeeb49`)
    let sha_dir = codex_cache.join("community/git-workflow/3fdeeb49");
    fs::create_dir_all(sha_dir.join(".claude-plugin")).unwrap();
    fs::create_dir_all(sha_dir.join(".codex-plugin")).unwrap();
    fs::write(
        sha_dir.join(".claude-plugin/plugin.json"),
        r#"{"name":"git-workflow","description":"Claude variant"}"#,
    )
    .unwrap();
    fs::write(
        sha_dir.join(".codex-plugin/plugin.json"),
        r#"{"name":"git-workflow","interface":{"displayName":"Codex Git Workflow"}}"#,
    )
    .unwrap();

    let scanned = ops
        .dispatch("plugin_scan", json!({ "target_id": "global" }))
        .unwrap();
    let items = scanned["items"].as_array().unwrap();
    assert_eq!(items.len(), 2, "got: {items:?}");

    let linear = items.iter().find(|i| i["name"] == "linear").unwrap();
    assert_eq!(linear["suggested_slug"], "linear");
    assert_eq!(linear["format"], "codex");
    assert_eq!(linear["description"], "Linear remote newest");
    assert!(linear["path"]
        .as_str()
        .unwrap()
        .contains("openai-curated-remote"));

    let git_wf = items.iter().find(|i| i["name"] == "git-workflow").unwrap();
    assert_eq!(git_wf["suggested_slug"], "git-workflow");
    assert_eq!(git_wf["format"], "codex");
    assert_eq!(git_wf["description"], "Codex Git Workflow");

    // Import SHA-versioned Codex cache plugin without explicit `name` -> preserves `git-workflow`
    let imported = ops
        .dispatch(
            "plugin_import",
            json!({
                "path": sha_dir.to_string_lossy(),
                "source_tool": "codex",
                "assign_target": "global"
            }),
        )
        .unwrap();
    assert_eq!(imported["name"], "git-workflow");
    assert_eq!(imported["slug"], "git-workflow");
    assert_eq!(imported["format"], "codex");

    // Create a brand-new `codex` format plugin template
    let created = ops
        .dispatch(
            "plugin_create",
            json!({
                "slug": "codex-starter",
                "format": "codex",
                "description": "First-class Codex plugin"
            }),
        )
        .unwrap();
    assert_eq!(created["format"], "codex");
    assert!(root
        .join("library/plugin/codex-starter/payload/codex-starter/.codex-plugin/plugin.json")
        .is_file());
}

#[cfg(unix)]
#[test]
fn antigravity_symlinks_dev_linked_git_cargo_secrets_jsonc_and_opencode_singular() {
    use std::os::unix::fs::symlink;

    let (tmp, ops, root, home) = setup_workspace();

    // 1. Seed LocalSkillHub internal Antigravity agent wrappers -> MUST be skipped
    let agy_primary = home.join(".gemini/config/plugins");
    for internal in ["localskillhub-agents", "localskillhub-agents-canary"] {
        fs::create_dir_all(agy_primary.join(internal)).unwrap();
        fs::write(
            agy_primary.join(internal).join("plugin.json"),
            r#"{"name":"internal"}"#,
        )
        .unwrap();
    }

    // 2. External git-cloned + Rust-backed plugin repo with JSONC manifest, secrets, `.git`, and Cargo `target/`
    let ext_repo = tmp.path().join("external-repos/agy-leader-src");
    fs::create_dir_all(ext_repo.join(".git/objects")).unwrap();
    fs::write(ext_repo.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::write(
        ext_repo.join("plugin.json"),
        r#"{
          // Antigravity JSONC manifest with comments & trailing commas
          "name": "agy-leader",
          /* Block comment with URL-like token https://example.com//not-a-comment */
          "description": "JSONC dev-linked leader // v2",
          "tags": ["leader", "rust",],
        }"#,
    )
    .unwrap();
    // Secret/blocked files that must NEVER block discovery or leak into library/plugin
    fs::write(ext_repo.join(".env"), "OPENAI_API_KEY=sk-secret").unwrap();
    fs::write(ext_repo.join(".env.local"), "TOKEN=secret").unwrap();
    fs::write(ext_repo.join("secrets.json"), r#"{"key":"secret"}"#).unwrap();
    fs::write(ext_repo.join("cert.pem"), "dummy-pem-fixture").unwrap();
    // Safe template `.env.example` SHOULD be preserved
    fs::write(ext_repo.join(".env.example"), "OPENAI_API_KEY=").unwrap();

    fs::create_dir_all(ext_repo.join("skills/leader")).unwrap();
    fs::write(ext_repo.join("skills/leader/SKILL.md"), sample_skill("leader")).unwrap();

    // Rust crate with `Cargo.toml` + huge `target/` build cache (must skip `target/`!)
    fs::create_dir_all(ext_repo.join("crates/core/src")).unwrap();
    fs::create_dir_all(ext_repo.join("crates/core/target/debug")).unwrap();
    fs::write(
        ext_repo.join("crates/core/Cargo.toml"),
        "[package]\nname = \"core\"\nversion = \"0.1.0\"\n",
    )
    .unwrap();
    fs::write(ext_repo.join("crates/core/src/lib.rs"), "pub fn run() {}\n").unwrap();
    fs::write(
        ext_repo.join("crates/core/target/debug/libcore.rlib"),
        vec![0u8; 1024],
    )
    .unwrap();

    // A directory named `target` whose parent has NO `Cargo.toml` MUST be kept
    fs::create_dir_all(ext_repo.join("docs/target")).unwrap();
    fs::write(ext_repo.join("docs/target/guide.md"), "# Deployment target\n").unwrap();

    // Dev-link `~/.gemini/config/plugins/agy-leader` via child symlinks + cycle + broken link + hub link
    let dev_linked = agy_primary.join("agy-leader");
    fs::create_dir_all(dev_linked.join("cycle_box")).unwrap();
    fs::write(
        dev_linked.join(".agy-leader-dev-link.json"),
        r#"{"source":"external"}"#,
    )
    .unwrap();
    for entry_name in [
        "plugin.json",
        "skills",
        "crates",
        "docs",
        ".git",
        ".env",
        ".env.example",
    ] {
        symlink(ext_repo.join(entry_name), dev_linked.join(entry_name)).unwrap();
    }
    symlink(
        tmp.path().join("does-not-exist-anywhere"),
        dev_linked.join("broken_symlink"),
    )
    .unwrap();
    symlink(&ext_repo, dev_linked.join("cycle_box/loop_back")).unwrap();
    symlink(root.join("library"), dev_linked.join("hub_escape")).unwrap();

    // 3. Top-level symlinked plugin inside secondary Antigravity global dir (`~/.gemini/antigravity-cli/plugins`)
    let ext_simple = tmp.path().join("external-repos/cli-companion-v1");
    fs::create_dir_all(ext_simple.join(".antigravity-plugin")).unwrap();
    fs::write(
        ext_simple.join(".antigravity-plugin/plugin.json"),
        r#"{"name":"cli-companion","displayName":"CLI Companion Bundle",}"#,
    )
    .unwrap();
    let agy_cli_plugins = home.join(".gemini/antigravity-cli/plugins");
    fs::create_dir_all(&agy_cli_plugins).unwrap();
    symlink(&ext_simple, agy_cli_plugins.join("cli-companion")).unwrap();
    // Also a symlink pointing inside `hub.root` must be skipped!
    fs::create_dir_all(root.join("library/plugin")).unwrap();
    symlink(
        root.join("library"),
        agy_cli_plugins.join("managed-inside-hub"),
    )
    .unwrap();

    // 4. OpenCode singular `plugin/` directory in global (`~/.config/opencode/plugin`)
    let opencode_singular = home.join(".config/opencode/plugin");
    fs::create_dir_all(&opencode_singular).unwrap();
    fs::write(
        opencode_singular.join("audit-hook.js"),
        "// OpenCode singular plugin\nexport default {}\n",
    )
    .unwrap();

    // Scan global
    let scanned = ops
        .dispatch("plugin_scan", json!({ "target_id": "global" }))
        .unwrap();
    let items = scanned["items"].as_array().unwrap();
    let names: Vec<&str> = items.iter().map(|i| i["name"].as_str().unwrap()).collect();
    assert!(names.contains(&"agy-leader"), "got: {names:?}");
    assert!(names.contains(&"cli-companion"), "got: {names:?}");
    assert!(names.contains(&"audit-hook.js"), "got: {names:?}");
    assert!(!names.iter().any(|n| n.starts_with("localskillhub-agents")));
    assert!(!names.contains(&"managed-inside-hub"));
    assert_eq!(items.len(), 3, "got: {items:?}");

    let leader_cand = items.iter().find(|i| i["name"] == "agy-leader").unwrap();
    assert_eq!(leader_cand["format"], "agy");
    assert_eq!(leader_cand["description"], "JSONC dev-linked leader // v2");

    let companion_cand = items
        .iter()
        .find(|i| i["name"] == "cli-companion")
        .unwrap();
    assert_eq!(companion_cand["format"], "agy");
    assert_eq!(companion_cand["description"], "CLI Companion Bundle");

    // Import dev-linked `agy-leader` and top-level symlinked `cli-companion`
    let imported_leader = ops
        .dispatch(
            "plugin_import",
            json!({
                "path": dev_linked.to_string_lossy(),
                "name": "agy-leader",
                "slug": "agy-leader",
                "source_tool": "agy"
            }),
        )
        .unwrap();
    assert_eq!(imported_leader["slug"], "agy-leader");

    let payload_dir = root.join("library/plugin/agy-leader/payload/agy-leader");
    assert!(payload_dir.join("plugin.json").is_file());
    assert!(!catalog::is_link(&payload_dir.join("plugin.json")));
    assert!(payload_dir.join("skills/leader/SKILL.md").is_file());
    assert!(payload_dir.join("crates/core/Cargo.toml").is_file());
    assert!(payload_dir.join("crates/core/src/lib.rs").is_file());
    assert!(payload_dir.join("docs/target/guide.md").is_file());
    assert!(payload_dir.join(".env.example").is_file());
    // Must NEVER copy Cargo `target/`, `.git`, `.agy-leader-dev-link.json`, secrets, or hub escape symlinks!
    assert!(!payload_dir.join("crates/core/target").exists());
    assert!(!payload_dir.join(".git").exists());
    assert!(!payload_dir.join(".agy-leader-dev-link.json").exists());
    assert!(!payload_dir.join(".env").exists());
    assert!(!payload_dir.join(".env.local").exists());
    assert!(!payload_dir.join("secrets.json").exists());
    assert!(!payload_dir.join("cert.pem").exists());
    assert!(!payload_dir.join("hub_escape").exists());
    assert!(!payload_dir.join("broken_symlink").exists());

    let imported_companion = ops
        .dispatch(
            "plugin_import",
            json!({
                "path": agy_cli_plugins.join("cli-companion").to_string_lossy(),
                "source_tool": "agy"
            }),
        )
        .unwrap();
    assert_eq!(imported_companion["name"], "cli-companion");

    // 5. Project-level Antigravity (`_agents/plugins`, `.agent/plugins`, `_agent/plugins`) & OpenCode `.opencode/plugin` + dedup
    let proj_dir = home.join("projects/agy-proj");
    fs::create_dir_all(proj_dir.join("_agents/plugins/p-under-agents")).unwrap();
    fs::write(
        proj_dir.join("_agents/plugins/p-under-agents/plugin.json"),
        r#"{"name":"p-under-agents","description":"From _agents"}"#,
    )
    .unwrap();
    fs::create_dir_all(proj_dir.join(".agent/plugins/p-dot-agent")).unwrap();
    fs::write(
        proj_dir.join(".agent/plugins/p-dot-agent/plugin.json"),
        r#"{"name":"p-dot-agent","description":"From .agent"}"#,
    )
    .unwrap();
    // Overlapping symlink in `_agent/plugins` pointing to `.agent/plugins/p-dot-agent` -> must deduplicate!
    fs::create_dir_all(proj_dir.join("_agent/plugins")).unwrap();
    symlink(
        proj_dir.join(".agent/plugins/p-dot-agent"),
        proj_dir.join("_agent/plugins/p-dot-agent"),
    )
    .unwrap();
    fs::create_dir_all(proj_dir.join(".opencode/plugin")).unwrap();
    fs::write(
        proj_dir.join(".opencode/plugin/proj-singular.js"),
        "// Project singular opencode\nexport default {}\n",
    )
    .unwrap();

    ops.dispatch(
        "project_create",
        json!({
            "id": "agy-proj",
            "name": "Agy Project",
            "path": proj_dir.to_string_lossy()
        }),
    )
    .unwrap();

    let proj_scan = ops
        .dispatch("plugin_scan", json!({ "target_id": "agy-proj" }))
        .unwrap();
    let proj_items = proj_scan["items"].as_array().unwrap();
    let proj_names: Vec<&str> = proj_items
        .iter()
        .map(|i| i["name"].as_str().unwrap())
        .collect();
    assert_eq!(proj_items.len(), 3, "got: {proj_items:?}");
    assert!(proj_names.contains(&"p-under-agents"));
    assert!(proj_names.contains(&"p-dot-agent"));
    assert!(proj_names.contains(&"proj-singular.js"));
}

#[test]
fn antigravity_marketplace_cache_deleted_sync_filter_plugins_json_inherits_and_import_version_name() {
    let (tmp, ops, root, home) = setup_workspace();

    let agy_home = home.join(".gemini/config");
    fs::create_dir_all(&agy_home).unwrap();

    // 1. Seed `remote_plugin_sync_state.json` marking `removed-kit` as `deleted: true`
    fs::write(
        agy_home.join("remote_plugin_sync_state.json"),
        serde_json::to_string_pretty(&json!({
            "plugins": {
                "Removed-Kit": { "deleted": true },
                "firebase-kit": { "deleted": false }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    // 2. Seed Antigravity marketplace caches across `antigravity`, `antigravity-cli`, `antigravity-ide`
    //    Layout: `<marketplaces_dir>/<publisher>/plugins/<plugin>/<version>/`
    let mkt_agy = home.join(".gemini/antigravity/cache/marketplaces");
    let mkt_ide = home.join(".gemini/antigravity-ide/cache/marketplaces");

    // Hidden publisher & deleted plugin MUST be skipped
    let hidden_pub_ver = mkt_agy.join(".hidden-pub/plugins/secret-agy/0.1.0");
    fs::create_dir_all(&hidden_pub_ver).unwrap();
    fs::write(
        hidden_pub_ver.join("plugin.json"),
        r#"{"name":"secret-agy","description":"Hidden publisher"}"#,
    )
    .unwrap();

    let deleted_ver = mkt_agy.join("google/plugins/removed-kit/1.4.0");
    fs::create_dir_all(&deleted_ver).unwrap();
    fs::write(
        deleted_ver.join("plugin.json"),
        r#"{"name":"removed-kit","description":"Should be filtered out by sync state"}"#,
    )
    .unwrap();

    // Multi-version + cross-variant/publisher deduplication + `.gemini-plugin/plugin.json` manifest
    let fb_v18 = mkt_agy.join("google/plugins/firebase-kit/0.0.18");
    let fb_v19_old = mkt_agy.join("google/plugins/firebase-kit/0.0.19");
    let fb_v19_ide = mkt_ide.join("firebase-team/plugins/Firebase-Kit/0.0.19");
    for (dir, desc) in [
        (&fb_v18, "Firebase 0.0.18"),
        (&fb_v19_old, "Firebase 0.0.19 older cache"),
        (&fb_v19_ide, "Firebase 0.0.19 IDE newest"),
    ] {
        fs::create_dir_all(dir.join(".gemini-plugin")).unwrap();
        fs::write(
            dir.join(".gemini-plugin/plugin.json"),
            serde_json::to_string(&json!({
                "name": "firebase-kit",
                "description": desc
            }))
            .unwrap(),
        )
        .unwrap();
    }
    if let Ok(f) = fs::File::open(&fb_v19_old) {
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(120);
        let _ = f.set_modified(past);
    }
    if let Ok(f) = fs::File::open(&fb_v19_ide) {
        let future = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        let _ = f.set_modified(future);
    }

    // 3. Extra global Antigravity directories: `~/.gemini/plugins` & `~/.agents/plugins`
    let gem_shared = home.join(".gemini/plugins/gemini-shared-agy");
    fs::create_dir_all(gem_shared.join(".gemini-plugin")).unwrap();
    fs::write(
        gem_shared.join(".gemini-plugin/plugin.json"),
        r#"{"name":"gemini-shared-agy","description":"From ~/.gemini/plugins"}"#,
    )
    .unwrap();

    let agents_shared = home.join(".agents/plugins/agents-shared-agy");
    fs::create_dir_all(&agents_shared).unwrap();
    fs::write(
        agents_shared.join("plugin.json"),
        r#"{"name":"agents-shared-agy","description":"From ~/.agents/plugins"}"#,
    )
    .unwrap();

    // 4. Declared global `<agy_home>/plugins.json` with `~/...` entry
    let tilde_declared = home.join("declared-global-agy/tilde-kit");
    fs::create_dir_all(&tilde_declared).unwrap();
    fs::write(
        tilde_declared.join("plugin.json"),
        r#"{"name":"tilde-kit","description":"Declared via global plugins.json"}"#,
    )
    .unwrap();
    fs::write(
        agy_home.join("plugins.json"),
        r#"{
          // Global Antigravity customization config (JSONC)
          "entries": [
            { "path": "~/declared-global-agy/tilde-kit", },
          ],
        }"#,
    )
    .unwrap();

    let global_scan = ops
        .dispatch("plugin_scan", json!({ "target_id": "global" }))
        .unwrap();
    let global_items = global_scan["items"].as_array().unwrap();
    let global_names: Vec<String> = global_items
        .iter()
        .map(|i| i["name"].as_str().unwrap().to_lowercase())
        .collect();
    assert!(global_names.contains(&"firebase-kit".to_string()), "got: {global_items:?}");
    assert!(global_names.contains(&"gemini-shared-agy".to_string()), "got: {global_items:?}");
    assert!(global_names.contains(&"agents-shared-agy".to_string()), "got: {global_items:?}");
    assert!(global_names.contains(&"tilde-kit".to_string()), "got: {global_items:?}");
    assert!(!global_names.contains(&"removed-kit".to_string()));
    assert!(!global_names.contains(&"secret-agy".to_string()));
    assert_eq!(global_items.len(), 4, "got: {global_items:?}");

    let fb_cand = global_items
        .iter()
        .find(|i| i["name"].as_str().unwrap().eq_ignore_ascii_case("firebase-kit"))
        .unwrap();
    assert_eq!(fb_cand["format"], "agy");
    assert_eq!(fb_cand["description"], "Firebase 0.0.19 IDE newest");
    assert!(fb_cand["path"].as_str().unwrap().contains("antigravity-ide"));

    // Import versioned Antigravity marketplace cache dir WITHOUT explicit `name` or `slug`
    // -> MUST infer `"Firebase-Kit"` / slug `"firebase-kit"` rather than `"0.0.19"`!
    let imported_fb = ops
        .dispatch(
            "plugin_import",
            json!({
                "path": fb_v19_ide.to_string_lossy(),
                "source_tool": "agy"
            }),
        )
        .unwrap();
    assert_eq!(imported_fb["slug"], "firebase-kit");
    assert!(imported_fb["name"]
        .as_str()
        .unwrap()
        .eq_ignore_ascii_case("firebase-kit"));
    assert_ne!(imported_fb["name"], "0.0.19");
    assert!(root
        .join("library/plugin/firebase-kit/meta.toml")
        .is_file());

    // 5. Project `.agents/plugins.json` with recursive `inherits` (including cycle guard),
    //    `entries` (direct manifest + parent dir), `include_only`, and `exclude`!
    let workspace_area = tmp.path().join("agy-config-suite");
    let base_team_dir = workspace_area.join("team-base");
    let proj_dir = workspace_area.join("my-service");
    fs::create_dir_all(base_team_dir.join("pool/inh-keep")).unwrap();
    fs::create_dir_all(base_team_dir.join("pool/inh-drop-unlisted")).unwrap();
    fs::create_dir_all(base_team_dir.join("pool/inh-excluded")).unwrap();
    for (sub, desc) in [
        ("inh-keep", "Inherited kept plugin"),
        ("inh-drop-unlisted", "Filtered by include_only"),
        ("inh-excluded", "Filtered by exclude"),
    ] {
        fs::write(
            base_team_dir.join("pool").join(sub).join("plugin.json"),
            serde_json::to_string(&json!({ "name": sub, "description": desc })).unwrap(),
        )
        .unwrap();
    }

    // Mutual cycle between `base_team_dir/plugins.json` and `proj_dir/.agents/plugins.json`
    // to prove `visited_configs` cycle guard terminates cleanly!
    fs::write(
        base_team_dir.join("plugins.json"),
        serde_json::to_string_pretty(&json!({
            "inherits": [
                { "path": "../my-service/.agents/plugins.json" }
            ],
            "entries": [
                { "path": "pool" }
            ]
        }))
        .unwrap(),
    )
    .unwrap();

    // Seed project local plugin directories & direct plugin entry
    fs::create_dir_all(proj_dir.join("direct-one")).unwrap();
    fs::write(
        proj_dir.join("direct-one/plugin.json"),
        r#"{"name":"direct-one","description":"Direct entry plugin"}"#,
    )
    .unwrap();
    fs::create_dir_all(proj_dir.join("direct-blocked")).unwrap();
    fs::write(
        proj_dir.join("direct-blocked/plugin.json"),
        r#"{"name":"direct-blocked","description":"Direct but excluded"}"#,
    )
    .unwrap();

    for sub in ["alpha", "beta", "gamma", "delta"] {
        let p = proj_dir.join("vendor-pack").join(sub);
        fs::create_dir_all(&p).unwrap();
        fs::write(
            p.join("plugin.json"),
            serde_json::to_string(&json!({ "name": sub, "description": format!("Pack {sub}") }))
                .unwrap(),
        )
        .unwrap();
    }

    fs::create_dir_all(proj_dir.join(".agents")).unwrap();
    fs::write(
        proj_dir.join(".agents/plugins.json"),
        r#"{
          // Project Antigravity plugins.json with relative paths resolved against `<proj>`
          "inherits": [
            {
              "path": "../team-base/plugins.json",
              "include_only": ["inh-keep", "inh-excluded"],
              "exclude": ["inh-excluded"],
            }
          ],
          "entries": [
            { "path": "direct-one" },
            { "path": "direct-blocked", "exclude": ["direct-blocked"] },
            {
              "path": "vendor-pack",
              "include_only": ["alpha", "vendor-pack/beta", "gamma", "delta"],
              "exclude": ["gamma", "vendor-pack/delta"],
            }
          ]
        }"#,
    )
    .unwrap();

    ops.dispatch(
        "project_create",
        json!({
            "id": "my-service",
            "name": "My Service",
            "path": proj_dir.to_string_lossy()
        }),
    )
    .unwrap();

    let proj_scan = ops
        .dispatch("plugin_scan", json!({ "target_id": "my-service" }))
        .unwrap();
    let proj_items = proj_scan["items"].as_array().unwrap();
    let proj_names: Vec<&str> = proj_items
        .iter()
        .map(|i| i["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        proj_names,
        vec!["inh-keep", "direct-one", "alpha", "beta"],
        "got: {proj_items:?}"
    );

    // Importing `inh-keep` (resolved from `../team-base/plugins.json`) succeeds cleanly without `..` path errors
    let inh_cand_path = proj_items[0]["path"].as_str().unwrap();
    let imported_inh = ops
        .dispatch(
            "plugin_import",
            json!({
                "path": inh_cand_path,
                "source_tool": "agy"
            }),
        )
        .unwrap();
    assert_eq!(imported_inh["slug"], "inh-keep");
}

#[test]
fn multi_tool_plugin_discovery_copilot_kimi_workbuddy_grok_pi_omp_opencode_order_and_project_root() {
    let (_tmp, ops, _root, home) = setup_workspace();

    // 1. Prioritize custom tool ordering: `workbuddy`, `kimi`, `copilot`, `grok`, `pi`, `opencode`
    ops.dispatch(
        "order_save",
        json!({
            "tools": ["workbuddy", "kimi", "copilot", "grok", "pi", "opencode"]
        }),
    )
    .unwrap();

    // 2. WorkBuddy / CodeBuddy (`workbuddy`): `~/.workbuddy/plugins` + `~/.codebuddy/plugins` + `cache/`
    let wb_direct = home.join(".workbuddy/plugins/wb-suite/.workbuddy-plugin");
    fs::create_dir_all(&wb_direct).unwrap();
    fs::write(
        wb_direct.join("plugin.json"),
        r#"{"name":"wb-suite","description":"WorkBuddy direct plugin"}"#,
    )
    .unwrap();

    let cb_direct = home.join(".codebuddy/plugins/cb-helper/.codebuddy-plugin");
    fs::create_dir_all(&cb_direct).unwrap();
    fs::write(
        cb_direct.join("plugin.json"),
        r#"{"name":"cb-helper","description":"CodeBuddy direct plugin"}"#,
    )
    .unwrap();

    let cb_cached = home.join(".codebuddy/plugins/cache/official/cb-market-tool/2.3.0/.codebuddy-plugin");
    fs::create_dir_all(&cb_cached).unwrap();
    fs::write(
        cb_cached.join("plugin.json"),
        r#"{"name":"cb-market-tool","description":"CodeBuddy cached marketplace plugin"}"#,
    )
    .unwrap();

    // 3. Kimi Code (`kimi`): `managed/`, `installed.json` external dir, `~/.kimi-code/plugins`, `kimi.plugin.json`
    let kimi_managed = home.join(".kimi/plugins/managed/kimi-runner");
    fs::create_dir_all(&kimi_managed).unwrap();
    fs::write(
        kimi_managed.join("kimi.plugin.json"),
        r#"{"name":"kimi-runner","description":"Kimi managed plugin"}"#,
    )
    .unwrap();

    let kimi_ext = home.join("external-kimi/kimi-ext-bridge");
    fs::create_dir_all(kimi_ext.join(".kimi-plugin")).unwrap();
    fs::write(
        kimi_ext.join(".kimi-plugin/plugin.json"),
        r#"{"name":"kimi-ext-bridge","description":"External Kimi installed.json plugin"}"#,
    )
    .unwrap();
    fs::write(
        home.join(".kimi/plugins/installed.json"),
        serde_json::to_string_pretty(&json!({
            "plugins": [
                { "name": "kimi-runner", "path": kimi_managed.to_string_lossy() },
                { "installPath": "~/external-kimi/kimi-ext-bridge" }
            ]
        }))
        .unwrap(),
    )
    .unwrap();

    let kimi_code_plg = home.join(".kimi-code/plugins/kimi-code-pack");
    fs::create_dir_all(&kimi_code_plg).unwrap();
    fs::write(
        kimi_code_plg.join("kimi.plugin.json"),
        r#"{"name":"kimi-code-pack","description":"From ~/.kimi-code/plugins"}"#,
    )
    .unwrap();

    // 4. GitHub Copilot CLI (`copilot`): skip `plugin-data`, scan `installed-plugins/_direct` & `<mkt>/<plugin>`
    fs::create_dir_all(home.join(".copilot/plugins/plugin-data/internal-cache")).unwrap();
    fs::write(
        home.join(".copilot/plugins/plugin-data/internal-cache/db.json"),
        r#"{"ok":true}"#,
    )
    .unwrap();

    let cop_direct = home.join(".copilot/installed-plugins/_direct/gh-src-9f81a2");
    fs::create_dir_all(&cop_direct).unwrap();
    fs::write(
        cop_direct.join("plugin.json"),
        r#"{"name":"copilot-pr-pilot","description":"Direct Copilot source plugin"}"#,
    )
    .unwrap();

    let cop_direct_raw = home.join(".copilot/installed-plugins/_direct/plain-direct-id");
    fs::create_dir_all(&cop_direct_raw).unwrap();
    fs::write(cop_direct_raw.join("README.md"), "# Plain direct\n").unwrap();

    let cop_mkt_flat = home.join(".copilot/installed-plugins/github/issue-triager");
    fs::create_dir_all(&cop_mkt_flat).unwrap();
    fs::write(
        cop_mkt_flat.join("plugin.json"),
        r#"{"name":"issue-triager","description":"Flat Copilot marketplace plugin"}"#,
    )
    .unwrap();

    let cop_mkt_v1 = home.join(".copilot/installed-plugins/github/sec-audit/1.0.0");
    let cop_mkt_v2 = home.join(".copilot/installed-plugins/github/sec-audit/1.5.0");
    fs::create_dir_all(&cop_mkt_v1).unwrap();
    fs::create_dir_all(&cop_mkt_v2).unwrap();
    fs::write(
        cop_mkt_v1.join("plugin.json"),
        r#"{"name":"sec-audit","description":"Copilot audit 1.0.0"}"#,
    )
    .unwrap();
    fs::write(
        cop_mkt_v2.join("plugin.json"),
        r#"{"name":"sec-audit","description":"Copilot audit 1.5.0"}"#,
    )
    .unwrap();

    // 5. Grok CLI (`grok`): `cache/` + `config.toml` `[plugins].paths` (direct manifest & parent dir)
    let grok_cached = home.join(".grok/plugins/cache/xai/grok-web/0.3.0");
    fs::create_dir_all(&grok_cached).unwrap();
    fs::write(
        grok_cached.join("plugin.json"),
        r#"{"name":"grok-web","description":"Grok cached plugin"}"#,
    )
    .unwrap();

    let grok_direct_cfg = home.join("grok-custom/grok-direct-one");
    fs::create_dir_all(&grok_direct_cfg).unwrap();
    fs::write(
        grok_direct_cfg.join("plugin.json"),
        r#"{"name":"grok-direct-one","description":"Grok config.toml direct path"}"#,
    )
    .unwrap();

    let grok_parent_child = home.join("grok-custom/pack/grok-pack-child");
    fs::create_dir_all(&grok_parent_child).unwrap();
    fs::write(
        grok_parent_child.join("plugin.json"),
        r#"{"name":"grok-pack-child","description":"Grok config.toml parent dir child"}"#,
    )
    .unwrap();

    fs::write(
        home.join(".grok/config.toml"),
        r#"[plugins]
paths = ["~/grok-custom/grok-direct-one", "~/grok-custom/pack"]
"#,
    )
    .unwrap();

    // 6. Pi (`~/.pi/extensions/<dir>/index.ts`) & OpenCode (`~/.config/opencode/plugins/<dir>/index.mjs`)
    let pi_dir_ext = home.join(".pi/extensions/pi-router-dir");
    fs::create_dir_all(&pi_dir_ext).unwrap();
    fs::write(
        pi_dir_ext.join("index.ts"),
        "// Pi directory router extension\nexport default function () {}\n",
    )
    .unwrap();

    let oc_dir_ext = home.join(".config/opencode/plugins/oc-tracer-dir");
    fs::create_dir_all(&oc_dir_ext).unwrap();
    fs::write(
        oc_dir_ext.join("index.mjs"),
        "/**\n * OpenCode directory mjs tracer\n */\nexport default {}\n",
    )
    .unwrap();

    // Scan global and verify tool ordering + full discovery
    let global_scan = ops
        .dispatch("plugin_scan", json!({ "target_id": "global" }))
        .unwrap();
    let items = global_scan["items"].as_array().unwrap();

    // Verify tool ordering follows `["workbuddy", "kimi", "copilot", "grok", "pi", "opencode"]`!
    let mut tool_seq: Vec<&str> = Vec::new();
    for item in items {
        let st = item["source_tool"].as_str().unwrap();
        if tool_seq.last().copied() != Some(st) {
            tool_seq.push(st);
        }
    }
    assert_eq!(
        tool_seq,
        vec!["workbuddy", "kimi", "copilot", "grok", "pi", "opencode"],
        "got items: {items:?}"
    );

    let find_by_name = |name: &str| -> &Value {
        items
            .iter()
            .find(|i| i["name"] == name)
            .unwrap_or_else(|| panic!("missing candidate {name} in {items:?}"))
    };

    // Assertions across WorkBuddy, Kimi, Copilot, Grok, Pi, OpenCode
    assert_eq!(find_by_name("wb-suite")["description"], "WorkBuddy direct plugin");
    assert_eq!(find_by_name("cb-helper")["description"], "CodeBuddy direct plugin");
    assert_eq!(
        find_by_name("cb-market-tool")["description"],
        "CodeBuddy cached marketplace plugin"
    );

    assert!(!items.iter().any(|i| i["name"] == "managed"));
    assert_eq!(find_by_name("kimi-runner")["description"], "Kimi managed plugin");
    assert_eq!(
        find_by_name("kimi-ext-bridge")["description"],
        "External Kimi installed.json plugin"
    );
    assert_eq!(
        find_by_name("kimi-code-pack")["description"],
        "From ~/.kimi-code/plugins"
    );

    assert!(!items.iter().any(|i| i["name"] == "plugin-data"));
    assert_eq!(
        find_by_name("copilot-pr-pilot")["description"],
        "Direct Copilot source plugin"
    );
    assert_eq!(find_by_name("plain-direct-id")["source_tool"], "copilot");
    assert_eq!(
        find_by_name("issue-triager")["description"],
        "Flat Copilot marketplace plugin"
    );
    assert_eq!(
        find_by_name("sec-audit")["description"],
        "Copilot audit 1.5.0"
    );

    assert_eq!(find_by_name("grok-web")["description"], "Grok cached plugin");
    assert_eq!(find_by_name("grok-direct-one")["source_tool"], "grok");
    assert_eq!(find_by_name("grok-pack-child")["source_tool"], "grok");

    let pi_cand = find_by_name("pi-router-dir");
    assert_eq!(pi_cand["payload_kind"], "dir");
    assert_eq!(pi_cand["format"], "pi");
    assert_eq!(pi_cand["description"], "Pi directory router extension");

    let oc_cand = find_by_name("oc-tracer-dir");
    assert_eq!(oc_cand["payload_kind"], "dir");
    assert_eq!(oc_cand["format"], "opencode");
    assert_eq!(oc_cand["description"], "OpenCode directory mjs tracer");

    // Importing Copilot `_direct/<source-id>` WITHOUT explicit `name` prefers manifest `"name"`!
    let imported_cop_direct = ops
        .dispatch(
            "plugin_import",
            json!({
                "path": cop_direct.to_string_lossy(),
                "source_tool": "copilot"
            }),
        )
        .unwrap();
    assert_eq!(imported_cop_direct["name"], "copilot-pr-pilot");
    assert_eq!(imported_cop_direct["slug"], "copilot-pr-pilot");

    // Importing Copilot versioned marketplace subdir WITHOUT explicit `name` preserves `<plugin>`!
    let imported_cop_ver = ops
        .dispatch(
            "plugin_import",
            json!({
                "path": cop_mkt_v2.to_string_lossy(),
                "source_tool": "copilot"
            }),
        )
        .unwrap();
    assert_eq!(imported_cop_ver["name"], "sec-audit");
    assert_eq!(imported_cop_ver["slug"], "sec-audit");

    // 7. Project scope: bound project-root plugin self-discovery + `.omp/agent/extensions` + `.workbuddy/plugins` + `.kimi-code/plugins`
    let self_plugin_proj = home.join("projects/codex-authoring-repo");
    fs::create_dir_all(self_plugin_proj.join(".codex-plugin")).unwrap();
    fs::write(
        self_plugin_proj.join(".codex-plugin/plugin.json"),
        r#"{"name":"authored-codex-kit","description":"Bound project root Codex plugin"}"#,
    )
    .unwrap();
    // Also add `.omp/agent/extensions/omp-dir`, `.workbuddy/plugins/proj-wb`, `.kimi-code/plugins/proj-kc`
    let omp_proj_ext = self_plugin_proj.join(".omp/agent/extensions/omp-agent-dir");
    fs::create_dir_all(&omp_proj_ext).unwrap();
    fs::write(omp_proj_ext.join("package.json"), r#"{"name":"omp-agent-dir"}"#).unwrap();
    fs::write(
        omp_proj_ext.join("index.ts"),
        "// OMP project agent dir extension\nexport default {}\n",
    )
    .unwrap();

    let wb_proj_plg = self_plugin_proj.join(".workbuddy/plugins/proj-wb-item/.workbuddy-plugin");
    fs::create_dir_all(&wb_proj_plg).unwrap();
    fs::write(
        wb_proj_plg.join("plugin.json"),
        r#"{"name":"proj-wb-item","description":"Project .workbuddy plugin"}"#,
    )
    .unwrap();

    let kc_proj_plg = self_plugin_proj.join(".kimi-code/plugins/proj-kc-item");
    fs::create_dir_all(&kc_proj_plg).unwrap();
    fs::write(
        kc_proj_plg.join("kimi.plugin.json"),
        r#"{"name":"proj-kc-item","description":"Project .kimi-code plugin"}"#,
    )
    .unwrap();

    ops.dispatch(
        "project_create",
        json!({
            "id": "codex-repo",
            "name": "Codex Authoring Repo",
            "path": self_plugin_proj.to_string_lossy()
        }),
    )
    .unwrap();

    let proj_scan = ops
        .dispatch("plugin_scan", json!({ "target_id": "codex-repo" }))
        .unwrap();
    let proj_items = proj_scan["items"].as_array().unwrap();
    assert_eq!(proj_items.len(), 4, "got: {proj_items:?}");

    let root_self = proj_items
        .iter()
        .find(|i| i["name"] == "authored-codex-kit")
        .unwrap();
    assert_eq!(root_self["source_tool"], "codex");
    assert_eq!(root_self["format"], "codex");
    assert_eq!(
        root_self["description"],
        "Bound project root Codex plugin"
    );

    let omp_item = proj_items
        .iter()
        .find(|i| i["name"] == "omp-agent-dir")
        .unwrap();
    assert_eq!(omp_item["source_tool"], "omp");
    assert_eq!(omp_item["format"], "pi");
    assert_eq!(omp_item["description"], "OMP project agent dir extension");

    // 8. A plain Node.js project with ONLY `package.json` MUST NOT trigger bound project-root plugin discovery!
    let plain_node_proj = home.join("projects/plain-webapp");
    fs::create_dir_all(&plain_node_proj).unwrap();
    fs::write(
        plain_node_proj.join("package.json"),
        r#"{"name":"plain-webapp","description":"Regular frontend app"}"#,
    )
    .unwrap();
    fs::write(plain_node_proj.join("index.ts"), "// App entry\n").unwrap();

    ops.dispatch(
        "project_create",
        json!({
            "id": "plain-webapp",
            "name": "Plain WebApp",
            "path": plain_node_proj.to_string_lossy()
        }),
    )
    .unwrap();

    let plain_scan = ops
        .dispatch("plugin_scan", json!({ "target_id": "plain-webapp" }))
        .unwrap();
    assert_eq!(
        plain_scan["items"].as_array().unwrap().len(),
        0,
        "plain package.json project must not self-discover as plugin: {plain_scan:?}"
    );
}

#[test]
fn project_skill_shared_links_and_unbound_project_edit_auto_apply() {
    let (_tmp, ops, _root, home) = setup_workspace();

    ops.dispatch(
        "asset_save",
        json!({
            "kind": "skill",
            "slug": "ui-kit",
            "content": sample_skill("ui-kit")
        }),
    )
    .unwrap();

    // (a) Bound project assigned across `.agents/skills` tools (codex, agy, gemini) + claude
    let proj_alpha = home.join("projects/app-alpha");
    fs::create_dir_all(&proj_alpha).unwrap();
    ops.dispatch(
        "project_create",
        json!({
            "id": "app-alpha",
            "name": "App Alpha",
            "path": proj_alpha.to_string_lossy()
        }),
    )
    .unwrap();

    let ws0 = ops.dispatch("workspace", json!({})).unwrap();
    let prev_alpha = ws0["targets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == "app-alpha")
        .unwrap()["direct_assignments"]
        .clone();

    ops.dispatch(
        "assign",
        json!({
            "key": "app-alpha",
            "codex": ["skill/ui-kit"],
            "agy": ["skill/ui-kit"],
            "gemini": ["skill/ui-kit"],
            "claude": ["skill/ui-kit"],
            "previous": prev_alpha
        }),
    )
    .unwrap();

    let ws1 = ops.dispatch("workspace", json!({})).unwrap();
    let alpha_rows: Vec<&Value> = ws1["plan"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["target_id"] == "app-alpha")
        .collect();
    // 1 shared `.agents/skills/ui-kit` row + 1 `.claude/skills/ui-kit` row = 2 rows
    assert_eq!(alpha_rows.len(), 2, "got: {alpha_rows:?}");
    assert!(alpha_rows.iter().all(|r| r["action"] == "create"));

    let shared_agents_row = alpha_rows
        .iter()
        .find(|r| r["destination"].as_str().unwrap().contains(".agents/skills"))
        .unwrap();
    let shared_tools: BTreeSet<&str> = shared_agents_row["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t.as_str().unwrap())
        .collect();
    assert_eq!(
        shared_tools,
        BTreeSet::from(["codex", "agy", "gemini"]),
        "got row: {shared_agents_row:?}"
    );

    let keys: Vec<String> = alpha_rows
        .iter()
        .map(|r| r["key"].as_str().unwrap().to_string())
        .collect();
    let rev1 = ws1["revision"].as_str().unwrap();
    let applied = ops
        .dispatch("apply", json!({ "revision": rev1, "keys": keys }))
        .unwrap();
    assert_eq!(applied["applied"], 2);
    assert_eq!(applied["failed"], 0);

    assert!(catalog::is_link(&proj_alpha.join(".agents/skills/ui-kit")));
    assert!(proj_alpha.join(".agents/skills/ui-kit/SKILL.md").is_file());
    assert!(catalog::is_link(&proj_alpha.join(".claude/skills/ui-kit")));
    assert!(proj_alpha.join(".claude/skills/ui-kit/SKILL.md").is_file());

    // (d) Unbound project (`path: null`) emits `unbound` (`destination == ""`) on `assign`,
    //     and binding path via `project_edit` auto-applies `<project>/.agents/skills/<name>` on disk.
    ops.dispatch(
        "project_create",
        json!({
            "id": "unbound-app",
            "name": "Unbound App",
            "path": null
        }),
    )
    .unwrap();

    let ws2 = ops.dispatch("workspace", json!({})).unwrap();
    let prev_unbound = ws2["targets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == "unbound-app")
        .unwrap()["direct_assignments"]
        .clone();

    ops.dispatch(
        "assign",
        json!({
            "key": "unbound-app",
            "codex": ["skill/ui-kit"],
            "agy": ["skill/ui-kit"],
            "claude": [],
            "previous": prev_unbound
        }),
    )
    .unwrap();

    let ws3 = ops.dispatch("workspace", json!({})).unwrap();
    let unbound_rows: Vec<&Value> = ws3["plan"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["target_id"] == "unbound-app")
        .collect();
    assert_eq!(unbound_rows.len(), 2, "got: {unbound_rows:?}");
    assert!(unbound_rows
        .iter()
        .all(|r| r["action"] == "unbound" && r["destination"] == ""));

    let proj_unbound = home.join("projects/unbound-app");
    fs::create_dir_all(&proj_unbound).unwrap();
    let edit_res = ops
        .dispatch(
            "project_edit",
            json!({
                "id": "unbound-app",
                "name": "Unbound App",
                "path": proj_unbound.to_string_lossy()
            }),
        )
        .unwrap();
    assert_eq!(edit_res["applied"], 1);
    assert!(catalog::is_link(&proj_unbound.join(".agents/skills/ui-kit")));
    assert!(proj_unbound.join(".agents/skills/ui-kit/SKILL.md").is_file());
}

#[test]
fn global_and_project_same_skill_and_subagent_materialize_explicitly() {
    let (_tmp, ops, _root, home) = setup_workspace();

    ops.dispatch(
        "asset_save",
        json!({
            "kind": "skill",
            "slug": "shared-x",
            "content": sample_skill("shared-x")
        }),
    )
    .unwrap();
    ops.dispatch(
        "asset_save",
        json!({
            "kind": "subagent",
            "slug": "helper-y",
            "content": sample_agent("helper-y")
        }),
    )
    .unwrap();

    let demo_dir = home.join("projects/demo");
    let demo_batch_dir = home.join("projects/demo-batch");
    fs::create_dir_all(&demo_dir).unwrap();
    fs::create_dir_all(&demo_batch_dir).unwrap();

    ops.dispatch(
        "project_create",
        json!({
            "id": "demo",
            "name": "Demo",
            "path": demo_dir.to_string_lossy()
        }),
    )
    .unwrap();
    ops.dispatch(
        "project_create",
        json!({
            "id": "demo-batch",
            "name": "Demo Batch",
            "path": demo_batch_dir.to_string_lossy()
        }),
    )
    .unwrap();

    let both = json!(["skill/shared-x", "subagent/helper-y"]);
    let ws0 = ops.dispatch("workspace", json!({})).unwrap();
    let target_prev = |tid: &str| -> Value {
        ws0["targets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == tid)
            .unwrap()["direct_assignments"]
            .clone()
    };

    // Assign same skill + subagent to global (`codex`, `agy`) WITHOUT applying global yet
    ops.dispatch(
        "assign",
        json!({
            "key": "global",
            "codex": both,
            "agy": both,
            "claude": [],
            "previous": target_prev("global")
        }),
    )
    .unwrap();

    // Also assign same skill + subagent to project `demo` (`codex`, `agy`) and `demo-batch` (`codex`, `agy`)
    ops.dispatch(
        "assign",
        json!({
            "key": "demo",
            "codex": both,
            "agy": both,
            "claude": [],
            "previous": target_prev("demo")
        }),
    )
    .unwrap();
    ops.dispatch(
        "assign",
        json!({
            "key": "demo-batch",
            "codex": both,
            "agy": both,
            "claude": [],
            "previous": target_prev("demo-batch")
        }),
    )
    .unwrap();

    let ws1 = ops.dispatch("workspace", json!({})).unwrap();
    let plan1 = ws1["plan"].as_array().unwrap();
    // Never emit `inherited` anywhere under Option A
    assert!(
        !plan1.iter().any(|r| r["action"] == "inherited"),
        "unexpected inherited rows in plan: {plan1:?}"
    );

    let demo_rows: Vec<&Value> = plan1.iter().filter(|r| r["target_id"] == "demo").collect();
    // 1 shared `.agents/skills/shared-x` + 1 `.codex/agents/helper-y.toml` + 1 `.agents/plugins/localskillhub-agents/agents/helper-y.md` = 3 create rows
    assert_eq!(demo_rows.len(), 3, "got: {demo_rows:?}");
    assert!(demo_rows.iter().all(|r| r["action"] == "create"));

    // 1. Apply ONLY `demo`'s plan rows while `global` is assigned in TOML but NOT applied yet!
    let demo_keys: Vec<String> = demo_rows
        .iter()
        .map(|r| r["key"].as_str().unwrap().to_string())
        .collect();
    let rev1 = ws1["revision"].as_str().unwrap();
    let applied_demo = ops
        .dispatch("apply", json!({ "revision": rev1, "keys": demo_keys }))
        .unwrap();
    assert_eq!(applied_demo["applied"], 3);
    assert_eq!(applied_demo["failed"], 0);

    // Project `demo` symlinks + Antigravity project plugin manifest exist on disk even before global is applied
    assert!(catalog::is_link(&demo_dir.join(".agents/skills/shared-x")));
    assert!(demo_dir.join(".agents/skills/shared-x/SKILL.md").is_file());
    assert!(catalog::is_link(
        &demo_dir.join(".codex/agents/helper-y.toml")
    ));
    assert!(catalog::is_link(
        &demo_dir.join(".agents/plugins/localskillhub-agents/agents/helper-y.md")
    ));
    let demo_agy_manifest: Value = serde_json::from_str(
        &fs::read_to_string(demo_dir.join(".agents/plugins/localskillhub-agents/plugin.json"))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(demo_agy_manifest["name"], "localskillhub-agents-demo");
    assert!(!home.join(".codex/skills/shared-x").exists());
    assert!(!home.join(".gemini/config/skills/shared-x").exists());

    // 2. Apply `global` + `demo-batch` together and verify both global AND project symlinks coexist cleanly
    let ws2 = ops.dispatch("workspace", json!({})).unwrap();
    let remaining_keys: Vec<String> = ws2["plan"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["action"] == "create")
        .map(|r| r["key"].as_str().unwrap().to_string())
        .collect();
    // 4 global rows + 3 demo-batch rows = 7 create rows
    assert_eq!(remaining_keys.len(), 7);
    let rev2 = ws2["revision"].as_str().unwrap();
    let applied_rest = ops
        .dispatch("apply", json!({ "revision": rev2, "keys": remaining_keys }))
        .unwrap();
    assert_eq!(applied_rest["applied"], 7);
    assert_eq!(applied_rest["failed"], 0);

    assert!(catalog::is_link(&home.join(".codex/skills/shared-x")));
    assert!(catalog::is_link(
        &home.join(".gemini/config/skills/shared-x")
    ));
    assert!(catalog::is_link(&home.join(".codex/agents/helper-y.toml")));
    assert!(catalog::is_link(
        &home.join(".gemini/config/plugins/localskillhub-agents/agents/helper-y.md")
    ));
    let global_agy_manifest: Value = serde_json::from_str(
        &fs::read_to_string(
            home.join(".gemini/config/plugins/localskillhub-agents/plugin.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(global_agy_manifest["name"], "localskillhub-agents");

    assert!(catalog::is_link(
        &demo_batch_dir.join(".agents/skills/shared-x")
    ));
    assert!(catalog::is_link(
        &demo_batch_dir.join(".codex/agents/helper-y.toml")
    ));
    assert!(catalog::is_link(
        &demo_batch_dir.join(".agents/plugins/localskillhub-agents/agents/helper-y.md")
    ));
    let batch_agy_manifest: Value = serde_json::from_str(
        &fs::read_to_string(
            demo_batch_dir.join(".agents/plugins/localskillhub-agents/plugin.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        batch_agy_manifest["name"],
        "localskillhub-agents-demo-batch"
    );

    let ws3 = ops.dispatch("workspace", json!({})).unwrap();
    assert!(ws3["plan"]
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["action"] == "keep"));

    // 3. Removing `demo`'s `agy` subagent cleans up `<demo>/.agents/plugins/localskillhub-agents/plugin.json`
    //    while keeping global's `localskillhub-agents/plugin.json` intact!
    let prev_demo3 = ws3["targets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == "demo")
        .unwrap()["direct_assignments"]
        .clone();
    ops.dispatch(
        "assign",
        json!({
            "key": "demo",
            "codex": both,
            "agy": ["skill/shared-x"],
            "claude": [],
            "previous": prev_demo3
        }),
    )
    .unwrap();
    let ws4 = ops.dispatch("workspace", json!({})).unwrap();
    let rm_keys: Vec<String> = ws4["plan"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["target_id"] == "demo" && r["action"] == "remove")
        .map(|r| r["key"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(rm_keys.len(), 1);
    let rev4 = ws4["revision"].as_str().unwrap();
    ops.dispatch("apply", json!({ "revision": rev4, "keys": rm_keys }))
        .unwrap();

    assert!(!demo_dir
        .join(".agents/plugins/localskillhub-agents/plugin.json")
        .exists());
    assert!(home
        .join(".gemini/config/plugins/localskillhub-agents/plugin.json")
        .is_file());
    assert!(catalog::is_link(
        &demo_dir.join(".agents/skills/shared-x")
    ));
}

#[test]
fn cross_asset_global_project_name_collision_and_physical_path_overlap_conflict() {
    let (_tmp, ops, root, home) = setup_workspace();

    // (c) Asset A (`skill/foo-a`) and different Asset B (`skill/foo-b`) both declare install name `foo`
    ops.dispatch(
        "asset_save",
        json!({
            "kind": "skill",
            "slug": "foo-a",
            "content": sample_skill("foo")
        }),
    )
    .unwrap();

    let foo_b_dir = root.join("library/skill/foo-b");
    fs::create_dir_all(foo_b_dir.join("foo")).unwrap();
    fs::write(foo_b_dir.join("foo/SKILL.md"), sample_skill("foo")).unwrap();
    fs::write(
        foo_b_dir.join("meta.toml"),
        "category = \"未分类\"\ntags = []\nimported_scope = \"\"\n",
    )
    .unwrap();

    let proj_dir = home.join("projects/collision-proj");
    fs::create_dir_all(&proj_dir).unwrap();
    ops.dispatch(
        "project_create",
        json!({
            "id": "collision-proj",
            "name": "Collision Proj",
            "path": proj_dir.to_string_lossy()
        }),
    )
    .unwrap();

    // Also create a skill for testing anomalous physical destination overlap (`project.path == home`)
    ops.dispatch(
        "asset_save",
        json!({
            "kind": "skill",
            "slug": "same-dest",
            "content": sample_skill("same-dest")
        }),
    )
    .unwrap();
    ops.dispatch(
        "project_create",
        json!({
            "id": "home-bound",
            "name": "Home Bound",
            "path": home.to_string_lossy()
        }),
    )
    .unwrap();

    let ws0 = ops.dispatch("workspace", json!({})).unwrap();
    let target_prev = |tid: &str| -> Value {
        ws0["targets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == tid)
            .unwrap()["direct_assignments"]
            .clone()
    };

    // Global assigns `skill/foo-a` (`codex`) and `skill/same-dest` (`claude` -> `<home>/.claude/skills/same-dest`)
    ops.dispatch(
        "assign",
        json!({
            "key": "global",
            "codex": ["skill/foo-a"],
            "claude": ["skill/same-dest"],
            "previous": target_prev("global")
        }),
    )
    .unwrap();

    // `collision-proj` assigns different asset `skill/foo-b` (same install name `foo`) on `codex` and shared-dir peer `agy`
    ops.dispatch(
        "assign",
        json!({
            "key": "collision-proj",
            "codex": ["skill/foo-b"],
            "agy": ["skill/foo-b"],
            "claude": [],
            "previous": target_prev("collision-proj")
        }),
    )
    .unwrap();

    // `home-bound` (bound to `home`) assigns `skill/same-dest` on `claude` -> physically `<home>/.claude/skills/same-dest`!
    ops.dispatch(
        "assign",
        json!({
            "key": "home-bound",
            "codex": [],
            "claude": ["skill/same-dest"],
            "previous": target_prev("home-bound")
        }),
    )
    .unwrap();

    let ws1 = ops.dispatch("workspace", json!({})).unwrap();
    let plan = ws1["plan"].as_array().unwrap();

    // Cross-asset global-vs-project name collision must emit `conflict`
    let collision_rows: Vec<&Value> = plan
        .iter()
        .filter(|r| r["target_id"] == "collision-proj")
        .collect();
    assert!(!collision_rows.is_empty());
    for row in &collision_rows {
        assert_eq!(row["action"], "conflict", "got row: {row:?}");
        assert_eq!(
            row["reason"],
            "项目分配与共享目录可见的全局分配使用同名的不同资源"
        );
    }

    // Physical destination overlap (`global` vs `home-bound` both at `<home>/.claude/skills/same-dest`)
    // MUST emit separate `conflict` rows and NEVER merge `global` and `home-bound` into one shared record!
    let overlap_rows: Vec<&Value> = plan
        .iter()
        .filter(|r| r["asset_id"] == "skill/same-dest")
        .collect();
    assert_eq!(
        overlap_rows.len(),
        2,
        "global and project rows must not merge when physical destination overlaps: {overlap_rows:?}"
    );
    let overlap_targets: BTreeSet<&str> = overlap_rows
        .iter()
        .map(|r| r["target_id"].as_str().unwrap())
        .collect();
    assert_eq!(overlap_targets, BTreeSet::from(["global", "home-bound"]));
    for row in &overlap_rows {
        assert_eq!(row["action"], "conflict", "got row: {row:?}");
        assert_eq!(row["reason"], "多个分配使用同一安装名称或目标路径");
    }
}

#[test]
fn coordinator_subagent_tools_projects_agy_spawners_and_sanitizes_codex_toml() {
    let (_tmp, ops, root, home) = setup_workspace();

    let orchestrator_toml = r#"name = "sogf-orchestrator"
description = "Level-2 wave coordinator"
subagent_tools = true
developer_instructions = """
Coordinate leaf specialists without nesting beyond depth 3.
"""
"#;
    ops.dispatch(
        "asset_save",
        json!({
            "kind": "subagent",
            "slug": "sogf-orchestrator",
            "category": "sogf",
            "content": orchestrator_toml
        }),
    )
    .unwrap();

    let detail = ops
        .dispatch(
            "asset_detail",
            json!({ "asset_id": "subagent/sogf-orchestrator" }),
        )
        .unwrap();
    assert_eq!(detail["rendered_formats"]["source_format"], "toml");
    assert_eq!(detail["rendered_formats"]["read_only"], false);
    assert_eq!(detail["rendered_formats"]["subagent_tools"], true);
    assert!(!detail["rendered_formats"]["formats"]["codex"]["content"]
        .as_str()
        .unwrap()
        .contains("subagent_tools"));

    let ws0 = ops.dispatch("workspace", json!({})).unwrap();
    let prev = ws0["targets"][0]["direct_assignments"].clone();
    let assigned = json!(["subagent/sogf-orchestrator"]);
    ops.dispatch(
        "assign",
        json!({
            "key": "global",
            "codex": assigned,
            "claude": [],
            "agy": assigned,
            "previous": prev
        }),
    )
    .unwrap();

    let ws1 = ops.dispatch("workspace", json!({})).unwrap();
    let keys: Vec<String> = ws1["plan"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["key"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(keys.len(), 2);
    let rev = ws1["revision"].as_str().unwrap();
    let applied = ops
        .dispatch("apply", json!({ "revision": rev, "keys": keys }))
        .unwrap();
    assert_eq!(applied["applied"], 2);
    assert_eq!(applied["failed"], 0);

    // Codex link targets `.local/rendered-agents/codex/` and strips `subagent_tools`
    let codex_dest = home.join(".codex/agents/sogf-orchestrator.toml");
    assert!(catalog::is_link(&codex_dest));
    let codex_target = fs::read_link(&codex_dest).unwrap();
    assert!(
        codex_target.ends_with(".local/rendered-agents/codex/sogf-orchestrator/sogf-orchestrator.toml"),
        "expected sanitized rendered codex target, got: {}",
        codex_target.display()
    );
    let codex_disk = fs::read_to_string(&codex_dest).unwrap();
    assert!(!codex_disk.contains("subagent_tools"));
    let raw_hub_toml = fs::read_to_string(
        root.join("library/subagent/sogf-orchestrator/sogf-orchestrator.toml"),
    )
    .unwrap();
    assert!(raw_hub_toml.contains("subagent_tools = true"));

    // Antigravity (`agy`) projection includes invoke_subagent, manage_subagents, send_message, and omits define_subagent
    let agy_dest =
        home.join(".gemini/config/plugins/localskillhub-agents/agents/sogf-orchestrator.md");
    assert!(catalog::is_link(&agy_dest));
    let agy_disk = fs::read_to_string(&agy_dest).unwrap();
    assert!(agy_disk.contains(
        "tools: [read_file, edit_file, write_file, run_command, manage_task, search_web, invoke_subagent, manage_subagents, send_message]"
    ));
    assert!(!agy_disk.contains("define_subagent"));
}
