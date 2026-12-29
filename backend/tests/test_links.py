import errno
import json
import os
import shutil
import sqlite3
import sys
from pathlib import Path

import pytest

from hub import links


@pytest.fixture
def hub(tmp_path):
    root = tmp_path.resolve() / "hub"
    skill = root / "library" / "skills" / "example"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: example\n---\nHello\n")
    (skill / "scripts").mkdir()
    (skill / "scripts" / "demo.py").write_text("print('hello')\n")
    agent = root / "library" / "subagents" / "reviewer.toml"
    agent.parent.mkdir()
    agent.write_text('name = "reviewer"\n')
    assets = [
        {
            "id": "skill/example",
            "kind": "skill",
            "name": "example",
            "source": skill.relative_to(root).as_posix(),
        },
        {
            "id": "subagent/reviewer",
            "kind": "subagent",
            "name": "reviewer",
            "source": agent.relative_to(root).as_posix(),
        },
    ]
    project = tmp_path.resolve() / "project"
    project.mkdir()
    homes = {
        "codex": tmp_path.resolve() / "home" / ".codex",
        "claude": tmp_path.resolve() / "home" / ".claude",
    }
    targets = [
        {"id": "global", "name": "Global", "path": None, "assignments": {"codex": [], "claude": []}},
        {
            "id": "project",
            "name": "Project",
            "path": str(project),
            "assignments": {"codex": [], "claude": []},
        },
    ]
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    try:
        yield db, root, targets, assets, homes
    finally:
        db.close()


def _plan(hub):
    return links.plan(*hub)


def _apply(hub, rows=None, selected=None):
    if rows is None:
        rows = _plan(hub)
    keys = [
        row["key"]
        for row in rows
        if row["action"] in links.ACTIONS and (selected is None or selected(row))
    ]
    return links.apply(*hub, links.revision(rows), keys)


def _assign(hub, target=0, tool="codex", *ids):
    hub[2][target]["assignments"][tool] = list(ids or ("skill/example",))


def assert_link(path, expected):
    # Windows readlink may use a device namespace prefix.
    assert path.is_symlink() and path.samefile(expected)


def test_multi_tool_scope_inheritance_and_idempotency(hub):
    db, root, targets, assets, homes = hub
    _assign(hub, 0, "codex", "skill/example", "skill/example", "subagent/reviewer")
    _assign(hub, 1, "codex", "skill/example", "subagent/reviewer")
    _assign(hub, 1, "claude", "skill/example", "subagent/reviewer")
    rows = _plan(hub)
    assert len(rows) == 6
    assert [row["action"] for row in rows].count("create") == 3
    assert [row["action"] for row in rows].count("inherited") == 2
    assert [row["action"] for row in rows].count("conflict") == 1
    assert _apply(hub, rows) == {"applied": 3, "failed": 0, "errors": []}
    skill = root / assets[0]["source"]
    agent = root / assets[1]["source"]
    assert_link(homes["codex"] / "skills" / "example", skill)
    assert_link(homes["codex"] / "agents" / "reviewer.toml", agent)
    project = Path(targets[1]["path"])
    assert_link(project / ".claude" / "skills" / "example", skill)
    assert not (project / ".agents").exists()
    assert not (project / ".codex").exists()
    assert not (project / ".claude" / "agents").exists()
    assert _apply(hub)["applied"] == 0
    assert links.is_linked(db, "skill/example")
    assert links.target_linked(db, "project")
    assert not links.target_linked(db, "unknown")


def test_project_paths_and_explicit_selection(hub):
    _db, _root, targets, _assets, _homes = hub
    _assign(hub, 1, "codex", "skill/example", "subagent/reviewer")
    rows = _plan(hub)
    assert all(row["action"] == "create" for row in rows)
    assert _apply(hub, rows, lambda row: row["asset_id"] == "subagent/reviewer")["applied"] == 1
    project = Path(targets[1]["path"])
    assert (project / ".codex" / "agents" / "reviewer.toml").is_symlink()
    assert not (project / ".agents").exists()
    with pytest.raises(ValueError, match="计划已变更"):
        links.apply(*hub, links.revision(rows), [rows[0]["key"]])
    assert _apply(hub)["applied"] == 1
    assert (project / ".agents" / "skills" / "example").is_symlink()
    targets[1]["path"] = None
    rows = _plan(hub)
    assert [row["action"] for row in rows].count("unbound") == 2
    assert all(row["destination"] == "" for row in rows if row["action"] == "unbound")
    assert [row["action"] for row in rows].count("remove") == 2
    targets[1]["path"] = "relative/project"
    assert [row["action"] for row in _plan(hub)].count("conflict") == 2


