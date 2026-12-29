"""Round trips through desktop source operations using isolated test directories."""

import tomllib

import pytest

from hub import catalog, upstream_fetch
from hub.operations import Operations

GIT = {"provider": "github", "repo": "author/demos", "channel": "stock", "ref": ""}
FILE = "---\nname: docs\ndescription: Example\n---\n"


@pytest.fixture
def client(tmp_path, monkeypatch):
    root = tmp_path.resolve()
    (root / "targets").mkdir()
    (root / "targets/global.toml").write_text("[assignments]\ncodex=[]\nclaude=[]\n")
    version = {"sha": "b" * 40}

    def mock_fetch(provider, repo, ref, destination, paths=None):
        if repo == "author/invalid":
            raise ValueError("无法下载")
        for path, body in [
            ("skills/docs", FILE),
            ("skills/web", FILE.replace("name: docs", "name: web")),
        ]:
            if paths is None or path in paths:
                dest = destination / path
                dest.mkdir(parents=True)
                (dest / "SKILL.md").write_text(body + version["sha"], encoding="utf8")
        return version["sha"]

    monkeypatch.setattr(upstream_fetch, "fetch", mock_fetch)
    monkeypatch.setattr(upstream_fetch, "latest", lambda *args: version["sha"])
    return Operations(root, root / "home").dispatch, root, version


def test_bind_does_not_change_payload_or_tags(client):
    call, root, version = client
    local = catalog.save(root, "skill", "custom", FILE, "后端", ["文档"], True)
    metadata = root / "library/skill/custom/meta.toml"
    metadata.write_text(
        metadata.read_text(encoding="utf-8").replace('imported_scope = ""', 'origin = "elderlywatch"'),
        encoding="utf-8",
    )
    local = catalog.detail(root, local["id"])
    assert local["origin"] == "本地" and local["imported_scope"] == "elderlywatch"
    before = root / local["source"] / "SKILL.md"
    original = before.read_bytes()
    attrs = before.stat()
    req = {**GIT, "asset_id": local["id"], "updated_at": local["updated_at"], "path": "skills/docs"}
    with pytest.raises(ValueError):
        call("upstream_bind", {**req, "path": "../src"})
    attached = call("upstream_bind", req)
    assert attached["upstream"]["modified"] is True
    assert attached["origin"] == "GitHub" and attached["imported_scope"] == "elderlywatch"
    stored = tomllib.loads(metadata.read_text(encoding="utf-8"))
    assert stored["imported_scope"] == "elderlywatch" and "origin" not in stored
    payload = root / "library/github/author/demos/stock/skills/docs/SKILL.md"
    assert payload.read_bytes() == original and payload.stat().st_mtime_ns == attrs.st_mtime_ns
    assert not before.exists() and not payload.is_symlink()
    assert call("upstream_check", GIT)["revision"] == version["sha"]
    preview = call("upstream_preview", {**GIT, "registered_only": True})
    assert [i["status"] for i in preview["items"]] == ["modified"]
    selection = {"token": preview["token"], "keys": [preview["items"][0]["key"]]}
    with pytest.raises(ValueError):
        call("upstream_apply", selection)
    assert payload.read_bytes() == original
    result = call("upstream_apply", {**selection, "allow_modified": True})
    assert result["applied"] == 1
    assert payload.read_text(encoding="utf-8") == FILE + version["sha"]
    assert any(p.read_bytes() == original for p in (root / result["backup"]).rglob("SKILL.md"))
    asset = call("asset_detail", {"asset_id": "skill/custom"})
    assert asset["tags"] == ["文档"] and asset["category"] == "后端"
    assert asset["origin"] == "GitHub" and asset["imported_scope"] == "elderlywatch"
    assert not asset["upstream"]["modified"]
    assert call("workspace", {})["plan"] == []


def test_new_import_preview_discard_failure_and_retry(client):
    call, root, version = client
    with pytest.raises(ValueError, match="无法下载"):
        call("upstream_preview", {**GIT, "repo": "author/invalid"})
    preview = call("upstream_preview", GIT)
    assert len(preview["items"]) == 2
    assert not (root / "library").exists()
    assert call("upstream_discard", {"token": preview["token"]}) == {"discarded": True}
    assert not (root / ".local/upstream-preview" / preview["token"]).exists()
    preview = call("upstream_preview", GIT)
    chosen = {"token": preview["token"], "keys": [x["key"] for x in preview["items"]]}
    assert call("upstream_apply", chosen)["applied"] == 2
    with pytest.raises(ValueError):
        call("upstream_apply", chosen)
    current = call("upstream_preview", GIT)
    assert all(i["status"] == "same" for i in current["items"])
    version["sha"] = "c" * 40
    update = call("upstream_preview", GIT)
    assert all(i["status"] == "update" for i in update["items"])
    first = update["items"][0]
    assert call("upstream_apply", {"token": update["token"], "keys": [first["key"]]})["applied"] == 1
    items = call("workspace", {})["assets"]
    assert sorted(a["upstream"]["revision"] for a in items) == ["b" * 40, "c" * 40]
    assert not any(p.is_symlink() for p in (root / "library").rglob("*"))
    assert tomllib.loads((root / "targets/global.toml").read_text())["assignments"] == {
        "codex": [],
        "claude": [],
    }
