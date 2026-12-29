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
    // Codex gets 2 skills + 1 subagent = 3; Claude gets 2 skills (skips subagent!) = 2 -> total 5 create rows
    assert_eq!(plan.len(), 5);
    assert!(plan.iter().all(|r| r["action"] == "create"));
    let keys: Vec<String> = plan
        .iter()
        .map(|r| r["key"].as_str().unwrap().to_string())
        .collect();
    let rev = ws1["revision"].as_str().unwrap();

    let applied = ops
        .dispatch("apply", json!({ "revision": rev, "keys": keys }))
        .unwrap();
    assert_eq!(applied["applied"], 5);
    assert_eq!(applied["failed"], 0);
    assert!(home.join(".codex/skills/standalone/SKILL.md").is_file());
    assert!(home.join(".codex/agents/reviewer.toml").is_file());
    assert!(home.join(".claude/skills/helper/SKILL.md").is_file());

    // Paginated history & rollback one link
    let hist = ops
        .dispatch("history", json!({ "page": 1, "status": "rollbackable" }))
        .unwrap();
    assert_eq!(hist["total"], 5);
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