def test_restore_checks_historical_link_identity_and_uses_managed_spelling(hub):
    db, root, targets, assets, homes = hub
    _assign(hub)
    assert _apply(hub)["applied"] == 1
    targets[0]["assignments"]["codex"] = []
    assert _apply(hub)["applied"] == 1
    event_id = links.history(db)[0]["id"]
    source = root / assets[0]["source"]
    destination = homes["codex"] / "skills" / "example"

    def stored_target(path):
        with db:
            db.execute(
                "UPDATE events SET before_state = ? WHERE id = ?",
                (json.dumps({"kind": "link", "source": str(path)}), event_id),
            )

    stored_target(root / "different")
    with pytest.raises(ValueError, match="历史链接"):
        links.rollback(*hub, event_id)
    assert not destination.is_symlink()
    stored_target(source.parent / "missing" / ".." / source.name)
    assert links.rollback(*hub, event_id)["applied"] == 1
    assert_link(destination, source)


def test_unassigned_remove_and_rollback_preserves_source(hub):
    db, root, targets, assets, homes = hub
    _assign(hub)
    assert _apply(hub)["applied"] == 1
    destination = homes["codex"] / "skills" / "example"
    source = root / assets[0]["source"]
    targets[0]["assignments"]["codex"] = []
    rows = _plan(hub)
    assert len(rows) == 1 and rows[0]["action"] == "remove"
    assert _apply(hub, rows)["applied"] == 1
    assert not destination.exists()
    assert not destination.is_symlink()
    assert (source / "SKILL.md").exists()
    assert not links.is_linked(db, "skill/example")
    history = links.history(db)
    assert history[0]["can_rollback"]
    assert not history[1]["can_rollback"]
    assert links.rollback(*hub, history[0]["id"])["applied"] == 1
    assert_link(destination, source)
    assert links.is_linked(db, "skill/example")
    assert not links.history(db)[0]["can_rollback"]
    with pytest.raises(ValueError, match="不可回滚"):
        links.rollback(*hub, history[0]["id"])
    assert links.rollback(*hub, history[1]["id"])["applied"] == 1
    assert not destination.is_symlink()


def test_global_inheritance_removes_old_project_link(hub):
    _, _, targets, _, homes = hub
    _assign(hub, 1)
    assert _apply(hub)["applied"] == 1
    project_link = Path(targets[1]["path"]) / ".agents" / "skills" / "example"
    assert project_link.is_symlink()
    _assign(hub)
    rows = _plan(hub)
    assert {row["action"] for row in rows} == {"inherited", "remove", "create"}
    assert len({row["key"] for row in rows}) == len(rows)
    assert _apply(hub, rows)["applied"] == 2
    assert not project_link.is_symlink()
    assert (homes["codex"] / "skills" / "example").is_symlink()


def test_moved_path_and_changed_source_relink(hub):
    db, root, targets, assets, _homes = hub
    _assign(hub, 1)
    assert _apply(hub)["applied"] == 1
    old_project = Path(targets[1]["path"])
    new_project = old_project.with_name("new-project")
    new_project.mkdir()
    targets[1]["path"] = str(new_project)
    rows = _plan(hub)
    assert {row["action"] for row in rows} == {"create", "remove"}
    assert _apply(hub, rows)["applied"] == 2
    assert not (old_project / ".agents" / "skills" / "example").is_symlink()
    destination = new_project / ".agents" / "skills" / "example"
    original = root / assets[0]["source"]
    moved = original.with_name("example-new")
    original.rename(moved)
    assets[0]["source"] = moved.relative_to(root).as_posix()
    assert destination.is_symlink() and not destination.exists()
    rows = _plan(hub)
    assert rows[0]["action"] == "relink"
    assert _apply(hub, rows)["applied"] == 1
    assert_link(destination, moved)
    original.mkdir()
    (original / "SKILL.md").write_text("original source restored")
    last_event = links.history(db)[0]
    assert links.rollback(*hub, last_event["id"])["applied"] == 1
    assert_link(destination, original)


