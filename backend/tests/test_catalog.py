import json
import os
import sqlite3
import time
import tomllib
from pathlib import Path

import pytest
import tomli_w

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
    assert row["origin"] == "本地"
    assert row["imported_scope"] == row["summary"] == ""
    assert row["origin_tags"] == []
    assert row["upstream"] is None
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


def test_metadata_updates_preserve_payload_provenance_and_unknown_metadata(root):
    content = SKILL.replace("\n", "\r\n")
    row = catalog.save(root, "skill", "writer", content, "前端", ["React"], True)
    payload = root / row["source"]
    entry = payload / "SKILL.md"
    meta = payload.parent / "meta.toml"
    meta.write_text(
        meta.read_text(encoding="utf-8").replace('imported_scope = ""\n', ""), encoding="utf-8"
    )
    with meta.open("ab") as stream:
        stream.write(
            'origin = "Codex 全局"\norigin_tags = ["全局", ".agents/skills"]\n'
            'summary = "旧用途"\n[extra]\nversion = 1\n'.encode()
        )
    # A support file copied from a device with a future clock must not
    # prevent metadata edits from changing the asset's optimistic timestamp.
    supporting = payload / "script.py"
    supporting.write_bytes(b"print('ok')\n")
    future = time.time() + 86400
    os.utime(supporting, (future, future))
    initial = catalog.detail(root, row["id"])

    def file_state(path):
        info = path.stat()
        return path.read_bytes(), info.st_ino, info.st_mtime_ns

    payload_before = [file_state(path) for path in (entry, supporting)]
    changed = catalog.update_metadata(
        root, row["id"], " 设计 ", ["React", " UI ", "React"], " 页面布局 ", initial["updated_at"]
    )
    assert changed["category"] == "设计"
    assert changed["tags"] == ["React", "UI"]
    assert changed["summary"] == "页面布局"
    assert changed["origin"] == "本地"
    assert changed["imported_scope"] == "Codex 全局"
    assert changed["origin_tags"] == ["全局", ".agents/skills"]
    assert changed["updated_at"] != initial["updated_at"]
    assert tomllib.loads(meta.read_text(encoding="utf-8"))["extra"] == {"version": 1}
    stored = tomllib.loads(meta.read_text(encoding="utf-8"))
    assert stored["imported_scope"] == "Codex 全局"
    assert "origin" not in stored
    assert [file_state(path) for path in (entry, supporting)] == payload_before
    with pytest.raises(ValueError, match="资源已变更"):
        catalog.update_metadata(root, row["id"], "前端", [], "", initial["updated_at"])
    # The old save form may send normalized LF text and omit the new summary.
    saved = catalog.save(root, "skill", "writer", SKILL, "文档", [], False)
    assert saved["summary"] == "页面布局"
    assert saved["origin_tags"] == changed["origin_tags"]
    assert tomllib.loads(meta.read_text(encoding="utf-8"))["extra"] == {"version": 1}
    assert [file_state(path) for path in (entry, supporting)] == payload_before
    # Repeating an identical metadata mutation is a no-op for the timestamp.
    repeated = catalog.update_metadata(root, row["id"], "文档", [], "页面布局", saved["updated_at"])
    assert repeated["updated_at"] == saved["updated_at"]


