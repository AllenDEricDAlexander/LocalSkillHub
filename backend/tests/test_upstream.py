import json
import os
import tomllib
from pathlib import Path

import pytest
import tomli_w

from hub import catalog, upstream


def skill(name, body="text"):
    return f"---\nname: {name}\ndescription: Test {name}\n---\n{body}\n".encode()


def agent(name, instructions="review"):
    return (
        f'name = "{name}"\ndescription = "Test {name}"\n'
        f"developer_instructions = {json.dumps(instructions)}\n"
    ).encode()


@pytest.fixture
def repo(tmp_path):
    root = tmp_path.resolve() / "hub"
    root.mkdir()
    return root


@pytest.fixture
def provider(monkeypatch):
    class Provider:
        def __init__(self):
            self.files = {}
            self.revision = "a" * 40
            self.calls = []

        def fetch(self, provider, repo, ref, destination, paths=None):
            self.calls.append((provider, repo, ref, paths))
            for name, content in self.files.items():
                if paths is not None and not any(
                    not path or name == path or name.startswith(path + "/") for path in paths
                ):
                    continue
                file = destination / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(content)
            return self.revision

    fake = Provider()
    monkeypatch.setattr(upstream.upstream_fetch, "fetch", fake.fetch)
    return fake


def _rows(plan):
    return {item["path"]: item for item in plan["items"]}


def _meta(root, asset_id):
    return root / "library" / asset_id / "meta.toml"


def _apply(root, plan, paths=None, **kwargs):
    keys = [row["key"] for row in plan["items"] if paths is None or row["path"] in paths]
    return upstream.apply(root, plan["token"], keys, **kwargs)


def _assert_inventory(root):
    rows, issues = catalog.inventory(root)
    assert not issues
    assert not any(path.is_symlink() for path in root.rglob("*"))
    return rows


def test_new_import_keeps_group_paths_and_uses_distinct_id(repo, provider):
    local = catalog.save(
        repo, "skill", "example", skill("local-example", "local").decode(), "前端", [], True
    )
    provider.files = {
        "skills/example/SKILL.md": skill("example", "remote"),
        "skills/example/subskills/inner/SKILL.md": skill("inner"),
        "skills/example/assets/a.bin": b"\x00\x01",
        ".agents/skills/nested/SKILL.md": skill("nested"),
    }
    targets = repo / "targets"
    targets.mkdir()
    (targets / "global.toml").write_bytes(b"existing configuration")
    plan = upstream.preview(repo, "github", "owner/project", "default")
    rows = _rows(plan)
    assert set(rows) == {".agents/skills/nested", "skills/example"}
    first = rows["skills/example"]
    assert first["asset_id"] != local["id"]
    assert first["status"] == "new" and first["added"] == 3
    assert _assert_inventory(repo) == [local]
    result = _apply(repo, plan, ["skills/example"])
    assert result["applied"] == 1
    assert (repo / result["backup"] / "preview.json").is_file()
    assert (targets / "global.toml").read_bytes() == b"existing configuration"
    remote = catalog.detail(repo, first["asset_id"])
    assert remote["source"] == "library/github/owner/project/default/skills/example"
    assert remote["origin"] == "GitHub"
    assert remote["imported_scope"] == ""
    metadata = tomllib.loads(_meta(repo, remote["id"]).read_text(encoding="utf-8"))
    assert "origin" not in metadata and "origin_tags" not in metadata
    assert remote["category"] == "未分类" and remote["tags"] == []
    assert remote["upstream"]["revision"] == provider.revision
    assert remote["upstream"]["digest"] == upstream.digest(repo / remote["source"])
    assert (repo / remote["source"] / "subskills/inner/SKILL.md").read_bytes() == skill("inner")
    assert (repo / local["source"] / "SKILL.md").read_bytes() == skill("local-example", "local")
    assert len(_assert_inventory(repo)) == 2
    with pytest.raises(ValueError, match="失效"):
        _apply(repo, plan, ["skills/example"])