def test_missing_source_force_no_overwrite_and_dangling_remove(hub):
    _, root, targets, assets, homes = hub
    _assign(hub)
    assert _apply(hub)["applied"] == 1
    destination = homes["codex"] / "skills" / "example"
    source = root / assets[0]["source"]
    source.rename(source.with_name("moved"))
    assert _plan(hub)[0]["action"] == "conflict"
    assert _apply(hub)["applied"] == 0
    assert destination.is_symlink()
    targets[0]["assignments"]["codex"] = []
    assert _plan(hub)[0]["action"] == "remove"
    assert _apply(hub)["applied"] == 1
    assert not destination.is_symlink()


def test_unmanaged_link_and_managed_link_tampering(hub):
    db, root, targets, assets, homes = hub
    _assign(hub)
    destination = homes["codex"] / "skills" / "example"
    source = root / assets[0]["source"]
    destination.parent.mkdir(parents=True)
    destination.symlink_to(source, target_is_directory=True)
    rows = _plan(hub)
    assert rows[0]["action"] == "conflict"
    assert not links.is_linked(db, "skill/example")
    with pytest.raises(ValueError, match="不可执行"):
        links.apply(*hub, links.revision(rows), [rows[0]["key"]])
    destination.unlink()
    assert _apply(hub)["applied"] == 1
    destination.unlink()
    external = root.parent / "external"
    external.mkdir()
    destination.symlink_to(external, target_is_directory=True)
    targets[0]["assignments"]["codex"] = []
    assert _plan(hub)[0]["action"] == "conflict"
    assert _apply(hub)["applied"] == 0
    assert_link(destination, external)
    assert not links.history(db)[0]["can_rollback"]


def test_parent_symlink_and_source_escape_rejected(hub):
    _, root, targets, assets, _homes = hub
    _assign(hub, 1)
    project = Path(targets[1]["path"])
    external = root.parent / "external"
    external.mkdir()
    (project / ".agents").symlink_to(external, target_is_directory=True)
    rows = _plan(hub)
    assert rows[0]["action"] == "conflict"
    assert "父级软链接" in rows[0]["reason"]
    assert not (external / "skills").exists()
    (project / ".agents").unlink()
    original = assets[0]["source"]
    assets[0]["source"] = "../external"
    assert _plan(hub)[0]["action"] == "conflict"
    alias = root / "alias"
    alias.symlink_to(root / Path(original).parent, target_is_directory=True)
    assets[0]["source"] = "alias/example"
    assert _plan(hub)[0]["action"] == "conflict"
    assets[0]["source"] = original
    assets[0]["name"] = "../escape"
    assert _plan(hub)[0]["action"] == "conflict"


def test_collision_on_distinct_assets_with_same_name(hub):
    _, _, _targets, assets, _ = hub
    duplicate = {**assets[0], "id": "skill/other"}
    assets.append(duplicate)
    _assign(hub, 0, "codex", "skill/example", "skill/other")
    rows = _plan(hub)
    assert len(rows) == 2 and all(row["action"] == "conflict" for row in rows)


def test_project_asset_name_collision_with_global(hub):
    _, root, _, assets, _ = hub
    variant = root / "library" / "variant"
    variant.mkdir()
    (variant / "SKILL.md").write_text("variant")
    assets.append({**assets[0], "id": "skill/variant", "source": "library/variant"})
    _assign(hub)
    _assign(hub, 1, "codex", "skill/variant")
    rows = _plan(hub)
    assert rows[0]["action"] == "create"
    assert rows[1]["action"] == "conflict"
    assert "全局分配" in rows[1]["reason"]


def test_temporarily_missing_inventory_entry_keeps_existing_link(hub):
    db, _, targets, assets, homes = hub
    _assign(hub)
    assert _apply(hub)["applied"] == 1
    assets.pop(0)
    rows = _plan(hub)
    assert len(rows) == 1 and rows[0]["action"] == "conflict"
    assert (homes["codex"] / "skills" / "example").is_symlink()
    assert links.is_linked(db, "skill/example")
    targets[0]["assignments"]["codex"] = []
    assert _plan(hub)[0]["action"] == "remove"
    assert _apply(hub)["applied"] == 1


