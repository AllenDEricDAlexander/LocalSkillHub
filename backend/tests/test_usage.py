"""End-to-end usage reporting with synthetic CLI logs and a private home."""

import json
import shutil
import time
from datetime import UTC, datetime, timedelta

import pytest

from hub import usage
from hub.operations import Operations

STAMP = "2026-01-02T00:10:00Z"
DAY = datetime.fromisoformat(STAMP).astimezone().date().isoformat()


@pytest.fixture
def app(tmp_path):
    base = tmp_path.resolve()
    root = base / "hub"
    (root / "targets").mkdir(parents=True)
    (root / "targets/global.toml").write_text("[assignments]\ncodex = []\nclaude = []\n")
    engine = Operations(root, base / "home")
    create_skill(engine, "demo")
    return engine


def install_legacy_duplicate(app, slug):
    # Old libraries could register the same installation name under multiple IDs.
    base = app.root / "library/skill"
    shutil.copytree(base / "demo", base / slug)


def create_skill(app, slug):
    app.dispatch(
        "asset_save",
        {
            "kind": "skill",
            "slug": slug,
            "content": "---\nname: demo\ndescription: Demo\n---\n# Test\n",
        },
    )


def assign(app, target, slug, tool="codex"):
    app.dispatch(
        "assign",
        {
            "key": target,
            "previous": {"codex": [], "claude": []},
            "codex": [],
            "claude": [],
            tool: ["skill/" + slug],
        },
    )