def test_update_preserves_catalog_metadata_and_backup(repo, provider):
    provider.files = {"skills/x/SKILL.md": skill("x", "before"), "skills/x/old.txt": b"old"}
    first = upstream.preview(repo, "github", "UP/Repo", "stellar", "main")
    _apply(repo, first)
    asset_id = first["items"][0]["asset_id"]
    original = catalog.detail(repo, asset_id)
    meta = _meta(repo, asset_id)
    catalog.update_metadata(repo, asset_id, "前端", ["UI"], "用途", original["updated_at"])
    meta.write_text(
        meta.read_text(encoding="utf-8").replace('imported_scope = ""', 'origin = "Stellar-Enclosure"'),
        encoding="utf-8",
    )
    with meta.open("a", encoding="utf-8") as stream:
        stream.write('\n[custom]\nlabel = "keep"\n')
    old_metadata = meta.read_bytes()
    provider.revision = "b" * 40
    provider.files = {"skills/x/SKILL.md": skill("x", "after"), "skills/x/new.txt": b"new"}
    plan = upstream.preview(repo, "github", "up/repo", "stellar")
    assert provider.calls[-1] == ("github", "UP/Repo", "main", None)
    row = plan["items"][0]
    assert row["asset_id"] == asset_id
    assert (row["status"], row["added"], row["removed"], row["changed"]) == ("update", 1, 1, 1)
    result = _apply(repo, plan)
    destination = repo / original["source"]
    backup = repo / result["backup"] / original["slug"]
    assert (backup / "payload/SKILL.md").read_bytes() == skill("x", "before")
    assert (backup / "payload/old.txt").read_bytes() == b"old"
    assert (backup / "meta.toml").read_bytes() == old_metadata
    updated = catalog.detail(repo, asset_id)
    assert updated["source"] == original["source"]
    assert updated["category"] == "前端" and updated["tags"] == ["UI"] and updated["summary"] == "用途"
    stored = tomllib.loads(meta.read_text(encoding="utf-8"))
    assert stored["custom"] == {"label": "keep"}
    assert stored["imported_scope"] == updated["imported_scope"] == "Stellar-Enclosure"
    assert updated["origin"] == "GitHub"
    assert "origin" not in stored
    assert updated["upstream"]["revision"] == provider.revision
    assert updated["upstream"]["modified"] is False
    assert (destination / "SKILL.md").read_bytes() == skill("x", "after")
    assert (destination / "new.txt").is_file() and not (destination / "old.txt").exists()
    assert upstream.preview(repo, "github", "UP/Repo", "stellar")["items"][0]["status"] == "same"
    _assert_inventory(repo)


def test_tracking_other_release_requires_an_independent_group(repo, provider):
    provider.files = {"x/SKILL.md": skill("x")}
    preview = upstream.preview(repo, "github", "up/repo", ref="stable")
    _apply(repo, preview)
    with pytest.raises(ValueError, match="其他组别"):
        upstream.preview(repo, "github", "up/repo", ref="dev")
    assert len(provider.calls) == 1
    development = upstream.preview(repo, "github", "up/repo", channel="development", ref="dev")
    row = development["items"][0]
    assert row["status"] == "conflict" and "同名资源 skill/x" in row["reason"]
    with pytest.raises(ValueError, match="不可应用"):
        _apply(repo, development)
    provider.files = {"y/SKILL.md": skill("y")}
    development = upstream.preview(repo, "github", "up/repo", channel="development", ref="dev")
    assert development["items"][0]["status"] == "new"
    _apply(repo, development)
    items, issues = catalog.inventory(repo)
    assert not issues
    assert {a["upstream"]["ref"] for a in items} == {"dev", "stable"}


