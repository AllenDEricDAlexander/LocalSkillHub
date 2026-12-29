"""Exercise the complete tool registry through the desktop operation boundary."""

import sqlite3
import tomllib
from pathlib import Path

import pytest
from test_operations import AGENT, SKILL, check_links

from hub import catalog, links
from hub.operations import Operations
from hub.tool_profiles import TOOLS

EXPECTED = {
    "codex",
    "claude",
    "gemini",
    "grok",
    "opencode",
    "openclaw",
    "hermes",
    "pi",
    "minimax",
    "kimi",
    "deepseek",
    "agy",
    "omp",
    "copilot",
    "workbuddy",
}


@pytest.fixture
def engine(tmp_path):
    root = tmp_path.resolve() / "hub"
    (root / "targets").mkdir(parents=True)
    (root / "targets/global.toml").write_text("[assignments]\ncodex=[]\nclaude=[]\n")
    engine = Operations(root, tmp_path.resolve() / "home")
    engine.dispatch("asset_save", SKILL)
    engine.dispatch("asset_save", AGENT)
    project = root.parent / "project"
    project.mkdir()
    engine.dispatch("project_create", {"id": "project", "name": "Project", "path": str(project)})
    return engine, project


def workspace(engine):
    return engine.dispatch("workspace", {})


def assignments(engine, target="project"):
    return next(t["assignments"] for t in workspace(engine)["targets"] if t["id"] == target)


def assign(engine, *, target="project", **values):
    prev = assignments(engine, target)
    return engine.dispatch("assign", {"key": target, "previous": prev, **prev, **values})


def apply_all(engine):
    info = workspace(engine)
    return engine.hub.apply(
        info["revision"], [row["key"] for row in info["plan"] if row["action"] in links.ACTIONS]
    )


def test_old_manifest_and_api_keep_new_tool_assignments(engine):
    op, _ = engine
    state = workspace(op)
    assert len(TOOLS) == 15 and set(TOOLS) == EXPECTED
    for field in ("homes", "defaults", "project_dirs", "default_project_dirs"):
        assert set(state[field]) == EXPECTED
    assert all(ids == [] for target in state["targets"] for ids in target["assignments"].values())

    assign(op, target="global", gemini=["skill/demo"], opencode=["skill/demo"])
    legacy = {
        "key": "global",
        "codex": ["subagent/review"],
        "claude": [],
        "previous": {"codex": [], "claude": []},
    }
    assert op.dispatch("assign", legacy) == {"id": "global"}
    saved = tomllib.loads((op.root / "targets/global.toml").read_text())["assignments"]
    assert saved == {
        "codex": ["subagent/review"],
        "claude": [],
        "gemini": ["skill/demo"],
        "opencode": ["skill/demo"],
    }
    with pytest.raises(ValueError, match="分配清单已变更"):
        op.dispatch("assign", legacy)
    with pytest.raises(ValueError, match="分配清单已变更"):
        op.dispatch(
            "assign", {**legacy, "previous": {"codex": ["subagent/review"], "claude": []}, "gemini": []}
        )
    for tool in EXPECTED - {"codex"}:
        with pytest.raises(ValueError, match="不支持 Codex Subagent"):
            assign(op, target="global", **{tool: ["subagent/review"]})
    with pytest.raises(ValueError, match="未知工具"):
        assign(op, target="global", fake=["skill/demo"])

    snapshot = op.root / "catalog.sqlite"
    op.hub.snapshot(snapshot, "new")
    with sqlite3.connect(snapshot) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (4,)
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert sorted(db.execute("SELECT tool,asset_id FROM assignments")) == [
            ("codex", "subagent/review"),
            ("gemini", "skill/demo"),
            ("opencode", "skill/demo"),
        ]
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("INSERT INTO assignments VALUES ('global', 'fake', 'skill/demo')")


