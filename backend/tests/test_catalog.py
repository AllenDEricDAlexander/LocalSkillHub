import json
import os
import sqlite3
from pathlib import Path

import pytest

from hub import catalog

SKILL = """---
name: writing
description: A useful writing skill
---
# Instructions
"""
AGENT = """name = "reviewer"
description = "Reviews changes"
model = "example-model"
developer_instructions = "Review the changes carefully."
"""


@pytest.fixture
def root(tmp_path):
    repo = tmp_path.resolve() / "hub"
    repo.mkdir()
    return repo


def test_save_detail_update_and_preserve_supporting_files(root):
    row = catalog.save(root, "skill", "writer", SKILL, "文档", ["draft", "draft"], True)
    assert row["id"] == "skill/writer"
    assert row["source"] == "library/skill/writer/writing"
    assert row["tags"] == ["draft"]
    payload = root / row["source"]
    script = payload / "scripts" / "check.py"
    script.parent.mkdir()
    script.write_text("print('ok')\n", encoding="utf-8")
    detail = catalog.detail(root, row["id"])
    assert detail["tree"] == ["SKILL.md", "scripts/check.py"]
    assert detail["files"] == 2
    assert detail["content"] == SKILL

    edited = SKILL.replace("Instructions", "Updated")
    row = catalog.save(root, "skill", "writer", edited, "工程", [], False)
    assert row["category"] == "工程"
    assert catalog.detail(root, row["id"])["content"] == edited
    assert script.read_text(encoding="utf-8") == "print('ok')\n"
    assets, issues = catalog.inventory(root)
    assert not issues
    assert [asset["id"] for asset in assets] == ["skill/writer"]


def test_agent_keeps_toml_verbatim_and_remove_moves_to_trash(root):
    row = catalog.save(root, "subagent", "code-review", AGENT, "工程", ["review"], True)
    assert row["source"] == "library/subagent/code-review/reviewer.toml"
    detail = catalog.detail(root, row["id"])
    assert detail["tree"] == ["reviewer.toml"]
    assert detail["content"] == AGENT
    catalog.remove(root, row["id"])
    assert not (root / row["source"]).exists()
    assert catalog.inventory(root) == ([], [])
    trashed = list((root / ".local" / "trash").glob("*/reviewer.toml"))
    assert len(trashed) == 1
    assert trashed[0].read_text(encoding="utf-8") == AGENT


@pytest.mark.parametrize("slug", ["../unsafe", "a/b", "a\\b", "CON", "LPT1.toml", ".", "bad.", "a" * 65])
def test_reject_unsafe_names(root, slug):
    with pytest.raises(ValueError):
        catalog.save(root, "skill", slug, SKILL, "Test", [], True)
    assert catalog.inventory(root) == ([], [])


def test_reject_duplicate_slug_rename_metadata_collision_and_bad_content(root):
    catalog.save(root, "skill", "writer", SKILL, "Test", [], True)
    with pytest.raises(ValueError, match="资源已存在"):
        catalog.save(root, "skill", "Writer", SKILL, "Test", [], True)
    with pytest.raises(ValueError, match="目录"):
        catalog.detail(root, "skill/Writer")
    with pytest.raises(ValueError, match="失效"):
        catalog.save(
            root, "skill", "writer", SKILL.replace("name: writing", "name: other"), "Test", [], False
        )
    with pytest.raises(ValueError, match="元数据"):
        catalog.save(root, "skill", "invalid", "# no metadata", "Test", [], True)
    with pytest.raises(ValueError, match="developer_instructions"):
        catalog.save(
            root, "subagent", "broken", 'name = "broken"\ndescription = "x"\n', "Test", [], True
        )
    with pytest.raises(ValueError, match="保留名称"):
        catalog.save(
            root, "subagent", "collision", AGENT.replace('"reviewer"', '"meta"'), "Test", [], True
        )
    assert len(catalog.inventory(root)[0]) == 1


def test_scan_and_import_full_skill_and_toml(root, tmp_path):
    folder = tmp_path.resolve() / "sources"
    skill = folder / "local-folder"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_bytes(SKILL.replace("\n", "\r\n").encode())
    (skill / "references").mkdir()
    (skill / "references" / "guide.pdf").write_bytes(b"%PDF-1.4\n")
    (skill / "scripts").mkdir()
    script = skill / "scripts" / "check.sh"
    script.write_bytes(b"#!/bin/sh\n")
    if os.name != "nt":
        script.chmod(0o755)
    (folder / "reviewer.toml").write_text(AGENT, encoding="utf-8")
    assert catalog.scan(folder, "skill") == catalog.scan(skill, "skill")
    assert catalog.scan(skill, "skill")[0]["name"] == "writing"
    assert not catalog.scan(folder, "subagent")[0]["error"]
    row = catalog.import_asset(root, skill, "skill", "writer", "文档", ["draft"])
    payload = root / row["source"]
    assert (payload / "references" / "guide.pdf").read_bytes() == b"%PDF-1.4\n"
    assert (payload / "SKILL.md").read_bytes() == (skill / "SKILL.md").read_bytes()
    assert catalog.detail(root, row["id"])["content"].endswith("\r\n")
    if os.name != "nt":
        assert (payload / "scripts" / "check.sh").stat().st_mode & 0o111
    assert script.is_file()
    agent = catalog.import_asset(root, folder / "reviewer.toml", "subagent", "review", "文档", [])
    assert (root / agent["source"]).read_text(encoding="utf-8") == AGENT
    assert (folder / "reviewer.toml").exists()