def test_selected_update_overwrites_local_changes_and_rechecks_metadata(repo, provider):
    provider.files = {"x/SKILL.md": skill("x")}
    entered = upstream.preview(repo, "github", "up/repo")
    _apply(repo, entered)
    asset = catalog.detail(repo, entered["items"][0]["asset_id"])
    payload = repo / asset["source"] / "SKILL.md"
    payload.write_bytes(skill("x", "my customization"))
    provider.files["x/SKILL.md"] = skill("x", "upstream change")
    plan = upstream.preview(repo, "github", "up/repo")
    assert plan["items"][0]["status"] == "update"
    assert plan["items"][0]["sync_metadata"] is False
    current = catalog.detail(repo, asset["id"])
    catalog.update_metadata(repo, asset["id"], "设计", ["UX"], "", current["updated_at"])
    with pytest.raises(ValueError, match="发生变化"):
        _apply(repo, plan)
    assert payload.read_bytes() == skill("x", "my customization")
    next_plan = upstream.preview(repo, "github", "up/repo")
    result = _apply(repo, next_plan)
    assert result["applied"] == 1 and result["synced"] == 0
    backup = repo / result["backup"] / asset["slug"] / "payload/SKILL.md"
    assert backup.read_bytes() == skill("x", "my customization")
    assert payload.read_bytes() == skill("x", "upstream change")
    assert catalog.detail(repo, asset["id"])["category"] == "设计"
    _assert_inventory(repo)


def test_registered_only_missing_and_name_conflict(repo, provider):
    provider.files = {"skills/x/SKILL.md": skill("x"), "skills/y/SKILL.md": skill("y")}
    plan = upstream.preview(repo, "github", "up/repo")
    _apply(repo, plan)
    provider.files = {
        "skills/x/SKILL.md": skill("renamed"),
        "new/z/SKILL.md": skill("z"),
    }
    check = upstream.preview(repo, "github", "up/repo", registered_only=True)
    assert provider.calls[-1][-1] == ["skills/x", "skills/y"]
    assert {(item["path"], item["status"]) for item in check["items"]} == {
        ("skills/x", "conflict"),
        ("skills/y", "missing"),
    }
    with pytest.raises(ValueError, match="不可应用"):
        _apply(repo, check, allow_modified=True)
    assert len(_assert_inventory(repo)) == 2
    discovery = upstream.preview(repo, "github", "up/repo")
    assert _rows(discovery)["new/z"]["status"] == "new"


def test_invalid_yaml_and_unregistered_collision_are_individual_conflicts(repo, provider):
    destination = repo / "library/github/up/repo/default/occupied"
    destination.mkdir(parents=True)
    (destination / "note.txt").write_bytes(b"private")
    provider.files = {
        "occupied/SKILL.md": skill("occupied"),
        "broken/SKILL.md": b"---\nname: broken\ndescription: [\n---\n",
        "valid/SKILL.md": skill("valid"),
    }
    plan = upstream.preview(repo, "github", "up/repo")
    assert [(row["path"], row["status"]) for row in plan["items"]] == [
        ("broken", "conflict"),
        ("occupied", "conflict"),
        ("valid", "new"),
    ]
    _apply(repo, plan, ["valid"])
    assert (destination / "note.txt").read_bytes() == b"private"
    assert len(_assert_inventory(repo)) == 1


def test_cache_tampering_expiry_and_discard(repo, provider, monkeypatch):
    provider.files = {"SKILL.md": skill("single")}
    plan = upstream.preview(repo, "skillhub", "@example/single")
    cache = repo / ".local" / upstream.PREVIEWS / plan["token"]
    (cache / "download/SKILL.md").write_bytes(skill("single", "tampered"))
    with pytest.raises(ValueError, match="发生变化"):
        _apply(repo, plan)
    assert upstream.discard(repo, plan["token"]) == {"discarded": True}
    assert upstream.discard(repo, plan["token"]) == {"discarded": False}
    plan = upstream.preview(repo, "skillhub", "@example/single")
    cache = repo / ".local" / upstream.PREVIEWS / plan["token"]
    manifest = json.loads((cache / "preview.json").read_text(encoding="utf-8"))
    monkeypatch.setattr(upstream.time, "time", lambda: manifest["created"] + upstream.PREVIEW_TTL + 1)
    with pytest.raises(ValueError, match="过期"):
        _apply(repo, plan)
    assert upstream.discard(repo, plan["token"]) == {"discarded": True}
    assert _assert_inventory(repo) == []