def test_legacy_subagent_metadata_is_read_without_rewriting_files(root):
    row = catalog.save(
        root, "subagent", "reviewer", AGENT, "Codex 全局", ["全局", ".codex/agents"], True
    )
    payload = root / row["source"]
    meta = payload.parent / "meta.toml"
    meta.write_text(
        meta.read_text(encoding="utf-8").replace('imported_scope = ""\n', ""), encoding="utf-8"
    )
    before = payload.read_bytes(), payload.stat().st_ino, payload.stat().st_mtime_ns, meta.read_bytes()
    assert tomllib.loads(meta.read_text(encoding="utf-8"))["category"] == "Codex 全局"
    row = catalog.inventory(root)[0][0]
    item = catalog.detail(root, row["id"])
    assert item["origin"] == "本地"
    assert item["imported_scope"] == "Codex 全局"
    assert item["origin_tags"] == ["全局", ".codex/agents"]
    assert item["category"] == "未分类"
    assert item["tags"] == [] and item["summary"] == ""
    snapshot = root / "catalog.sqlite"
    catalog.export_snapshot(root, [], snapshot, "legacy")
    db = sqlite3.connect(snapshot)
    try:
        category, origin, imported_scope, tags, origin_tags, summary = db.execute(
            "SELECT category, origin, imported_scope, tags, origin_tags, summary FROM assets"
        ).fetchone()
        assert category == item["category"] and origin == item["origin"]
        assert imported_scope == item["imported_scope"]
        assert json.loads(tags) == item["tags"] and json.loads(origin_tags) == item["origin_tags"]
        assert summary == item["summary"]
    finally:
        db.close()
    assert (
        payload.read_bytes(),
        payload.stat().st_ino,
        payload.stat().st_mtime_ns,
        meta.read_bytes(),
    ) == before
    updated = catalog.update_metadata(
        root, row["id"], "软件工程", ["审查"], "审查代码变更", item["updated_at"]
    )
    assert updated["origin"] == item["origin"]
    assert updated["imported_scope"] == item["imported_scope"]
    stored = tomllib.loads(meta.read_text(encoding="utf-8"))
    assert stored["imported_scope"] == item["imported_scope"]
    assert "origin" not in stored
    assert "origin_tags" not in stored
    assert (payload.read_bytes(), payload.stat().st_ino, payload.stat().st_mtime_ns) == before[:3]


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
    assert agent["summary"] == ""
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
    asset = catalog.save(root, "skill", "writer", SKILL, "Document", ["draft"], True, summary="撰写文档")
    meta = (root / asset["source"]).parent / "meta.toml"
    meta.write_text(
        meta.read_text(encoding="utf-8").replace('imported_scope = ""\n', ""), encoding="utf-8"
    )
    with meta.open("ab") as stream:
        stream.write('origin = "项目"\norigin_tags = ["测试"]\n'.encode())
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
        assert db.execute("PRAGMA user_version").fetchone() == (4,)
        assert dict(db.execute("SELECT key, value FROM metadata"))["schema_version"] == "4"
        assert dict(db.execute("SELECT key, value FROM metadata"))["commit"] == "abc123"
        assert db.execute("SELECT name FROM categories").fetchall() == [("Document",)]
        stored, tags, origin, origin_tags, imported_scope, summary = db.execute(
            "SELECT source, tags, origin, origin_tags, imported_scope, summary FROM assets"
        ).fetchone()
        assert stored == asset["source"]
        assert json.loads(tags) == ["draft"]
        assert origin == "本地" and json.loads(origin_tags) == ["测试"]
        assert imported_scope == "项目"
        assert summary == "撰写文档"
        assert json.loads(db.execute("SELECT upstream FROM assets").fetchone()[0]) is None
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


UPSTREAM = {
    "provider": "github",
    "repo": "owner/repository",
    "channel": "default",
    "path": "skills/original-folder",
    "revision": "abc",
    "ref": "main",
    "digest": "baseline",
    "modified": False,
}


def create_upstream(root, slug, coordinates, content=SKILL, **metadata):
    resource = root / "library" / "skill" / slug
    resource.mkdir(parents=True)
    (resource / "meta.toml").write_text(
        tomli_w.dumps({"category": "设计", "tags": ["UI"], "upstream": coordinates, **metadata}),
        encoding="utf-8",
    )
    payload = catalog.upstream_path(root, coordinates)
    payload.mkdir(parents=True, exist_ok=True)
    (payload / "SKILL.md").write_bytes(content.encode())
    return resource, payload


