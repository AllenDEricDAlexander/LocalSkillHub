"""Round trips through the source API. Remote bytes live only in the temporary test root."""

import tomllib

import pytest
from fastapi.testclient import TestClient

from hub import catalog, upstream_fetch
from hub.api import create_app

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
    with TestClient(create_app(root, root / "home"), base_url="http://127.0.0.1:5187") as c:
        c.headers["Origin"] = "http://127.0.0.1:5187"
        c.headers["X-Hub-Token"] = c.get("/api/session").json()["token"]
        yield c, root, version


def post(c, method, data):
    response = c.post("/api/upstreams/" + method, json=data)
    assert response.status_code == 200, response.text
    return response.json()


def test_bind_does_not_change_payload_or_tags(client):
    c, root, version = client
    local = catalog.save(root, "skill", "custom", FILE, "后端", ["文档"], True)
    before = root / local["source"] / "SKILL.md"
    original = before.read_bytes()
    attrs = before.stat()
    req = {**GIT, "asset_id": local["id"], "updated_at": local["updated_at"], "path": "skills/docs"}
    assert c.post("/api/upstreams/bind", json={**req, "path": "../src"}).status_code == 409
    attached = post(c, "bind", req)
    assert attached["upstream"]["modified"] is True
    payload = root / "library/github/author/demos/stock/skills/docs/SKILL.md"
    assert payload.read_bytes() == original and payload.stat().st_mtime_ns == attrs.st_mtime_ns
    assert not before.exists() and not payload.is_symlink()
    assert post(c, "check", GIT)["revision"] == version["sha"]
    preview = post(c, "preview", {**GIT, "registered_only": True})
    assert [i["status"] for i in preview["items"]] == ["modified"]
    selection = {"token": preview["token"], "keys": [preview["items"][0]["key"]]}
    assert c.post("/api/upstreams/apply", json=selection).status_code == 409
    assert payload.read_bytes() == original
    result = post(c, "apply", {**selection, "allow_modified": True})
    assert result["applied"] == 1
    assert payload.read_text(encoding="utf-8") == FILE + version["sha"]
    assert any(p.read_bytes() == original for p in (root / result["backup"]).rglob("SKILL.md"))
    asset = c.get("/api/assets/skill/custom").json()
    assert asset["tags"] == ["文档"] and asset["category"] == "后端"
    assert not asset["upstream"]["modified"]
    assert c.get("/api/workspace").json()["plan"] == []


def test_new_import_preview_discard_failure_and_retry(client):
    c, root, version = client
    assert c.post("/api/upstreams/preview", json={**GIT, "repo": "author/invalid"}).status_code == 409
    preview = post(c, "preview", GIT)
    assert len(preview["items"]) == 2
    assert not (root / "library").exists()
    assert c.delete("/api/upstreams/preview/" + preview["token"]).json() == {"discarded": True}
    assert not (root / ".local/upstream-preview" / preview["token"]).exists()
    preview = post(c, "preview", GIT)
    chosen = {"token": preview["token"], "keys": [x["key"] for x in preview["items"]]}
    assert post(c, "apply", chosen)["applied"] == 2
    assert c.post("/api/upstreams/apply", json=chosen).status_code == 409
    current = post(c, "preview", GIT)
    assert all(i["status"] == "same" for i in current["items"])
    version["sha"] = "c" * 40
    update = post(c, "preview", GIT)
    assert all(i["status"] == "update" for i in update["items"])
    first = update["items"][0]
    assert post(c, "apply", {"token": update["token"], "keys": [first["key"]]})["applied"] == 1
    items = c.get("/api/workspace").json()["assets"]
    assert sorted(a["upstream"]["revision"] for a in items) == ["b" * 40, "c" * 40]
    assert not any(p.is_symlink() for p in (root / "library").rglob("*"))
    assert tomllib.loads((root / "targets/global.toml").read_text())["assignments"] == {
        "codex": [],
        "claude": [],
    }
