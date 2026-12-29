use super::*;
use serde_json::json;
use std::fs;

fn setup_workspace() -> (tempfile::TempDir, Operations, PathBuf, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("带 空格的资源库");
    let home = tmp.path().join("home");
    fs::create_dir_all(root.join("library")).unwrap();
    fs::create_dir_all(root.join("targets")).unwrap();
    fs::create_dir_all(&home).unwrap();
    fs::write(
        root.join("targets/global.toml"),
        "[assignments]\ncodex = []\nclaude = []\n",
    )
    .unwrap();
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