@pytest.mark.skipif(sys.platform != "darwin", reason="Darwin system aliases")
def test_macos_system_aliases():
    assert links._absolute("/tmp/example") == Path("/private/tmp/example")
    assert links._absolute("/var/example") == Path("/private/var/example")


def test_adopt_and_rollback_real_directory(hub):
    db, root, _, assets, homes = hub
    _assign(hub)
    destination = homes["codex"] / "skills" / "example"
    source = root / assets[0]["source"]
    destination.mkdir(parents=True)
    (destination / "SKILL.md").write_bytes((source / "SKILL.md").read_bytes())
    (destination / "scripts").mkdir()
    (destination / "scripts" / "demo.py").write_bytes((source / "scripts" / "demo.py").read_bytes())
    extra = destination / "extra"
    extra.write_text("extra")
    assert _plan(hub)[0]["action"] == "conflict"
    extra.unlink()
    inode = destination.stat().st_ino
    rows = _plan(hub)
    assert rows[0]["action"] == "adopt"
    assert links.apply(*hub, links.revision(rows), [])["applied"] == 0
    assert not destination.is_symlink()
    assert _apply(hub, rows)["applied"] == 1
    assert_link(destination, source)
    backup = db.execute("SELECT backup_path FROM events").fetchone()[0]
    assert Path(backup).stat().st_ino == inode
    assert Path(backup).is_relative_to(root / ".local" / "backups")
    last_event = links.history(db)[0]
    assert last_event["action"] == "adopt" and last_event["can_rollback"]
    assert links.rollback(*hub, last_event["id"])["applied"] == 1
    assert not destination.is_symlink()
    assert destination.stat().st_ino == inode
    assert (destination / "scripts" / "demo.py").read_bytes() == (
        source / "scripts" / "demo.py"
    ).read_bytes()
    assert not Path(backup).exists()
    assert not links.is_linked(db, "skill/example")


def test_adopt_file_rejects_content_changes_and_cross_disk(hub, monkeypatch):
    _, root, _, assets, homes = hub
    _assign(hub, 0, "codex", "subagent/reviewer")
    destination = homes["codex"] / "agents" / "reviewer.toml"
    destination.parent.mkdir(parents=True)
    source = root / assets[1]["source"]
    destination.write_bytes(source.read_bytes())
    rows = _plan(hub)
    assert rows[0]["action"] == "adopt"
    destination.write_text("changed")
    with pytest.raises(ValueError, match="计划已变更"):
        _apply(hub, rows)
    assert destination.read_text() == "changed"
    destination.write_bytes(source.read_bytes())
    rename = Path.rename

    def cross_disk(path, target):
        if path == destination:
            raise OSError(errno.EXDEV, "cross-device link")
        return rename(path, target)

    monkeypatch.setattr(Path, "rename", cross_disk)
    result = _apply(hub)
    assert result["failed"] == 1 and "同一磁盘" in result["errors"][0]
    assert not destination.is_symlink()
    assert destination.read_bytes() == source.read_bytes()


def test_adopt_reject_nested_symlinks(hub):
    _, root, _, assets, homes = hub
    _assign(hub)
    destination = homes["codex"] / "skills" / "example"
    source = root / assets[0]["source"]
    destination.mkdir(parents=True)
    (destination / "SKILL.md").write_bytes((source / "SKILL.md").read_bytes())
    (destination / "scripts").symlink_to(source / "scripts", target_is_directory=True)
    assert _plan(hub)[0]["action"] == "conflict"


def test_project_adoption_keeps_bytecode_in_original_backup(hub):
    db, root, targets, assets, _ = hub
    _assign(hub, 1)
    dest = Path(targets[1]["path"]) / ".agents/skills/example"
    source = root / assets[0]["source"]
    shutil.copytree(source, dest)
    cache = dest / "scripts/__pycache__"
    cache.mkdir()
    data = cache / "demo.cpython-314.pyc"
    data.write_bytes(b"old")
    stale = _plan(hub)
    assert stale[0]["action"] == "adopt"
    data.write_bytes(b"cache")
    with pytest.raises(ValueError, match="计划已变更"):
        _apply(hub, stale)
    (cache / "notes.txt").write_text("must not be ignored")
    assert _plan(hub)[0]["action"] == "conflict"
    (cache / "notes.txt").unlink()
    assert _apply(hub)["applied"] == 1
    assert_link(dest, source)
    assert not data.exists()
    event = links.history(db)[0]
    assert event["can_rollback"]
    assert links.rollback(*hub, event["id"])["applied"] == 1
    assert not dest.is_symlink() and data.read_bytes() == b"cache"
    assert not (source / "scripts/__pycache__").exists()


