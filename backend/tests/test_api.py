"""Exercise the actual HTTP handlers with real, isolated filesystem links."""

import os
import sqlite3
import tomllib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from hub.api import create_app
from hub.core import Hub


@pytest.fixture
def workspace(tmp_path):
    base = tmp_path.resolve()
    root = base / "hub"
    (root / "targets").mkdir(parents=True)
    (root / "targets/global.toml").write_text("[assignments]\ncodex = []\nclaude = []\n")
    with TestClient(create_app(root, base / "home"), base_url="http://127.0.0.1:5187") as client:
        client.headers["X-Hub-Token"] = client.get("/api/session").json()["token"]
        yield root, client


def check_links(base: Path):
    if os.name == "nt":
        try:
            (base / "test-link").symlink_to(base, target_is_directory=True)
            (base / "test-link").unlink()
        except OSError:
            pytest.skip("Windows needs Developer Mode or symlink privilege")


def post(client, path, data):
    response = client.post("/api/" + path, json=data)
    assert response.status_code == 200, response.text
    return response.json()


def info(client):
    return client.get("/api/workspace").json()


def assign(client, key, codex, claude):
    previous = next(t for t in info(client)["targets"] if t["id"] == key)["assignments"]
    return client.put(
        "/api/targets/" + key, json={"codex": codex, "claude": claude, "previous": previous}
    )


def execute(client, data):
    return post(
        client,
        "apply",
        {
            "revision": data["revision"],
            "keys": [x["key"] for x in data["plan"] if x["action"] in ("create", "remove", "adopt")],
        },
    )


SKILL = {"kind": "skill", "slug": "demo", "content": "---\nname: demo\ndescription: Demo\n---\n# Test\n"}
AGENT = {
    "kind": "subagent",
    "slug": "review",
    "content": 'name="review"\ndescription="checks"\ndeveloper_instructions="Check the changes."\n',
}


def test_end_to_end_links_and_undo(workspace):
    root, client = workspace
    check_links(root)
    repo = root.parent / "带 空格的工作区"
    repo.mkdir()
    post(client, "projects", {"id": "demo", "name": "测试", "path": str(repo)})
    assert str(repo) not in (root / "targets/projects/demo.toml").read_text(encoding="utf-8")
    first = post(client, "assets", SKILL)
    post(client, "assets", AGENT)
    assert assign(client, "global", [first["id"]], []).is_success
    assert assign(client, "demo", ["subagent/review"], ["skill/demo"]).is_success
    state = info(client)
    assert len(state["plan"]) == 3
    assert execute(client, state)["applied"] == 3
    assert all(x["action"] == "keep" for x in info(client)["plan"])
    skill = root.parent / "home/.codex/skills/demo"
    cc = repo / ".claude/skills/demo"
    agent = repo / ".codex/agents/review.toml"
    assert agent.is_symlink() and agent.read_text().startswith("name=")
    assert (
        skill.is_symlink()
        and cc.is_symlink()
        and cc.samefile(skill)
        and skill.samefile(root / first["source"])
    )
    saved = post(
        client,
        "assets",
        {**SKILL, "content": SKILL["content"] + "Updated", "updated_at": first["updated_at"]},
    )
    assert (cc / "SKILL.md").read_text().endswith("Updated")
    assert client.delete("/api/assets/skill/demo").status_code == 409
    assert client.delete("/api/projects/demo").status_code == 409
    assert assign(client, "demo", [], []).is_success
    assert execute(client, info(client))["applied"] == 2
    assert not cc.is_symlink() and (root / saved["source"]).exists()
    events = client.get("/api/history").json()
    assert post(client, "rollback/" + str(events[0]["id"]), {})["applied"] == 1
    assert execute(client, info(client))["applied"] == 1
    assert client.delete("/api/projects/demo").is_success