@pytest.mark.parametrize("blocked", [".git", ".env.local", "credentials.json", "private.key", ".ssh"])
def test_import_rejects_blocked_entries(root, tmp_path, blocked):
    skill = tmp_path.resolve() / "source"
    skill.mkdir()
    (skill / "SKILL.md").write_text(SKILL, encoding="utf-8")
    (skill / blocked).write_bytes(b"blocked")
    candidate = catalog.scan(skill, "skill")[0]
    assert candidate["error"]
    with pytest.raises(ValueError, match="不能导入"):
        catalog.import_asset(root, skill, "skill", "writer", "Test", [])
    assert catalog.inventory(root) == ([], [])
    assert (skill / blocked).exists()


def test_cache_files_are_excluded_from_import_and_inventory(root, tmp_path):
    skill = tmp_path / "source"
    skill.mkdir()
    (skill / "SKILL.md").write_text(SKILL, encoding="utf-8")
    (skill / "__pycache__").mkdir()
    (skill / "__pycache__" / "generated.pyc").write_bytes(b"cache")
    (skill / ".DS_Store").write_bytes(b"cache")
    assert not catalog.scan(skill, "skill")[0]["error"]
    row = catalog.import_asset(root, skill, "skill", "writer", "Test", [])
    payload = root / row["source"]
    assert not (payload / "__pycache__").exists()
    assert not (payload / ".DS_Store").exists()
    (payload / "__pycache__").mkdir()
    (payload / "__pycache__" / "generated.pyc").write_bytes(b"cache")
    (payload.parent / ".DS_Store").write_bytes(b"cache")
    assert not catalog.inventory(root)[1]
    assert catalog.detail(root, row["id"])["tree"] == ["SKILL.md"]


def symlink(link: Path, target: Path, *, directory=False):
    try:
        link.symlink_to(target, target_is_directory=directory)
    except (OSError, NotImplementedError):
        pytest.skip("Symlink creation unavailable on this test host")


def test_reject_source_links_and_managed_parent_links(root, tmp_path):
    external = tmp_path.resolve() / "external"
    external.mkdir()
    (external / "SKILL.md").write_text(SKILL, encoding="utf-8")
    alias = tmp_path.resolve() / "alias"
    symlink(alias, external, directory=True)
    assert catalog.scan(alias, "skill")[0]["error"]
    with pytest.raises(ValueError, match="符号链接"):
        catalog.import_asset(root, alias, "skill", "writer", "Test", [])

    symlink(external / "recursive-link", external, directory=True)
    with pytest.raises(ValueError, match="符号链接"):
        catalog.import_asset(root, external, "skill", "writer", "Test", [])

    symlink(root / "library", external, directory=True)
    with pytest.raises(ValueError, match="符号链接"):
        catalog.save(root, "skill", "writer", SKILL, "Test", [], True)
    assert not (external / "skill").exists()
    assets, issues = catalog.inventory(root)
    assert not assets and issues


def test_invalid_library_entry_reported_without_hiding_valid_ones(root):
    catalog.save(root, "skill", "writer", SKILL, "Document", [], True)
    broken = root / "library" / "skill" / "broken"
    broken.mkdir()
    (broken / "meta.toml").write_text('category = "Document"\ntags = []\n', encoding="utf-8")
    (broken / "bad").mkdir()
    (broken / "bad" / "SKILL.md").write_text("bad", encoding="utf-8")
    assets, issues = catalog.inventory(root)
    assert [row["id"] for row in assets] == ["skill/writer"]
    assert len(issues) == 1 and issues[0].startswith("skill/broken:")
    with pytest.raises(ValueError, match="无效资源"):
        catalog.export_snapshot(root, [], root / "catalog.sqlite", "commit")


def test_snapshot_contains_shared_catalog_and_omits_device_paths(root, tmp_path):
    asset = catalog.save(root, "skill", "writer", SKILL, "Document", ["draft"], True)
    target_path = str(tmp_path.resolve() / "instance-private-device")
    targets = [
        {"id": "global", "name": "Global", "path": None, "assignments": {"codex": [asset["id"]]}},
        {
            "id": "project",
            "name": "Project",
            "path": target_path,
            "assignments": {"claude": [asset["id"]]},
        },
    ]
    destination = root / "snapshot" / "catalog.sqlite"
    catalog.export_snapshot(root, targets, destination, "abc123")
    assert target_path.encode() not in destination.read_bytes()
    db = sqlite3.connect(destination.as_uri() + "?mode=ro", uri=True)
    try:
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert db.execute("PRAGMA user_version").fetchone() == (1,)
        assert dict(db.execute("SELECT key, value FROM metadata"))["commit"] == "abc123"
        assert db.execute("SELECT name FROM categories").fetchall() == [("Document",)]
        stored, tags = db.execute("SELECT source, tags FROM assets").fetchone()
        assert stored == asset["source"]
        assert json.loads(tags) == ["draft"]
        assert db.execute(
            "SELECT target_id, tool, asset_id FROM assignments ORDER BY target_id"
        ).fetchall() == [
            ("global", "codex", asset["id"]),
            ("project", "claude", asset["id"]),
        ]
        assert [info[1] for info in db.execute("PRAGMA table_info(targets)")] == ["id", "name"]
    finally:
        db.close()
    original = destination.read_bytes()
    targets[0]["assignments"]["codex"] = ["skill/not-present"]
    with pytest.raises(ValueError, match="快照"):
        catalog.export_snapshot(root, targets, destination, "broken")
    assert destination.read_bytes() == original