def put(path, *rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as file:
        for row in rows:
            file.write(json.dumps({"timestamp": STAMP, **row}) + "\n")


def turn(key, cwd=""):
    return {"type": "turn_context", "payload": {"turn_id": key, "cwd": str(cwd)}}


def command(file, exit_code=0):
    return {
        "type": "event_msg",
        "payload": {
            "type": "item_completed",
            "item": {
                "type": "CommandExecution",
                "status": "completed",
                "command": ["cat", str(file)],
                "exit_code": exit_code,
            },
        },
    }


def invoke(name="demo"):
    return {"type": "response_item", "payload": {"type": "skill_invocation", "name": name}}


def refresh(app):
    return app.dispatch("usage", {"refresh": True})


def freeze_time(monkeypatch, now):
    class FrozenDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return now.astimezone().replace(tzinfo=None)
            return now.astimezone(tz)

    monkeypatch.setattr(usage, "datetime", FrozenDatetime)


def test_recent_usage_is_exact_deduplicated_and_excludes_future(app, monkeypatch):
    now = datetime(2026, 1, 3, 12).astimezone(UTC)
    midnight = datetime(2026, 1, 3).astimezone(UTC)
    cutoff = now - timedelta(hours=24)
    freeze_time(monkeypatch, now)
    assign(app, "global", "demo")
    active = app.cfg.home / ".codex/sessions/active.jsonl"
    archived = app.cfg.home / ".codex/archived_sessions/copy.jsonl"
    start = {"type": "session_meta", "payload": {"id": "private-session", "cwd": str(app.root)}}
    read = command("~/.codex/skills/demo/SKILL.md")

    def at(stamp, row):
        return {**row, "timestamp": stamp.isoformat()}

    put(
        active,
        start,
        turn("outside"),
        at(cutoff - timedelta(microseconds=1), invoke()),
        turn("boundary"),
        at(cutoff, read),
        at(cutoff, invoke()),
        turn("yesterday"),
        at(midnight - timedelta(microseconds=1), read),
        turn("midnight"),
        at(midnight, invoke()),
        turn("now"),
        at(now, invoke()),
        turn("future"),
        at(now + timedelta(hours=1), invoke()),
    )
    put(archived, start, turn("boundary"), at(cutoff, read))
    assert app.dispatch("usage", {})["recent"] == []

    first = refresh(app)
    recent = first["recent"]
    expected = [
        (cutoff, 1, 0),
        (midnight - timedelta(microseconds=1), 0, 1),
        (midnight, 1, 0),
        (now, 1, 0),
    ]
    assert recent == [
        {
            "date": stamp.astimezone().date().isoformat(),
            "asset_id": "skill/demo",
            "tool": "codex",
            "target_id": "@workspace",
            "calls": calls,
            "reads": reads,
            "last_used": stamp.isoformat(),
        }
        for stamp, calls, reads in expected
    ]
    assert sum(row["calls"] for row in first["daily"]) == 5
    assert sum(row["reads"] for row in first["daily"]) == 1
    assert "private-session" not in json.dumps(recent)
    assert "SKILL.md" not in json.dumps(recent)

    # Cached facts still use the current reporting window without a rescan.
    freeze_time(monkeypatch, now + timedelta(seconds=1))
    cached = app.dispatch("usage", {})
    assert cached["recent"] == recent[1:]
    assert cached["daily"] == first["daily"]
    assert cached["updated_at"] == first["updated_at"]


@pytest.mark.skipif(not hasattr(time, "tzset"), reason="Local timezone control unavailable")
def test_recent_includes_full_local_day_when_day_is_25_hours(app, monkeypatch):
    # Fall back one hour. At 23:30 local time, the first 30 minutes of the
    # local day are older than 24 hours and still belong to today's report.
    try:
        with monkeypatch.context() as local:
            local.setenv("TZ", "EST5EDT,M3.2.0/2,M11.1.0/2")
            time.tzset()
            midnight = datetime(2026, 11, 1).astimezone(UTC)
            now = datetime(2026, 11, 1, 23, 30).astimezone(UTC)
            assert now - midnight == timedelta(hours=24, minutes=30)
            freeze_time(local, now)
            assign(app, "global", "demo")
            put(
                app.cfg.home / ".codex/sessions/test.jsonl",
                turn("earlier"),
                {**invoke(), "timestamp": (midnight - timedelta(seconds=1)).isoformat()},
                turn("midnight"),
                {**invoke(), "timestamp": midnight.isoformat()},
                turn("within24h"),
                {**invoke(), "timestamp": (now - timedelta(hours=24)).isoformat()},
            )
            recent = refresh(app)["recent"]
            assert [row["last_used"] for row in recent] == [
                midnight.isoformat(),
                (now - timedelta(hours=24)).isoformat(),
            ]
            assert {row["date"] for row in recent} == {"2026-11-01"}
    finally:
        time.tzset()


def test_archived_duplicates_incremental_refresh_and_no_prompts(app, monkeypatch):
    assign(app, "global", "demo")
    active = app.cfg.home / ".codex/sessions/date/active.jsonl"
    archived = app.cfg.home / ".codex/archived_sessions/copy.jsonl"
    start = {"type": "session_meta", "payload": {"id": "private-session-123", "cwd": str(app.root)}}
    read = command("~/.codex/skills/demo/SKILL.md")
    put(
        active,
        start,
        turn("a"),
        read,
        read,
        invoke(),
        invoke(),
        turn("b"),
        read,
        {
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "MY_PRIVATE_MESSAGE demo SKILL.md"}],
            },
        },
    )
    put(archived, start, turn("a"), read)
    assert app.dispatch("usage", {})["updated_at"] is None
    first = refresh(app)
    assert first["files"] == 2
    assert first["daily"] == [
        {
            "date": DAY,
            "tool": "codex",
            "target_id": "@workspace",
            "asset_id": "skill/demo",
            "reads": 1,
            "calls": 1,
            "last_used": "2026-01-02T00:10:00+00:00",
        }
    ]
    cached = (app.cfg.local / "usage.sqlite").read_bytes()
    for text in [
        b"MY_PRIVATE_MESSAGE",
        b"private-session-123",
        b"active.jsonl",
        b"SKILL.md",
        str(app.root).encode(),
    ]:
        assert text not in cached
    original = usage._scan
    rescanned = []

    def scan(path, *args):
        rescanned.append(path)
        return original(path, *args)

    monkeypatch.setattr(usage, "_scan", scan)
    assert refresh(app)["daily"] == first["daily"]
    assert not rescanned
    put(active, turn("c"), invoke())
    assert app.dispatch("usage", {})["daily"] == first["daily"]
    assert refresh(app)["daily"][0]["calls"] == 2
    assert rescanned == [active]
    active.unlink()
    assert refresh(app)["daily"][0]["calls"] == 0
    archived.unlink()
    assert refresh(app)["daily"] == []