@pytest.mark.parametrize("relative", [True, False])
def test_adopt_alias_only_through_same_managed_project_skill(hub, relative):
    db, root, targets, assets, _ = hub
    other = root.parent / "other"
    other.mkdir()
    targets.append({"id": "other", "name": "Other", "path": str(other), "assignments": {}})
    _assign(hub, 1)
    _assign(hub, 2)
    peer = Path(targets[1]["path"]) / ".agents/skills/example"
    dest = other / ".agents/skills/example"
    dest.parent.mkdir(parents=True)
    dest.symlink_to(os.path.relpath(peer, dest.parent) if relative else peer, target_is_directory=True)
    original = os.readlink(dest)
    assert next(r for r in _plan(hub) if r["target_id"] == "other")["action"] == "conflict"
    assert _apply(hub, selected=lambda r: r["target_id"] == "project")["applied"] == 1
    assert next(r for r in _plan(hub) if r["target_id"] == "other")["action"] == "adopt"
    assert _apply(hub)["applied"] == 1
    assert_link(dest, root / assets[0]["source"])
    assert os.readlink(dest) != original
    assert all(r["action"] == "keep" for r in _plan(hub))
    event = links.history(db)[0]
    assert event["action"] == "adopt" and event["can_rollback"]
    assert links.rollback(*hub, event["id"])["applied"] == 1
    assert os.readlink(dest) == original and dest.samefile(peer)
    assert not links.target_linked(db, "other")


def test_failed_relink_restores_original(hub, monkeypatch):
    db, root, _, assets, homes = hub
    _assign(hub)
    assert _apply(hub)["applied"] == 1
    destination = homes["codex"] / "skills" / "example"
    original = root / assets[0]["source"]
    moved = original.with_name("example-2")
    moved.mkdir()
    (moved / "SKILL.md").write_text("changed")
    assets[0]["source"] = moved.relative_to(root).as_posix()
    rows = _plan(hub)
    assert rows[0]["action"] == "relink"

    def failed_symlink(*args):
        raise PermissionError("permission denied")

    monkeypatch.setattr(links, "_symlink", failed_symlink)
    result = _apply(hub, rows)
    assert result["applied"] == 0 and result["failed"] == 1
    assert_link(destination, original)
    assert not list(destination.parent.glob(".localskillhub-*"))
    assert _plan(hub)[0]["action"] == "relink"
    assert links.history(db)[0]["status"] == "error"


def test_failed_database_write_compensates_create(hub):
    db, root, _, assets, homes = hub
    _assign(hub)
    rows = _plan(hub)
    db.execute("""
        CREATE TRIGGER reject_links BEFORE INSERT ON links
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END
    """)
    result = _apply(hub, rows)
    assert result["failed"] == 1
    assert "injected failure" in result["errors"][0]
    assert not (homes["codex"] / "skills" / "example").is_symlink()
    assert not links.is_linked(db, "skill/example")
    assert links.history(db)[0]["status"] == "error"
    assert (root / assets[0]["source"] / "SKILL.md").exists()


def test_plan_change_requires_fresh_revision(hub):
    _, root, _, assets, homes = hub
    _assign(hub)
    rows = _plan(hub)
    destination = homes["codex"] / "skills" / "example"
    destination.parent.mkdir(parents=True)
    destination.symlink_to(root / assets[0]["source"], target_is_directory=True)
    with pytest.raises(ValueError, match="计划已变更"):
        _apply(hub, rows)
    assert destination.is_symlink()


def test_symlink_permission_error_does_not_fall_back_to_copy(hub, monkeypatch):
    _, root, _, assets, homes = hub
    _assign(hub)

    def deny(*args, **kwargs):
        raise PermissionError(errno.EACCES, "Denied")

    monkeypatch.setattr(os, "symlink", deny)
    result = _apply(hub)
    assert result["failed"] == 1 and not result["applied"]
    assert not (homes["codex"] / "skills" / "example").exists()
    assert (root / assets[0]["source"] / "SKILL.md").is_file()
    if os.name == "nt":
        assert "开发者模式" in result["errors"][0]
