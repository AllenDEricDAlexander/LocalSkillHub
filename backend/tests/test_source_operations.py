"""Round trips through desktop source operations using isolated test directories."""

import tomllib
from pathlib import Path

import pytest
import tomli_w
from test_operations import check_links

from hub import catalog, upstream_fetch
from hub.operations import Operations

GIT = {"provider": "github", "repo": "author/demos", "channel": "stock", "ref": ""}
FILE = "---\nname: docs\ndescription: Example\n---\n"
AGENT = 'name = "docs"\ndescription = "Example"\ndeveloper_instructions = "Review"\n'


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
        if paths is None or "agents/docs.toml" in paths:
            dest = destination / "agents/docs.toml"
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(AGENT + "# " + version["sha"], encoding="utf8")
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
    assert attached["upstream"]["modified"] is False
    assert not attached["upstream"]["revision"] and not attached["upstream"]["digest"]
    assert attached["origin"] == "GitHub" and attached["imported_scope"] == "elderlywatch"
    stored = tomllib.loads(metadata.read_text(encoding="utf-8"))
    assert stored["imported_scope"] == "elderlywatch" and "origin" not in stored
    payload = root / "library/github/author/demos/stock/skills/docs/SKILL.md"
    assert payload.read_bytes() == original and payload.stat().st_mtime_ns == attrs.st_mtime_ns
    assert not before.exists() and not payload.is_symlink()
    assert call("upstream_check", GIT)["revision"] == version["sha"]
    preview = call("upstream_preview", {**GIT, "registered_only": True})
    assert [i["status"] for i in preview["items"]] == ["update"]
    selection = {"token": preview["token"], "keys": [preview["items"][0]["key"]]}
    result = call("upstream_apply", selection)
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


def test_bind_subagent_and_pull_its_exact_file(client):
    call, root, version = client
    local = catalog.save(root, "subagent", "my-docs", AGENT, "测试", ["审查"], True)
    payload = root / local["source"]
    request = {
        **GIT,
        "kind": "subagent",
        "asset_id": local["id"],
        "updated_at": local["updated_at"],
        "path": "agents/docs.toml",
    }
    with pytest.raises(ValueError):
        call("upstream_bind", {**request, "path": "agents"})
    attached = call("upstream_bind", request)
    assert not payload.exists()
    target = root / attached["source"]
    assert target.read_text(encoding="utf8") == AGENT
    assert attached["kind"] == "subagent"
    assert not attached["upstream"]["modified"]
    preview = call("upstream_preview", {**GIT, "kind": "subagent", "registered_only": True})
    assert len(preview["items"]) == 1
    row = preview["items"][0]
    assert row["asset_id"] == local["id"]
    result = call("upstream_apply", {"token": preview["token"], "keys": [row["key"]]})
    assert result["applied"] == 1 and result["synced"] == 0
    assert target.read_text(encoding="utf8") == AGENT + "# " + version["sha"]
    item = call("asset_detail", {"asset_id": local["id"]})
    assert item["tags"] == ["审查"] and item["category"] == "测试"
    assert item["upstream"]["revision"] == version["sha"]


def test_rebind_managed_local_resource_keeps_existing_link_and_rejects_duplicate_path(client):
    call, root, version = client
    check_links(root)
    preview = call("upstream_preview", GIT)
    call("upstream_apply", {"token": preview["token"], "keys": [r["key"] for r in preview["items"]]})
    original = call("asset_detail", {"asset_id": "skill/docs"})
    before = call("workspace", {})
    previous = next(t["assignments"] for t in before["targets"] if t["id"] == "global")
    call("assign", {"key": "global", "previous": previous, **previous, "codex": [original["id"]]})
    state = call("workspace", {})
    row = next(r for r in state["plan"] if r["asset_id"] == original["id"])
    assert row["action"] == "create"
    assert call("apply", {"revision": state["revision"], "keys": [row["key"]]})["applied"] == 1
    link = Path(row["destination"])
    source = root / original["source"]
    assert link.is_symlink() and link.samefile(source)
    link_inode = link.lstat().st_ino
    source_inode = source.stat().st_ino

    meta = root / "library" / original["id"] / "meta.toml"
    metadata = tomllib.loads(meta.read_text())
    metadata["managed_source"] = metadata.pop("upstream")
    metadata["group"] = "local-group"
    meta.write_text(tomli_w.dumps(metadata), encoding="utf8")
    local = call("asset_detail", {"asset_id": original["id"]})
    assert local["upstream"] is None
    request = {**GIT, "asset_id": local["id"], "updated_at": local["updated_at"]}
    for channel in ("stock", "another"):
        with pytest.raises(ValueError, match="上游路径已经登记"):
            call("upstream_bind", {**request, "channel": channel, "path": "skills/web"})
    attached = call("upstream_bind", {**request, "repo": "fork/demos", "path": "skills/docs"})
    assert attached["source"] == original["source"]
    assert attached["upstream"]["repo"] == "fork/demos"
    assert not attached.get("group")
    assert source.stat().st_ino == source_inode
    assert link.is_symlink() and link.samefile(source) and link.lstat().st_ino == link_inode
    assert call("workspace", {})["plan"][0]["action"] == "keep"
    version["sha"] = "c" * 40
    update = call("upstream_preview", {**GIT, "repo": "fork/demos", "registered_only": True})
    result = call("upstream_apply", {"token": update["token"], "keys": [update["items"][0]["key"]]})
    assert result["applied"] == 1
    assert (link / "SKILL.md").read_text(encoding="utf8") == FILE + version["sha"]
    assert link.is_symlink() and link.samefile(source) and link.lstat().st_ino == link_inode
    assert call("workspace", {})["plan"][0]["action"] == "keep"