def test_rollback_after_partial_batch(repo, provider, monkeypatch):
    provider.files = {"x/SKILL.md": skill("x", "original")}
    first = upstream.preview(repo, "github", "up/repo")
    _apply(repo, first)
    initial = catalog.detail(repo, "skill/x")
    meta_before = _meta(repo, initial["id"]).read_bytes()
    provider.files = {"x/SKILL.md": skill("x", "new"), "y/SKILL.md": skill("y")}
    plan = upstream.preview(repo, "github", "up/repo")
    original_rename = Path.rename

    def fail_on_second_metadata(path, destination):
        if path.name == "meta.toml" and path.parent.name == "y" and path.parent.parent.name == "stage":
            raise OSError("injected rename failure")
        return original_rename(path, destination)

    monkeypatch.setattr(Path, "rename", fail_on_second_metadata)
    with pytest.raises(ValueError, match="injected rename failure"):
        _apply(repo, plan)
    assert (repo / initial["source"] / "SKILL.md").read_bytes() == skill("x", "original")
    assert _meta(repo, initial["id"]).read_bytes() == meta_before
    assert not _meta(repo, "skill/y").parent.exists()
    assert not (repo / "library/github/up/repo/default/y").exists()
    assert len(_assert_inventory(repo)) == 1


def test_digest_ignores_cache_and_timestamps(repo):
    payload = repo / "skill"
    payload.mkdir()
    entry = payload / "SKILL.md"
    entry.write_bytes(skill("example"))
    before = upstream.digest(payload)
    os.utime(entry, (0, 0))
    (payload / "__pycache__").mkdir()
    (payload / "__pycache__/file.pyc").write_bytes(b"cache")
    assert upstream.digest(payload) == before
    (payload / "reference.md").write_bytes(b"reference")
    assert upstream.digest(payload) != before


@pytest.mark.parametrize("repo_id,channel", [("../evil", "default"), ("safe/repo", "../escape")])
def test_reject_unsafe_source_before_fetch(repo, provider, repo_id, channel):
    with pytest.raises(ValueError):
        upstream.preview(repo, "github", repo_id, channel)
    assert provider.calls == []
    assert not (repo / ".local").exists()
    with pytest.raises(ValueError):
        upstream.discard(repo, "../escape")


def test_managed_parent_payload_prevents_nested_import(repo, provider):
    provider.files = {"SKILL.md": skill("outer")}
    outer = upstream.preview(repo, "github", "up/repo")
    _apply(repo, outer)
    provider.files = {"nested/SKILL.md": skill("inner")}
    plan = upstream.preview(repo, "github", "up/repo")
    assert {(row["path"], row["status"]) for row in plan["items"]} == {
        ("", "missing"),
        ("nested", "conflict"),
    }
    assert len(_assert_inventory(repo)) == 1


def test_invalid_outer_does_not_hide_valid_nested_skill(repo, provider):
    provider.files = {
        "SKILL.md": b"invalid wrapper",
        "skills/nested/SKILL.md": skill("nested"),
    }
    plan = upstream.preview(repo, "github", "up/repo")
    rows = _rows(plan)
    assert rows[""]["status"] == "conflict"
    assert rows["skills/nested"]["status"] == "new"
    _apply(repo, plan, ["skills/nested"])
    assert len(_assert_inventory(repo)) == 1


def test_selected_update_replaces_a_recorded_customization(repo, provider):
    provider.files = {"SKILL.md": skill("outer")}
    first = upstream.preview(repo, "github", "up/repo")
    _apply(repo, first)
    meta = _meta(repo, first["items"][0]["asset_id"])
    text = meta.read_text(encoding="utf-8")
    meta.write_text(text.replace("modified = false", "modified = true"), encoding="utf-8")
    provider.files["SKILL.md"] = skill("outer", "update")
    plan = upstream.preview(repo, "github", "up/repo")
    assert plan["items"][0]["status"] == "update"
    result = _apply(repo, plan, allow_modified=False)
    assert result["applied"] == 1 and result["synced"] == 0
    asset = catalog.detail(repo, first["items"][0]["asset_id"])
    assert not asset["upstream"]["modified"]
    assert (repo / asset["source"] / "SKILL.md").read_bytes() == skill("outer", "update")
    assert len(_assert_inventory(repo)) == 1