def test_shared_project_active_owners_adopt_and_remove(engine):
    op, project = engine
    check_links(project)
    source = op.root / catalog.detail(op.root, "skill/demo")["source"]
    destination = project / ".agents/skills/demo"
    destination.mkdir(parents=True)
    (destination / "SKILL.md").write_bytes((source / "SKILL.md").read_bytes())
    inode = destination.stat().st_ino

    # Adopt using the old API, then attach more tools to the same physical
    # installation. The historical Codex owner's record must remain valid.
    assign(op, codex=["skill/demo"])
    assert apply_all(op) == {"applied": 1, "failed": 0, "errors": []}
    original_event = op.history(None)[0]["id"]
    assign(op, gemini=["skill/demo"], opencode=["skill/demo"])
    (row,) = workspace(op)["plan"]
    assert row["action"] == "keep" and set(row["tools"]) == {"codex", "gemini", "opencode"}
    link_inode = destination.lstat().st_ino
    assign(op, codex=[])
    (row,) = workspace(op)["plan"]
    assert row["action"] == "keep" and set(row["tools"]) == {"gemini", "opencode"}
    assert apply_all(op)["applied"] == 0
    assign(op, gemini=[])
    (row,) = workspace(op)["plan"]
    assert row["action"] == "keep" and row["tool"] == "opencode"
    assert destination.is_symlink() and destination.samefile(source)
    assert destination.lstat().st_ino == link_inode
    with op.hub.database() as db:
        assert db.execute("SELECT count(*) FROM links").fetchone()[0] == 1
        assert db.execute("SELECT count(*) FROM events").fetchone()[0] == 1

    assign(op, opencode=[])
    (row,) = workspace(op)["plan"]
    assert row["action"] == "remove"
    assert apply_all(op)["applied"] == 1 and not destination.is_symlink()
    event = op.history(None)[0]
    assert event["can_rollback"]
    assert op.dispatch("rollback", {"event_id": event["id"]})["applied"] == 1
    assert destination.samefile(source)
    assert op.dispatch("rollback", {"event_id": original_event})["applied"] == 1
    assert destination.stat().st_ino == inode and not destination.is_symlink()


def test_new_shared_group_is_one_operation_and_conflict_preserves_link(engine):
    op, project = engine
    check_links(project)
    assign(op, codex=["skill/demo"], gemini=["skill/demo"], opencode=["skill/demo"])
    (row,) = workspace(op)["plan"]
    assert row["action"] == "create" and len(row["tools"]) == 3
    assert apply_all(op)["applied"] == 1

    with pytest.raises(ValueError, match="同名"):
        op.dispatch("asset_save", {**SKILL, "slug": "other", "content": SKILL["content"] + "variant"})
    # Legacy repositories can still contain colliding IDs created by older versions.
    other = op.root / "library/skill/other"
    (other / "demo").mkdir(parents=True)
    (other / "meta.toml").write_text('category = "测试"\n', encoding="utf-8")
    (other / "demo/SKILL.md").write_text(SKILL["content"] + "variant", encoding="utf-8")
    assign(op, codex=[], gemini=["skill/other"], opencode=["skill/demo"])
    rows = workspace(op)["plan"]
    assert len(rows) == 2 and all(row["action"] == "conflict" for row in rows)
    assert apply_all(op)["applied"] == 0
    destination = project / ".agents/skills/demo"
    assert destination.samefile(op.root / catalog.detail(op.root, "skill/demo")["source"])
    assign(op, gemini=[])
    (row,) = workspace(op)["plan"]
    assert row["action"] == "keep"


def test_shared_global_home_and_project_destination_do_not_duplicate(engine):
    op, project = engine
    check_links(project)
    assign(op, codex=["skill/demo"])
    assert apply_all(op)["applied"] == 1
    shared_home = str(project / ".agents")
    op.dispatch("settings", {"codex": shared_home, "claude": "", "gemini": shared_home})
    assign(op, target="global", gemini=["skill/demo"])
    rows = workspace(op)["plan"]
    assert {row["action"] for row in rows} == {"keep", "inherited"}
    assert len({row["destination"] for row in rows}) == 1
    assign(op, codex=[])
    assert op.dispatch("project_remove", {"key": "project"}) == {"removed": "project"}
    assert (project / ".agents/skills/demo").is_symlink()
    assert apply_all(op)["applied"] == 0
    assign(op, target="global", gemini=[])
    assert apply_all(op)["applied"] == 1
    assert not (project / ".agents/skills/demo").exists()


