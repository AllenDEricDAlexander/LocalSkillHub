import json
import os
import tomllib
from pathlib import Path

import pytest

from hub import catalog, upstream


def skill(name, body="text"):
    return f"---\nname: {name}\ndescription: Test {name}\n---\n{body}\n".encode()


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
                    not path or name.startswith(path + "/") for path in paths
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
    slug = asset_id.split("/")[1]
    return root / "library" / "skill" / slug / "meta.toml"


def _apply(root, plan, paths=None, **kwargs):
    keys = [row["key"] for row in plan["items"] if paths is None or row["path"] in paths]
    return upstream.apply(root, plan["token"], keys, **kwargs)


def _assert_inventory(root):
    rows, issues = catalog.inventory(root)
    assert not issues
    assert not any(path.is_symlink() for path in root.rglob("*"))
    return rows


def test_new_import_keeps_group_paths_and_uses_distinct_id(repo, provider):
    local = catalog.save(repo, "skill", "example", skill("example", "local").decode(), "前端", [], True)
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
    assert (repo / local["source"] / "SKILL.md").read_bytes() == skill("example", "local")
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
    assert development["items"][0]["status"] == "new"
    _apply(repo, development)
    items, issues = catalog.inventory(repo)
    assert not issues
    assert {a["upstream"]["ref"] for a in items} == {"dev", "stable"}


def test_modified_requires_confirmation_and_rechecks_metadata(repo, provider):
    provider.files = {"x/SKILL.md": skill("x")}
    entered = upstream.preview(repo, "github", "up/repo")
    _apply(repo, entered)
    asset = catalog.detail(repo, entered["items"][0]["asset_id"])
    payload = repo / asset["source"] / "SKILL.md"
    payload.write_bytes(skill("x", "my customization"))
    provider.files["x/SKILL.md"] = skill("x", "upstream change")
    plan = upstream.preview(repo, "github", "up/repo")
    assert plan["items"][0]["status"] == "modified"
    with pytest.raises(ValueError, match="本地定制"):
        _apply(repo, plan)
    current = catalog.detail(repo, asset["id"])
    catalog.update_metadata(repo, asset["id"], "设计", ["UX"], "", current["updated_at"])
    with pytest.raises(ValueError, match="发生变化"):
        _apply(repo, plan, allow_modified=True)
    assert payload.read_bytes() == skill("x", "my customization")
    next_plan = upstream.preview(repo, "github", "up/repo")
    result = _apply(repo, next_plan, allow_modified=True)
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


def test_recorded_upstream_customization_is_protected_even_if_digest_matches(repo, provider):
    provider.files = {"SKILL.md": skill("outer")}
    first = upstream.preview(repo, "github", "up/repo")
    _apply(repo, first)
    meta = _meta(repo, first["items"][0]["asset_id"])
    text = meta.read_text(encoding="utf-8")
    meta.write_text(text.replace("modified = false", "modified = true"), encoding="utf-8")
    provider.files["SKILL.md"] = skill("outer", "update")
    plan = upstream.preview(repo, "github", "up/repo")
    assert plan["items"][0]["status"] == "modified"
    with pytest.raises(ValueError, match="本地定制"):
        _apply(repo, plan)
    assert len(_assert_inventory(repo)) == 1