@pytest.mark.parametrize("kind", ["skill", "subagent"])
def test_upstream_discovery_blocks_duplicate_resource_names(repo, provider, kind):
    files = (
        {"a/SKILL.md": skill("reviewer"), "b/SKILL.md": skill("Reviewer")}
        if kind == "skill"
        else {"agents/a.toml": agent("reviewer"), "agents/b.toml": agent("Reviewer")}
    )
    provider.files = files
    # A name in the other resource kind remains legitimate.
    other_kind = "subagent" if kind == "skill" else "skill"
    other_payload = agent("reviewer") if kind == "skill" else skill("reviewer")
    catalog.save(repo, other_kind, "reviewer", other_payload.decode(), "测试", [], True)
    preview = upstream.preview(repo, "github", "up/repo", kind=kind)
    first, second = preview["items"]
    assert first["status"] == "new"
    assert second["status"] == "conflict" and "同名资源" in second["reason"]
    _apply(repo, preview, [first["path"]])
    other_source = upstream.preview(repo, "github", "other/repo", kind=kind)
    assert all(row["status"] == "conflict" for row in other_source["items"])
    assert len(_assert_inventory(repo)) == 2


def test_subagent_upstream_discovery_update_sync_and_invalid_definition(repo, provider):
    provider.files = {
        "agents/review.toml": agent("reviewer"),
        "settings.toml": b'base_url = "example"\n',
        "broken.toml": b"bad = [",
        "secrets.toml": agent("secret"),
        "skills/test/SKILL.md": skill("test"),
    }
    with pytest.raises(ValueError, match="仅支持 GitHub"):
        upstream.preview(repo, "skillhub", "owner/package", kind="subagent")
    preview = upstream.preview(repo, "github", "up/repo", kind="subagent")
    assert preview["kind"] == "subagent"
    assert [(row["path"], row["status"]) for row in preview["items"]] == [
        ("agents/review.toml", "new"),
    ]
    first = _apply(repo, preview)
    assert first["applied"] == 1 and first["synced"] == 0
    row = catalog.detail(repo, "subagent/reviewer")
    payload = repo / row["source"]
    assert payload == repo / "library/github/up/repo/default/agents/review.toml"
    assert payload.is_file() and payload.read_bytes() == agent("reviewer")
    assert row["upstream"]["digest"] == upstream.digest(payload)
    assert "kind" not in tomllib.loads(_meta(repo, row["id"]).read_text())["upstream"]
    assert upstream.preview(repo, "github", "up/repo")["items"][0]["status"] == "new"
    catalog.update_metadata(repo, row["id"], "测试", ["审查"], "用途", row["updated_at"])
    payload.write_bytes(agent("reviewer", "local change"))
    provider.files["agents/review.toml"] = agent("reviewer", "upstream change")
    provider.revision = "b" * 40
    update = upstream.preview(repo, "github", "up/repo", kind="subagent", registered_only=True)
    assert provider.calls[-1][-1] == ["agents/review.toml"]
    assert update["items"][0]["status"] == "update" and update["items"][0]["changed"] == 1
    result = _apply(repo, update)
    assert result["applied"] == 1
    assert (repo / result["backup"] / "reviewer/payload").read_bytes() == agent(
        "reviewer", "local change"
    )
    assert payload.read_bytes() == agent("reviewer", "upstream change")
    row = catalog.detail(repo, row["id"])
    assert row["category"] == "测试" and row["tags"] == ["审查"] and row["summary"] == "用途"
    assert row["upstream"]["revision"] == provider.revision
    provider.revision = "c" * 40
    next_preview = upstream.preview(repo, "github", "up/repo", kind="subagent", registered_only=True)
    assert next_preview["items"][0]["status"] == "same"
    assert next_preview["items"][0]["sync_metadata"]
    file_stat = payload.stat()
    assert _apply(repo, next_preview)["synced"] == 1
    assert payload.stat().st_ino == file_stat.st_ino
    assert payload.stat().st_mtime_ns == file_stat.st_mtime_ns
    provider.files["agents/review.toml"] = b"invalid = ["
    invalid = upstream.preview(repo, "github", "up/repo", kind="subagent")
    assert invalid["items"][0]["status"] == "conflict"
    with pytest.raises(ValueError, match="不可应用"):
        _apply(repo, invalid)
    del provider.files["agents/review.toml"]
    missing = upstream.preview(repo, "github", "up/repo", kind="subagent", registered_only=True)
    assert missing["items"][0]["status"] == "missing"
    with pytest.raises(ValueError, match="不可应用"):
        _apply(repo, missing)
    assert payload.read_bytes() == agent("reviewer", "upstream change")