def test_invalid_targets_and_project_isolation(workspace, monkeypatch):
    root, client = workspace
    post(client, "projects", {"id": "portal", "name": "Portal"})
    post(client, "assets", AGENT)
    assert assign(client, "portal", [], ["subagent/review"]).status_code == 409
    assert assign(client, "portal", ["subagent/review"], []).is_success
    assert info(client)["plan"][0]["action"] == "unbound"
    for key in ("global", "LPT1", "..", "sub/dir"):
        assert client.post("/api/projects", json={"id": key, "name": key}).status_code == 409
    assert client.put("/api/settings", json={"codex": "relative", "claude": ""}).status_code == 409
    output = root / ".local" / "catalog.sqlite"
    (root / "backend").mkdir()
    monkeypatch.chdir(root / "backend")
    Hub(root).snapshot(Path("../.local/catalog.sqlite"), "abc")
    with pytest.raises(ValueError, match="独立"):
        Hub(root).snapshot(Path("../.local/state.sqlite"), "abc")
    with sqlite3.connect(output) as db:
        assert db.execute("SELECT * FROM assignments").fetchone() == (
            "portal",
            "codex",
            "subagent/review",
        )
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
    db.close()


def test_import_revision_and_stale_target(workspace):
    root, client = workspace
    folder = root.parent / "demo"
    folder.mkdir()
    (folder / "SKILL.md").write_text(SKILL["content"])
    found = post(client, "scan", {"path": str(folder), "kind": "skill"})
    assert len(found) == 1
    item = post(client, "import", {"kind": "skill", "path": str(folder), "slug": "demo"})
    assert item["id"] == "skill/demo"
    assert assign(client, "global", [item["id"]], []).is_success
    preview = info(client)
    assert assign(client, "global", [], []).is_success
    assert (
        client.post(
            "/api/apply", json={"revision": preview["revision"], "keys": [preview["plan"][0]["key"]]}
        ).status_code
        == 409
    )
    assert client.delete("/api/assets/skill/demo").is_success
    assert (folder / "SKILL.md").is_file()
    assert info(client)["assets"] == []


def test_loopback_guards(workspace):
    _, client = workspace
    client.headers.pop("X-Hub-Token")
    assert client.post("/api/assets", json=SKILL).status_code == 403
    assert client.get("/api/session", headers={"Origin": "http://example.com"}).status_code == 403
    assert client.get("/api/session", headers={"Host": "example.com"}).status_code == 400
    assert client.get("/api/session", headers={"Origin": "http://127.0.0.1:5187"}).is_success


def test_metadata_patch_updates_only_metadata_and_checks_revision(workspace):
    root, client = workspace
    asset = post(client, "assets", {**SKILL, "summary": "旧用途"})
    entry = root / asset["source"] / "SKILL.md"
    meta = entry.parent.parent / "meta.toml"
    with meta.open("ab") as stream:
        stream.write('origin = "Codex 全局"\norigin_tags = ["全局"]\nextra = 42\n'.encode())
    url = "/api/assets/skill/demo"
    old = client.get(url).json()
    payload_before = entry.read_bytes(), entry.stat().st_mtime_ns, entry.stat().st_ino
    fields = {
        "category": "硬件",
        "tags": ["KiCad"],
        "summary": "电路板设计与检查",
        "updated_at": old["updated_at"],
    }
    assert client.patch(url, json={**fields, "content": "rewritten"}).status_code == 422
    res = client.patch(url, json=fields)
    assert res.status_code == 200
    result = res.json()
    assert result["category"] == fields["category"]
    assert result["tags"] == fields["tags"]
    assert result["summary"] == fields["summary"]
    assert result["origin"] == "Codex 全局"
    assert result["origin_tags"] == ["全局"]
    assert client.get(url).json()["summary"] == result["summary"]
    assert info(client)["assets"] == [result]
    assert client.patch(url, json=fields).status_code == 409
    assert (
        client.patch(
            url, json={**fields, "updated_at": result["updated_at"], "origin": "other"}
        ).status_code
        == 422
    )
    client.headers.pop("X-Hub-Token")
    assert client.patch(url, json={**fields, "updated_at": result["updated_at"]}).status_code == 403
    assert tomllib.loads(meta.read_text(encoding="utf-8"))["extra"] == 42
    assert (entry.read_bytes(), entry.stat().st_mtime_ns, entry.stat().st_ino) == payload_before