@pytest.mark.parametrize(
    ("provider", "repo", "old_origin", "new_scope", "expected_origin", "expected_scope"),
    [
        ("github", "owner/repository", "Owner/Repository", None, "GitHub", ""),
        ("github", "owner/repository", "Stellar-Enclosure", None, "GitHub", "Stellar-Enclosure"),
        ("skillhub", "@team/writing", "SkillHub", None, "SkillHub", ""),
        ("skillhub", "@team/writing", "elderlywatch", "Codex 全局", "SkillHub", "Codex 全局"),
    ],
)
def test_provider_origin_and_legacy_scope_are_separate(
    root, provider, repo, old_origin, new_scope, expected_origin, expected_scope
):
    metadata = {"origin": old_origin}
    if new_scope is not None:
        metadata["imported_scope"] = new_scope
    resource, _ = create_upstream(
        root, "writer", {**UPSTREAM, "provider": provider, "repo": repo}, **metadata
    )
    meta = resource / "meta.toml"
    before = meta.read_bytes()
    asset = catalog.detail(root, "skill/writer")
    assert asset["origin"] == expected_origin
    assert asset["imported_scope"] == expected_scope
    assert meta.read_bytes() == before
    updated = catalog.update_metadata(root, asset["id"], "设计", ["UI"], "用途", asset["updated_at"])
    assert updated["origin"] == expected_origin
    assert updated["imported_scope"] == expected_scope
    stored = tomllib.loads(meta.read_text(encoding="utf-8"))
    assert stored["imported_scope"] == expected_scope
    assert "origin" not in stored
    assert "origin_tags" not in stored


def test_upstream_path_accepts_missing_directories_and_skillhub_scope(root):
    github = catalog.upstream_path(root, UPSTREAM)
    assert github == root / "library/github/owner/repository/default/skills/original-folder"
    assert not github.exists()
    scoped = catalog.upstream_path(root, {"provider": "skillhub", "repo": "@team/writing"})
    assert scoped == root / "library/skillhub/@team/writing/default"
    simple = catalog.upstream_path(
        root,
        {"provider": "skillhub", "repo": "writing", "channel": "stellar", "path": ".agents/skills/foo"},
    )
    assert simple == root / "library/skillhub/writing/stellar/.agents/skills/foo"
    assert not simple.exists()


@pytest.mark.parametrize(
    "changes",
    [
        {"provider": ["github"]},
        {"provider": "../github"},
        {"repo": "owner/repository/extra"},
        {"repo": "/owner/repository"},
        {"repo": "owner/.."},
        {"repo": "owner/.git"},
        {"provider": "skillhub", "repo": "owner/repository"},
        {"provider": "skillhub", "repo": "@"},
        {"channel": "../default"},
        {"channel": "node_modules"},
        {"path": "/absolute"},
        {"path": "nested/../escape"},
        {"path": "nested//escape"},
        {"path": "nested\\escape"},
        {"path": "nested/.git/escape"},
        {"path": "nested/NUL"},
        {"path": "nested/C:escape"},
        {"path": "nested/trailing."},
    ],
)
def test_upstream_path_rejects_invalid_coordinates(root, changes):
    with pytest.raises(ValueError):
        catalog.upstream_path(root, {**UPSTREAM, **changes})
    assert not (root / "library").exists()


def test_upstream_payload_metadata_and_deletion_preserve_group_siblings(root):
    coordinates = {**UPSTREAM, "custom": "keep"}
    resource, payload = create_upstream(
        root, "writer", coordinates, origin="项目", origin_tags=["stellar"], summary="页面布局"
    )
    other_resource, other_payload = create_upstream(
        root,
        "other",
        {**UPSTREAM, "path": "skills/second"},
        SKILL.replace("name: writing", "name: second"),
    )
    supporting = payload / "check.py"
    supporting.write_bytes(b"print('ok')")
    item = catalog.detail(root, "skill/writer")
    assert item["name"] == "writing"
    assert item["source"] == payload.relative_to(root).as_posix()
    assert item["upstream"] == UPSTREAM
    assert item["tree"] == ["SKILL.md", "check.py"]
    before = (payload / "SKILL.md").stat().st_ino
    patched = catalog.update_metadata(
        root, item["id"], "前端", ["React"], "页面优化", item["updated_at"]
    )
    assert patched["upstream"] == item["upstream"]
    assert (payload / "SKILL.md").stat().st_ino == before
    assert (
        tomllib.loads((resource / "meta.toml").read_text(encoding="utf-8"))["upstream"]["custom"]
        == "keep"
    )
    with pytest.raises(ValueError, match="失效"):
        catalog.save(
            root, "skill", "writer", SKILL.replace("name: writing", "name: different"), "前端", [], False
        )
    with pytest.raises(ValueError, match="向上游提交"):
        catalog.save(root, "skill", "writer", SKILL + "new instruction", "前端", [], False)
    assert catalog.detail(root, item["id"])["content"] == SKILL
    assert supporting.read_bytes() == b"print('ok')"
    output = root / "snapshot.sqlite"
    catalog.export_snapshot(root, [], output, "test")
    db = sqlite3.connect(output)
    try:
        value = db.execute("SELECT upstream FROM assets WHERE id='skill/writer'").fetchone()[0]
        assert json.loads(value) == item["upstream"]
    finally:
        db.close()
    other_before = (other_payload / "SKILL.md").read_bytes()
    catalog.remove(root, "skill/writer")
    assert not payload.exists() and not resource.exists()
    assert (other_payload / "SKILL.md").read_bytes() == other_before
    assert other_resource.is_dir()
    backups = list((root / ".local/trash").glob("skill-writer-*"))
    assert len(backups) == 1
    assert (backups[0] / "payload/check.py").read_bytes() == b"print('ok')"
    assert (backups[0] / "metadata/meta.toml").is_file()
    assert [item["id"] for item in catalog.inventory(root)[0]] == ["skill/other"]