@pytest.mark.parametrize("kind", ["skill", "subagent"])
def test_upstream_fork_pulls_into_original_physical_location(repo, provider, kind):
    old_path = "skills/review" if kind == "skill" else "agents/old.toml"
    fork_path = "custom/review" if kind == "skill" else "custom/new.toml"
    definition = skill if kind == "skill" else agent
    old_file = old_path + "/SKILL.md" if kind == "skill" else old_path
    fork_file = fork_path + "/SKILL.md" if kind == "skill" else fork_path
    provider.files = {old_file: definition("reviewer", "original")}
    before = upstream.preview(repo, "github", "origin/repo", kind=kind)
    _apply(repo, before)
    asset_id = before["items"][0]["asset_id"]
    asset = catalog.detail(repo, asset_id)
    meta = _meta(repo, asset_id)
    metadata = tomllib.loads(meta.read_text(encoding="utf-8"))
    physical = metadata["upstream"].copy()
    metadata["managed_source"] = physical
    metadata["upstream"] = {
        **physical,
        "repo": "fork/repo",
        "channel": "custom",
        "path": fork_path,
        "revision": "",
        "digest": "",
    }
    meta.write_text(tomli_w.dumps(metadata), encoding="utf-8")
    local = repo / asset["source"]
    payload = local / "SKILL.md" if kind == "skill" else local
    provider.revision = "c" * 40
    provider.files = {fork_file: definition("reviewer", "fork update")}
    preview = upstream.preview(repo, "github", "fork/repo", "custom", kind=kind, registered_only=True)
    assert preview["items"][0]["status"] == "update"
    result = _apply(repo, preview)
    assert result["applied"] == 1
    assert payload.read_bytes() == definition("reviewer", "fork update")
    assert not (repo / "library/github/fork").exists()
    updated = catalog.detail(repo, asset_id)
    assert updated["source"] == asset["source"]
    assert updated["upstream"]["repo"] == "fork/repo"
    assert updated["upstream"]["path"] == fork_path
    assert updated["upstream"]["revision"] == provider.revision
    assert tomllib.loads(meta.read_text(encoding="utf-8"))["managed_source"] == physical


def test_install_name_alias_preserves_the_exact_upstream_payload(repo, provider):
    provider.files = {"skills/devtools/SKILL.md": skill("devtools")}
    preview = upstream.preview(repo, "github", "up/repo")
    _apply(repo, preview)
    meta = _meta(repo, "skill/devtools")
    metadata = tomllib.loads(meta.read_text(encoding="utf-8"))
    metadata["install_name"] = "devtools-legacy"
    meta.write_text(tomli_w.dumps(metadata), encoding="utf-8")
    provider.revision = "b" * 40
    provider.files["skills/devtools/SKILL.md"] = skill("devtools", "new")
    update = upstream.preview(repo, "github", "up/repo", registered_only=True)
    assert update["items"][0]["name"] == "devtools-legacy"
    assert update["items"][0]["status"] == "update"
    _apply(repo, update)
    asset = catalog.detail(repo, "skill/devtools")
    assert asset["name"] == "devtools-legacy" and asset["payload_name"] == "devtools"
    assert (repo / asset["source"] / "SKILL.md").read_bytes() == skill("devtools", "new")
    assert upstream.preview(repo, "github", "up/repo")["items"][0]["status"] == "same"
    other = upstream.preview(repo, "github", "up/repo", "another")
    assert other["items"][0]["status"] == "conflict"
    assert "上游路径" in other["items"][0]["reason"]
    provider.files["skills/devtools/SKILL.md"] = skill("renamed")
    assert upstream.preview(repo, "github", "up/repo")["items"][0]["status"] == "conflict"