def test_nested_project_and_global_versions_are_not_merged(app):
    install_legacy_duplicate(app, "project-demo")
    project = app.root.parent / "Nested" / "Child"
    project.mkdir(parents=True)
    for name, p in (("top", project.parent), ("child", project)):
        app.dispatch("project_create", {"id": name, "name": name, "path": str(p)})
    assign(app, "global", "demo")
    assign(app, "child", "project-demo")
    log = app.cfg.home / ".codex/sessions/test.jsonl"
    put(
        log,
        turn("a", project / "sub"),
        invoke(),
        turn("b", project),
        command(".agents/skills/demo/SKILL.md"),
        turn("c", project),
        command("$HOME/.codex/skills/demo/SKILL.md"),
        turn("d", project),
        command("/unknown/skills/demo/SKILL.md"),
        command(".agents/skills/demo/SKILL.md", 1),
    )
    result = refresh(app)
    assert result["unmatched"] == 1
    assert {(d["asset_id"], d["target_id"], d["calls"], d["reads"]) for d in result["daily"]} == {
        ("skill/demo", "child", 0, 1),
        ("skill/project-demo", "child", 1, 1),
    }


def test_unmatched_names_reindex_when_mapping_changes(app):
    install_legacy_duplicate(app, "other")
    put(app.cfg.home / ".codex/sessions/log.jsonl", turn("t"), invoke(), invoke("unknown:demo"))
    result = refresh(app)
    assert result["unmatched"] == 2 and result["daily"] == []
    assign(app, "global", "other")
    changed = refresh(app)
    assert changed["unmatched"] == 1 and changed["daily"][0]["asset_id"] == "skill/other"


def test_claude_results_and_commands(app):
    assign(app, "global", "demo", "claude")
    log = app.cfg.home / ".claude/projects/cli/subagents/agent.jsonl"

    def user(key, content):
        return {"type": "user", "sessionId": "session", "uuid": key, "message": {"content": content}}

    def assistant(key, tool_name, args):
        return {
            "type": "assistant",
            "sessionId": "session",
            "message": {"content": [{"type": "tool_use", "id": key, "name": tool_name, "input": args}]},
        }

    read_path = {"file_path": str(app.cfg.home / ".claude/skills/demo/SKILL.md")}
    put(
        log,
        user("u1", "demo"),
        assistant("sk1", "Skill", {"skill": "demo"}),
        user("result1", [{"type": "tool_result", "tool_use_id": "sk1", "is_error": True}]),
        user("u2", "<command-name>/demo</command-name>"),
        assistant("r1", "Read", read_path),
        user("u3", "anything"),
        assistant("r2", "Read", read_path),
        user("u4", "test"),
        assistant("sk2", "Skill", {"skill": "demo"}),
    )
    (row,) = refresh(app)["daily"]
    assert (row["tool"], row["target_id"], row["calls"], row["reads"]) == ("claude", "global", 2, 1)


def test_legacy_success_only_corrupt_records_and_custom_home(app):
    assign(app, "global", "demo")
    custom = app.root.parent / "my-cli"
    app.dispatch("settings", {"codex": str(custom), "claude": ""})
    log = custom / "sessions/test.jsonl"
    for status in (0, 1):
        put(
            log,
            turn(str(status)),
            {
                "type": "response_item",
                "payload": {
                    "type": "function_call",
                    "call_id": str(status),
                    "name": "exec_command",
                    "arguments": json.dumps({"cmd": f'cat "{custom.as_posix()}/skills/demo/SKILL.md"'}),
                },
            },
            {
                "type": "response_item",
                "payload": {
                    "type": "function_call_output",
                    "call_id": str(status),
                    "output": f"Process exited with code {status}\nOutput:\nprivate contents",
                },
            },
        )
    with log.open("ab") as file:
        file.write(b'{"type":"turn_context" malformed}\n')
    result = refresh(app)
    assert result["files"] == 1 and result["skipped"] == 1
    assert result["daily"][0]["reads"] == 1
    with pytest.raises(ValueError, match="请求参数无效"):
        app.dispatch("usage", {"root": str(app.root)})


def test_refuses_linked_cache_and_skips_linked_logs(app):
    external = app.root.parent / "external.jsonl"
    put(external, turn("a"), invoke())
    parent = app.cfg.home / ".codex/sessions"
    parent.mkdir(parents=True)
    try:
        (parent / "log.jsonl").symlink_to(external)
    except OSError:
        pytest.skip("Symlinks unavailable on this machine")
    assert refresh(app)["files"] == 0
    cache = app.cfg.local / "usage.sqlite"
    cache.unlink()
    cache.symlink_to(external)
    with pytest.raises(ValueError, match="统计缓存"):
        refresh(app)


def test_snapshot_cannot_overwrite_usage_cache(app):
    refresh(app)
    cache = app.cfg.local / "usage.sqlite"
    original = cache.read_bytes()
    with pytest.raises(ValueError, match="快照路径"):
        app.hub.snapshot(cache, "test")
    assert cache.read_bytes() == original