@pytest.mark.parametrize(
    "other_path",
    ["skills/original-folder", "skills/ORIGINAL-FOLDER", "skills", "skills/original-folder/nested"],
)
def test_upstream_rejects_duplicate_and_overlapping_payloads(root, other_path):
    first_resource, first_payload = create_upstream(root, "writer", UPSTREAM)
    second_resource, second_payload = create_upstream(root, "other", {**UPSTREAM, "path": other_path})
    assets, issues = catalog.inventory(root)
    assert not assets and len(issues) == 2
    assert all("上游资源路径与其他资源重叠" in issue for issue in issues)
    for asset_id in ("skill/writer", "skill/other"):
        with pytest.raises(ValueError, match="路径与其他资源重叠"):
            catalog.detail(root, asset_id)
        with pytest.raises(ValueError, match="路径与其他资源重叠"):
            catalog.remove(root, asset_id)
    assert all(
        path.exists() for path in (first_resource, first_payload, second_resource, second_payload)
    )
    assert not (root / ".local/trash").exists()


def test_upstream_root_removal_preserves_other_channel(root):
    _, root_payload = create_upstream(root, "writer", {**UPSTREAM, "path": ""})
    _, other_payload = create_upstream(root, "other", {**UPSTREAM, "channel": "stellar", "path": ""})
    catalog.remove(root, "skill/writer")
    assert not root_payload.exists()
    assert other_payload.is_dir()
    assert other_payload.parent == root_payload.parent
    assert [item["id"] for item in catalog.inventory(root)[0]] == ["skill/other"]


def test_upstream_invalid_claim_still_protects_overlapping_valid_resource(root):
    resource, payload = create_upstream(root, "writer", UPSTREAM)
    create_upstream(root, "other", {**UPSTREAM, "modified": "false"})
    with pytest.raises(ValueError, match="路径与其他资源重叠"):
        catalog.remove(root, "skill/writer")
    assert resource.exists() and payload.exists()


def test_skill_with_inline_colon_in_description_preserves_upstream_bytes(root):
    text = "---\nname: css\ndescription: Set `scroll-behavior: smooth` for CSS\n---\n"
    saved = catalog.save(root, "skill", "css", text, "前端", [], True, group="自用")
    assert saved["description"] == "Set `scroll-behavior: smooth` for CSS"
    assert saved["group"] == "自用"
    assert catalog.detail(root, saved["id"])["content"] == text
    with pytest.raises(ValueError):
        catalog.save(root, "skill", "css-copy", text, "前端", [], True)
    # A broken mapping elsewhere is still invalid.
    with pytest.raises(ValueError):
        catalog.save(root, "skill", "bad", text.replace("name: css", "name: css: bad"), "前端", [], True)


def test_duplicate_local_import_cannot_bypass_install_name_with_a_different_slug(root, tmp_path):
    catalog.save(root, "subagent", "local", AGENT, "编程", [], True)
    path = tmp_path.resolve() / "another.toml"
    path.write_text(AGENT, encoding="utf-8")
    with pytest.raises(ValueError, match="同名资源"):
        catalog.import_asset(root, path, "subagent", "other", "编程", [])