def test_project_settings_safe_and_legacy_settings_keep_other_tools(engine):
    op, project = engine
    check_links(project)
    value = str(op.root.parent / "custom-grok")
    op.dispatch(
        "settings",
        {"codex": "", "claude": "", "grok": value, "project_dirs": {"grok": r".custom\skills"}},
    )
    op.dispatch("settings", {"codex": "", "claude": ""})
    assert workspace(op)["homes"]["grok"] == value
    assert workspace(op)["project_dirs"]["grok"] == ".custom/skills"
    existing = op.cfg.device.read_bytes()
    for bad in (
        "../skills",
        ".git/objects",
        ".SSH/skills",
        "C:/escape",
        "/bad",
        "skills//folder",
        ".agents/..",
        ".local/skills",
        ".agents/CON.foo",
        ".agents/nul\x00",
    ):
        with pytest.raises(ValueError, match="安全的相对路径"):
            op.dispatch("settings", {"codex": "", "claude": "", "project_dirs": {"grok": bad}})
        assert op.cfg.device.read_bytes() == existing
    assert str(project) not in (op.root / "targets/projects/project.toml").read_text()

    assign(op, grok=["skill/demo"])
    assert apply_all(op)["applied"] == 1
    assert (project / ".custom/skills/demo").is_symlink()
    assert ".custom/skills" not in (op.root / "targets/projects/project.toml").read_text()
    op.dispatch("settings", {"codex": "", "claude": "", "project_dirs": {"grok": ""}})
    plan = workspace(op)
    assert plan["project_dirs"]["grok"] == plan["default_project_dirs"]["grok"]
    if plan["project_dirs"]["grok"]:
        assert {row["action"] for row in plan["plan"]} == {"create", "remove"}


def test_missing_profile_directory_is_unbound(engine, monkeypatch):
    from hub import config

    op, _ = engine
    monkeypatch.setitem(config.PROJECT_DIRS, "grok", "")
    op.cfg.defaults.pop("grok", None)
    assign(op, grok=["skill/demo"])
    assign(op, target="global", grok=["skill/demo"])
    state = workspace(op)
    assert not state["homes"]["grok"] and not state["project_dirs"]["grok"]
    assert len(state["plan"]) == 2
    assert all(row["action"] == "unbound" and not row["destination"] for row in state["plan"])
    assert apply_all(op)["applied"] == 0

    assign(op, target="global", grok=[])
    op.dispatch("settings", {"codex": "", "claude": "", "project_dirs": {"grok": ".local-tools/skills"}})
    assert workspace(op)["plan"][0]["action"] == "create"


def test_impeccable_only_known_runtime_ignored(tmp_path):
    payload = tmp_path / "impeccable"
    runtime = payload / ".runtime"
    runtime.mkdir(parents=True)
    (runtime / "log").write_text("generated")
    (payload / "SKILL.md").write_text("---\nname: impeccable\ndescription: Demo\n---\n")
    files, dirs = catalog._walk_payload(payload.resolve())
    assert {path.name for path in files} == {"SKILL.md"}
    assert runtime.resolve() not in dirs
    assert not catalog._ignored(Path("other/.runtime"))


def test_all_tools_install_to_registered_global_and_project_paths(engine):
    op, project = engine
    check_links(project)
    all_skills = {tool: ["skill/demo"] for tool in TOOLS}
    state = workspace(op)
    source = op.root / catalog.detail(op.root, "skill/demo")["source"]

    assign(op, target="global", **all_skills)
    rows = workspace(op)["plan"]
    expected = {Path(path) / "skills/demo" for path in state["homes"].values() if path}
    assert {Path(row["destination"]) for row in rows if row["action"] == "create"} == expected
    assert apply_all(op)["applied"] == len(expected)
    assert all(path.is_symlink() and path.samefile(source) for path in expected)
    assign(op, target="global", **{tool: [] for tool in TOOLS})
    assert apply_all(op)["applied"] == len(expected)
    assert all(not path.is_symlink() for path in expected)

    assign(op, **all_skills)
    rows = workspace(op)["plan"]
    expected = {project / path / "demo" for path in state["project_dirs"].values() if path}
    assert {Path(row["destination"]) for row in rows if row["action"] == "create"} == expected
    assert apply_all(op)["applied"] == len(expected)
    assert all(path.is_symlink() and path.samefile(source) for path in expected)


def test_usage_never_scans_unimplemented_client_logs(engine):
    import json

    op, _ = engine
    assign(op, target="global", gemini=["skill/demo"])
    home = Path(workspace(op)["homes"]["gemini"])
    log = home / "projects/test.jsonl"
    log.parent.mkdir(parents=True)
    log.write_text(
        json.dumps(
            {
                "timestamp": "2026-12-01T00:00:00Z",
                "type": "assistant",
                "sessionId": "test",
                "message": {
                    "content": [
                        {"type": "tool_use", "id": "e", "name": "Skill", "input": {"skill": "demo"}}
                    ]
                },
            }
        )
        + "\n"
    )
    report = op.dispatch("usage", {"refresh": True})
    assert report["files"] == 0 and report["daily"] == []