def test_same_content_synchronizes_selected_stale_metadata_without_touching_payload(repo, provider):
    provider.files = {
        "x/SKILL.md": skill("x"),
        "y/SKILL.md": skill("y"),
        "z/SKILL.md": skill("z"),
    }
    original = upstream.preview(repo, "github", "up/repo")
    _apply(repo, original)
    x = catalog.detail(repo, "skill/x")
    x_meta = _meta(repo, x["id"])
    catalog.update_metadata(repo, x["id"], "前端", ["UI"], "用途", x["updated_at"])
    x_meta.write_text(
        x_meta.read_text(encoding="utf-8")
        .replace("modified = false", "modified = true")
        .replace(x["upstream"]["digest"], ""),
        encoding="utf-8",
    )
    with x_meta.open("a", encoding="utf-8") as stream:
        stream.write('\n[custom]\nlabel = "retain"\n')
    meta_before = x_meta.read_bytes()
    payload = repo / x["source"]
    payload_stat = payload.stat()
    file_stat = (payload / "SKILL.md").stat()
    z_meta = _meta(repo, "skill/z")
    z_before = z_meta.read_bytes()
    provider.revision = "b" * 40
    provider.files["y/SKILL.md"] = skill("y", "upstream update")
    preview = upstream.preview(repo, "github", "up/repo", registered_only=True)
    rows = _rows(preview)
    assert (rows["x"]["status"], rows["x"]["sync_metadata"]) == ("same", True)
    assert (rows["x"]["added"], rows["x"]["removed"], rows["x"]["changed"]) == (0, 0, 0)
    assert (rows["y"]["status"], rows["y"]["sync_metadata"]) == ("update", False)
    assert (rows["z"]["status"], rows["z"]["sync_metadata"]) == ("same", True)

    # A changed local file invalidates a metadata-only selection, too.
    (payload / "SKILL.md").write_bytes(skill("x", "after preview"))
    with pytest.raises(ValueError, match="发生变化"):
        _apply(repo, preview, ["x", "y"])
    (payload / "SKILL.md").write_bytes(skill("x"))
    os.utime(payload / "SKILL.md", ns=(file_stat.st_atime_ns, file_stat.st_mtime_ns))
    preview = upstream.preview(repo, "github", "up/repo", registered_only=True)
    result = _apply(repo, preview, ["x", "y"])
    assert result["applied"] == 1 and result["synced"] == 1
    assert z_meta.read_bytes() == z_before
    assert (payload.stat().st_ino, payload.stat().st_mtime_ns) == (
        payload_stat.st_ino,
        payload_stat.st_mtime_ns,
    )
    assert (payload / "SKILL.md").stat().st_ino == file_stat.st_ino
    assert (payload / "SKILL.md").stat().st_mtime_ns == file_stat.st_mtime_ns
    assert (payload / "SKILL.md").read_bytes() == skill("x")
    backup = repo / result["backup"] / x["slug"]
    assert (backup / "meta.toml").read_bytes() == meta_before
    assert not (backup / "payload").exists()
    x = catalog.detail(repo, x["id"])
    assert x["category"] == "前端" and x["tags"] == ["UI"] and x["summary"] == "用途"
    assert tomllib.loads(x_meta.read_text(encoding="utf-8"))["custom"] == {"label": "retain"}
    assert x["upstream"]["revision"] == provider.revision
    assert x["upstream"]["digest"] == upstream.digest(payload)
    assert not x["upstream"]["modified"]
    assert catalog.detail(repo, "skill/y")["upstream"]["revision"] == provider.revision

    remaining = upstream.preview(repo, "github", "up/repo", registered_only=True)
    assert all(row["status"] == "same" for row in remaining["items"])
    assert [row["path"] for row in remaining["items"] if row["sync_metadata"]] == ["z"]
    assert _apply(repo, remaining, ["z"])["synced"] == 1
    fresh = upstream.preview(repo, "github", "up/repo", registered_only=True)
    assert all(row["status"] == "same" and not row["sync_metadata"] for row in fresh["items"])
    with pytest.raises(ValueError, match="不可应用"):
        _apply(repo, fresh)


@pytest.mark.parametrize("sync_first", [True, False])
def test_metadata_sync_and_content_update_rollback_together(repo, provider, monkeypatch, sync_first):
    provider.files = {"x/SKILL.md": skill("x"), "y/SKILL.md": skill("y")}
    first = upstream.preview(repo, "github", "up/repo")
    _apply(repo, first)
    original_rows = _assert_inventory(repo)
    original_meta = {_meta(repo, a["id"]): _meta(repo, a["id"]).read_bytes() for a in original_rows}
    original_payload = {repo / a["source"] / "SKILL.md" for a in original_rows}
    before_payload = {path: (path.read_bytes(), path.stat().st_mtime_ns) for path in original_payload}
    provider.revision = "b" * 40
    changed_name = "y" if sync_first else "x"
    provider.files[f"{changed_name}/SKILL.md"] = skill(changed_name, "upstream update")
    preview = upstream.preview(repo, "github", "up/repo")
    assert [row["sync_metadata"] for row in preview["items"]] == [sync_first, not sync_first]
    original_rename = Path.rename

    def fail_on_second_metadata(path, destination):
        if path.name == "meta.toml" and path.parent.name == "y" and path.parent.parent.name == "stage":
            raise OSError("injected rename failure")
        return original_rename(path, destination)

    monkeypatch.setattr(Path, "rename", fail_on_second_metadata)
    with pytest.raises(ValueError, match="injected rename failure"):
        _apply(repo, preview)
    for path, metadata in original_meta.items():
        assert path.read_bytes() == metadata
    for path, (content, mtime) in before_payload.items():
        assert path.read_bytes() == content and path.stat().st_mtime_ns == mtime
    assert _assert_inventory(repo) == original_rows
    assert not (repo / ".local" / upstream.BACKUPS / preview["token"]).exists()
    assert not (repo / ".local" / upstream.PREVIEWS / preview["token"] / "stage").exists()


def test_legacy_prefixed_skill_restores_source_without_renaming_installation(repo, provider):
    provider.files = {"skills/setup/SKILL.md": skill("storybook-setup")}
    _apply(repo, upstream.preview(repo, "github", "up/storybook"))
    meta = _meta(repo, "skill/storybook-setup")
    config = tomllib.loads(meta.read_text(encoding="utf-8"))
    config["upstream"]["modified"] = True
    meta.write_text(tomli_w.dumps(config), encoding="utf-8")
    provider.files["skills/setup/SKILL.md"] = skill("setup")
    plan = upstream.preview(repo, "github", "up/storybook", registered_only=True)
    assert plan["items"][0]["status"] == "update"
    assert "保留安装名" in plan["items"][0]["reason"]
    _apply(repo, plan)
    asset = catalog.detail(repo, "skill/storybook-setup")
    assert asset["name"] == "storybook-setup"
    assert asset["payload_name"] == "setup"
    assert (repo / asset["source"] / "SKILL.md").read_bytes() == skill("setup")
    assert upstream.preview(repo, "github", "up/storybook")["items"][0]["status"] == "same"
    provider.files["skills/setup/SKILL.md"] = skill("unrelated")
    assert upstream.preview(repo, "github", "up/storybook")["items"][0]["status"] == "conflict"
