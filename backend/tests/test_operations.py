"""Exercise the desktop operations with isolated workspace and home directories."""

import os
import sqlite3
import tomllib
from pathlib import Path

import pytest

from hub.core import Hub
from hub.operations import Operations


@pytest.fixture
def workspace(tmp_path):
    base = tmp_path.resolve()
    root = base / "hub"
    (root / "targets").mkdir(parents=True)
    (root / "targets/global.toml").write_text("[assignments]\ncodex = []\nclaude = []\n")
    return root, Operations(root, base / "home").dispatch


def check_links(base: Path):
    if os.name == "nt":
        try:
            (base / "test-link").symlink_to(base, target_is_directory=True)
            (base / "test-link").unlink()
        except OSError:
            pytest.skip("Windows needs Developer Mode or symlink privilege")


def info(call):
    return call("workspace", {})


def assign(call, key, codex, claude):
    previous = next(t for t in info(call)["targets"] if t["id"] == key)["assignments"]
    return call("assign", {"key": key, "codex": codex, "claude": claude, "previous": previous})


def execute(call, data):
    return call(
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
    root, call = workspace
    check_links(root)
    repo = root.parent / "带 空格的工作区"
    repo.mkdir()
    call("project_create", {"id": "demo", "name": "测试", "path": str(repo)})
    assert str(repo) not in (root / "targets/projects/demo.toml").read_text(encoding="utf-8")
    first = call("asset_save", SKILL)
    call("asset_save", AGENT)
    assert assign(call, "global", [first["id"]], []) == {"id": "global"}
    assert assign(call, "demo", ["subagent/review"], ["skill/demo"]) == {"id": "demo"}
    state = info(call)
    assert len(state["plan"]) == 3
    assert execute(call, state)["applied"] == 3
    assert all(x["action"] == "keep" for x in info(call)["plan"])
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
    saved = call(
        "asset_save",
        {**SKILL, "content": SKILL["content"] + "Updated", "updated_at": first["updated_at"]},
    )
    assert (cc / "SKILL.md").read_text().endswith("Updated")
    with pytest.raises(ValueError, match="资源仍被分配"):
        call("asset_remove", {"asset_id": "skill/demo"})
    with pytest.raises(ValueError, match="移除项目链接"):
        call("project_remove", {"key": "demo"})
    assert assign(call, "demo", [], []) == {"id": "demo"}
    assert execute(call, info(call))["applied"] == 2
    assert not cc.is_symlink() and (root / saved["source"]).exists()
    events = call("history", {})
    assert call("rollback", {"event_id": events[0]["id"]})["applied"] == 1
    assert execute(call, info(call))["applied"] == 1
    assert call("project_remove", {"key": "demo"}) == {"removed": "demo"}


def test_invalid_targets_and_project_isolation(workspace, monkeypatch):
    root, call = workspace
    call("project_create", {"id": "portal", "name": "Portal"})
    call("asset_save", AGENT)
    with pytest.raises(ValueError, match="不支持 Codex Subagent"):
        assign(call, "portal", [], ["subagent/review"])
    assert assign(call, "portal", ["subagent/review"], []) == {"id": "portal"}
    assert info(call)["plan"][0]["action"] == "unbound"
    for key in ("global", "LPT1", "..", "sub/dir"):
        with pytest.raises(ValueError, match="项目 ID"):
            call("project_create", {"id": key, "name": key})
    with pytest.raises(ValueError, match="绝对路径"):
        call("settings", {"codex": "relative", "claude": ""})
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
    root, call = workspace
    folder = root.parent / "demo"
    folder.mkdir()
    (folder / "SKILL.md").write_text(SKILL["content"])
    found = call("scan", {"path": str(folder), "kind": "skill"})
    assert len(found) == 1
    item = call("import_asset", {"kind": "skill", "path": str(folder), "slug": "demo"})
    assert item["id"] == "skill/demo"
    assert assign(call, "global", [item["id"]], []) == {"id": "global"}
    preview = info(call)
    assert assign(call, "global", [], []) == {"id": "global"}
    with pytest.raises(ValueError, match="计划"):
        call("apply", {"revision": preview["revision"], "keys": [preview["plan"][0]["key"]]})
    assert call("asset_remove", {"asset_id": "skill/demo"}) == {"removed": "skill/demo"}
    assert (folder / "SKILL.md").is_file()
    assert info(call)["assets"] == []


def test_dispatch_allows_only_declared_operations_and_fields(workspace):
    root, call = workspace
    for invalid in ("__dict__", "../workspace", "git", "open", "settings\n"):
        with pytest.raises(ValueError, match="未知的本地操作"):
            call(invalid, {})
    with pytest.raises(ValueError, match="请求参数必须为对象"):
        call("workspace", [])
    with pytest.raises(ValueError, match="请求参数无效"):
        call("workspace", {"root": str(root.parent)})
    with pytest.raises(ValueError, match="请求参数无效"):
        call("asset_save", {**SKILL, "root": str(root.parent)})
    assert not (root / "library").exists()
    assert info(call)["root"] == str(root)


def test_metadata_patch_updates_only_metadata_and_checks_revision(workspace):
    root, call = workspace
    asset = call("asset_save", {**SKILL, "summary": "旧用途"})
    entry = root / asset["source"] / "SKILL.md"
    meta = entry.parent.parent / "meta.toml"
    meta.write_text(
        meta.read_text(encoding="utf-8").replace('imported_scope = ""\n', ""), encoding="utf-8"
    )
    with meta.open("ab") as stream:
        stream.write('origin = "Codex 全局"\norigin_tags = ["全局"]\nextra = 42\n'.encode())
    ref = {"asset_id": "skill/demo"}
    old = call("asset_detail", ref)
    payload_before = entry.read_bytes(), entry.stat().st_mtime_ns, entry.stat().st_ino
    fields = {
        **ref,
        "category": "硬件",
        "tags": ["KiCad"],
        "summary": "电路板设计与检查",
        "updated_at": old["updated_at"],
    }
    with pytest.raises(ValueError, match="请求参数无效"):
        call("asset_labels", {**fields, "content": "rewritten"})
    result = call("asset_labels", fields)
    assert result["category"] == fields["category"]
    assert result["tags"] == fields["tags"]
    assert result["summary"] == fields["summary"]
    assert result["origin"] == "本地"
    assert result["imported_scope"] == "Codex 全局"
    assert result["origin_tags"] == ["全局"]
    assert call("asset_detail", ref)["summary"] == result["summary"]
    assert info(call)["assets"] == [result]
    with pytest.raises(ValueError, match="资源已变更"):
        call("asset_labels", fields)
    with pytest.raises(ValueError, match="请求参数无效"):
        call("asset_labels", {**fields, "updated_at": result["updated_at"], "origin": "other"})
    metadata = tomllib.loads(meta.read_text(encoding="utf-8"))
    assert metadata["extra"] == 42
    assert metadata["imported_scope"] == "Codex 全局"
    assert "origin" not in metadata
    assert (entry.read_bytes(), entry.stat().st_mtime_ns, entry.stat().st_ino) == payload_before


def test_history_pagination_and_multidimensional_filters(workspace):
    root, call = workspace
    check_links(root)
    repo = root.parent / "proj-a"
    repo.mkdir()
    call("project_create", {"id": "proja", "name": "Project A", "path": str(repo)})
    for i in range(6):
        slug = f"skill-{i}"
        call(
            "asset_save",
            {
                "kind": "skill",
                "slug": slug,
                "content": f"---\nname: {slug}\ndescription: Demo {i}\n---\n# Test\n",
            },
        )
    # Assign 3 skills to global codex, 3 skills to proja claude
    assign(call, "global", [f"skill/skill-{i}" for i in range(3)], [])
    assign(call, "proja", [], [f"skill/skill-{i}" for i in range(3, 6)])
    assert execute(call, info(call))["applied"] == 6

    # Unassign skill-0 from global so we also get a 'remove' event
    assign(call, "global", ["skill/skill-1", "skill/skill-2"], [])
    assert execute(call, info(call))["applied"] == 1

    # Legacy unpaginated call still returns a list
    legacy = call("history", {})
    assert isinstance(legacy, list) and len(legacy) == 7

    # Paginated query: page 1 & page 2 with page_size=3
    page1 = call("history", {"page": 1, "page_size": 3})
    assert page1["total"] == 7
    assert page1["page"] == 1
    assert page1["page_size"] == 3
    assert len(page1["items"]) == 3
    assert page1["facets"]["total"] == 7
    assert page1["facets"]["actions"] == {"create": 6, "remove": 1}
    assert page1["facets"]["targets"] == {"global": 4, "proja": 3}
    assert page1["facets"]["tools"] == {"codex": 4, "claude": 3}

    page3 = call("history", {"page": 3, "page_size": 3})
    assert page3["page"] == 3 and len(page3["items"]) == 1

    # Out-of-range page clamps cleanly to max page
    clamped = call("history", {"page": 99, "page_size": 3})
    assert clamped["page"] == 3 and len(clamped["items"]) == 1

    # Filter by target_id, tool, action, query, and rollbackable status
    proja_only = call("history", {"page": 1, "page_size": 20, "target_id": "proja"})
    assert proja_only["total"] == 3
    assert all(r["target_id"] == "proja" for r in proja_only["items"])

    claude_only = call("history", {"page": 1, "page_size": 20, "tool": "claude"})
    assert claude_only["total"] == 3
    assert all(r["tool"] == "claude" for r in claude_only["items"])

    removes = call("history", {"page": 1, "page_size": 20, "action": "remove"})
    assert removes["total"] == 1 and removes["items"][0]["asset_id"] == "skill/skill-0"

    queried = call("history", {"page": 1, "page_size": 20, "query": "skill-4"})
    assert queried["total"] == 1 and queried["items"][0]["asset_id"] == "skill/skill-4"

    # Active latest operations across the 6 destinations are rollbackable (6 items, since skill-0's create was superseded by remove)
    rollbackable = call("history", {"page": 1, "page_size": 20, "status": "rollbackable"})
    assert rollbackable["total"] == 6
    assert all(r["can_rollback"] for r in rollbackable["items"])


def test_group_subscription_auto_includes_future_assets(workspace):
    root, call = workspace
    check_links(root)
    repo = root.parent / "auto-proj"
    repo.mkdir()
    call("project_create", {"id": "autoproj", "name": "AutoProj", "path": str(repo)})
    call("asset_save", {**SKILL, "slug": "s1", "group": "研发套件", "category": "研发工具"})

    target = next(t for t in info(call)["targets"] if t["id"] == "autoproj")
    call(
        "assign",
        {
            "key": "autoproj",
            "codex": ["skill/s1"],
            "claude": [],
            "previous": target["direct_assignments"],
            "previous_groups": target["group_assignments"],
            "group_assignments": {
                "codex": ["local-group:研发套件"],
                "claude": ["local-group:研发套件"],
            },
        },
    )
    state1 = info(call)
    proj1 = next(t for t in state1["targets"] if t["id"] == "autoproj")
    # Redundant explicit ID is stripped because group subscription covers it
    assert proj1["direct_assignments"]["codex"] == []
    assert proj1["assignments"]["codex"] == ["skill/s1"]
    assert proj1["assignments"]["claude"] == ["skill/s1"]
    assert execute(call, state1)["applied"] == 2
    assert (repo / ".agents/skills/demo").is_symlink()
    assert (repo / ".claude/skills/demo").is_symlink()

    # Now add a second skill AND a subagent into the same group WITHOUT calling assign!
    call(
        "asset_save",
        {
            "kind": "skill",
            "slug": "s2",
            "group": "研发套件",
            "category": "研发工具",
            "content": "---\nname: s2\ndescription: Second\n---\n# S2\n",
        },
    )
    call("asset_save", {**AGENT, "slug": "a1", "group": "研发套件"})

    state2 = info(call)
    proj2 = next(t for t in state2["targets"] if t["id"] == "autoproj")
    assert proj2["assignments"]["codex"] == ["skill/s1", "skill/s2", "subagent/a1"]
    # Subagent is automatically skipped for Claude Code without error
    assert proj2["assignments"]["claude"] == ["skill/s1", "skill/s2"]
    assert execute(call, state2)["applied"] == 3
    assert (repo / ".agents/skills/s2").is_symlink()
    assert (repo / ".claude/skills/s2").is_symlink()
    assert (repo / ".codex/agents/review.toml").is_symlink()

    # Removing all subscriptions and links allows deleting the project
    call(
        "assign",
        {
            "key": "autoproj",
            "codex": [],
            "claude": [],
            "previous": proj2["direct_assignments"],
            "previous_groups": proj2["group_assignments"],
            "group_assignments": {"codex": [], "claude": []},
        },
    )
    assert execute(call, info(call))["applied"] == 5
    with pytest.raises(ValueError, match="分组标识无效"):
        t_cur = next(t for t in info(call)["targets"] if t["id"] == "autoproj")
        call(
            "assign",
            {
                "key": "autoproj",
                "codex": [],
                "claude": [],
                "previous": t_cur["direct_assignments"],
                "previous_groups": t_cur["group_assignments"],
                "group_assignments": {"codex": ["invalid-prefix:foo"]},
            },
        )
    assert call("project_remove", {"key": "autoproj"}) == {"removed": "autoproj"}


def test_tag_crud_and_empty_tag_persistence(workspace):
    root, call = workspace
    assert info(call)["tags"] == []
    assert not (root / "library/tags.toml").exists()

    call("asset_save", {**SKILL, "slug": "s1", "tags": ["前端", "React"]})
    call(
        "asset_save",
        {
            "kind": "skill",
            "slug": "s2",
            "tags": ["后端"],
            "content": "---\nname: s2\ndescription: S2\n---\n# S2\n",
        },
    )
    call("asset_save", {**AGENT, "slug": "a1", "tags": ["React", "审查"]})
    assert info(call)["tags"] == ["React", "前端", "后端", "审查"]

    # Validation errors on invalid tag names or unknown assets
    for bad in ("", "   ", "bad\ntag", "bad\x00tag", "x" * 65):
        with pytest.raises(ValueError, match="标签名称"):
            call("tag_create", {"name": bad})
    with pytest.raises(ValueError, match="未知资源"):
        call("tag_create", {"name": "新标签", "asset_ids": ["skill/missing"]})

    # Create an empty tag (persisted in library/tags.toml without confusing inventory)
    empty_res = call("tag_create", {"name": "  待整理  "})
    assert empty_res == {
        "name": "待整理",
        "updated": 0,
        "tags": ["React", "前端", "后端", "审查", "待整理"],
    }
    assert tomllib.loads((root / "library/tags.toml").read_text(encoding="utf-8")) == {
        "tags": ["待整理"]
    }
    ws = info(call)
    assert ws["issues"] == []
    assert ws["tags"] == ["React", "前端", "后端", "审查", "待整理"]

    # Idempotent tag_create + attaching to assets
    attach_res = call("tag_create", {"name": "待整理", "asset_ids": ["skill/s1", "skill/s2"]})
    assert attach_res["name"] == "待整理"
    assert attach_res["updated"] == 2
    assert call("tag_create", {"name": "待整理", "asset_ids": ["skill/s1"]})["updated"] == 0

    # Rename empty/defined tag and merge into an existing tag while preserving order & deduplicating
    call("tag_create", {"name": "归档"})
    assert call("tag_rename", {"old_name": "归档", "new_name": "精选"}) == {
        "name": "精选",
        "updated": 0,
        "tags": ["React", "前端", "后端", "审查", "待整理", "精选"],
    }
    # Merge "React" into "待整理": s1 had ["前端", "React", "待整理"] -> ["前端", "待整理"]; a1 had ["React", "审查"] -> ["待整理", "审查"]
    merge_res = call("tag_rename", {"old_name": "React", "new_name": "待整理"})
    assert merge_res["name"] == "待整理"
    assert merge_res["updated"] == 2
    assert "React" not in merge_res["tags"]
    assets_by_id = {a["id"]: a for a in info(call)["assets"]}
    assert assets_by_id["skill/s1"]["tags"] == ["前端", "待整理"]
    assert assets_by_id["subagent/a1"]["tags"] == ["待整理", "审查"]

    # tag_set_assets sets exact membership and keeps tag in tags.toml even when emptied
    set_res = call("tag_set_assets", {"name": "核心", "asset_ids": ["skill/s2", "subagent/a1"]})
    assert set_res["name"] == "核心"
    assert set_res["updated"] == 2
    assert "核心" in set_res["tags"]
    clear_res = call("tag_set_assets", {"name": "核心", "asset_ids": []})
    assert clear_res["updated"] == 2
    assert "核心" in clear_res["tags"]
    assert all("核心" not in a["tags"] for a in info(call)["assets"])

    # tag_delete removes from both library/tags.toml and every asset meta.toml
    del_res = call("tag_delete", {"name": "待整理"})
    assert del_res == {
        "deleted": "待整理",
        "updated": 3,
        "tags": ["前端", "后端", "审查", "核心", "精选"],
    }
    assert "待整理" not in tomllib.loads((root / "library/tags.toml").read_text(encoding="utf-8"))["tags"]
    assert all("待整理" not in a["tags"] for a in info(call)["assets"])

    # Verify library/tags.toml is recognized as a managed library file by git_status & git_publish
    import subprocess

    remote_repo = root.parent / "remote.git"
    subprocess.run(["git", "init", "--bare", "-b", "main", str(remote_repo)], check=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=root, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=root, check=True)
    subprocess.run(["git", "config", "user.name", "Tester"], cwd=root, check=True)
    subprocess.run(["git", "remote", "add", "origin", str(remote_repo)], cwd=root, check=True)
    (root / ".gitignore").write_text(".local/\n", encoding="utf-8")
    subprocess.run(["git", "add", ".gitignore", "targets"], cwd=root, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=root, check=True)
    subprocess.run(["git", "push", "-u", "origin", "main"], cwd=root, check=True)
    status = call("git_status", {})
    assert any(c["path"] == "library/tags.toml" for c in status["changes"])
    assert status["other_changes"] == 0 and status["can_push"]
    published = call("git_publish", {"message": "chore: sync tags"})
    assert published["changes"] == [] and published["ahead"] == 0


def test_history_diagnostic_source_before_source_and_backup_path(workspace):
    root, call = workspace
    check_links(root)
    repo = root.parent / "diag-proj"
    repo.mkdir()
    call("project_create", {"id": "diag", "name": "Diag", "path": str(repo)})
    saved = call("asset_save", SKILL)
    expected_source = str((root / saved["source"]).resolve())

    # Pre-populate identical directory at destination to trigger 'adopt' with persistent backup_path
    dest = repo / ".claude/skills/demo"
    dest.mkdir(parents=True)
    (dest / "SKILL.md").write_text(SKILL["content"], encoding="utf-8")

    assign(call, "diag", [], ["skill/demo"])
    state = info(call)
    assert state["plan"][0]["action"] == "adopt"
    assert execute(call, state)["applied"] == 1

    adopt_event = call("history", {"page": 1, "page_size": 10})["items"][0]
    assert adopt_event["action"] == "adopt"
    assert adopt_event["source"] == expected_source
    assert adopt_event["before_source"] == ""
    assert adopt_event["backup_path"] != "" and Path(adopt_event["backup_path"]).exists()

    # Simulate a source path move (e.g. upstream relocation) to trigger 'relink' and populate before_source
    old_payload = root / saved["source"]
    relocated = root / "library/github/acme/repo/default/demo"
    relocated.parent.mkdir(parents=True)
    old_payload.rename(relocated)
    meta_path = root / "library/skill/demo/meta.toml"
    meta_data = tomllib.loads(meta_path.read_text(encoding="utf-8"))
    meta_data["upstream"] = {
        "provider": "github",
        "repo": "acme/repo",
        "channel": "default",
        "path": "demo",
        "revision": "",
        "ref": "",
        "digest": "",
        "modified": False,
    }
    import tomli_w

    meta_path.write_bytes(tomli_w.dumps(meta_data).encode("utf-8"))

    relink_state = info(call)
    assert relink_state["plan"][0]["action"] == "relink"
    assert call(
        "apply",
        {"revision": relink_state["revision"], "keys": [relink_state["plan"][0]["key"]]},
    )["applied"] == 1

    events = call("history", {})
    relink_event = events[0]
    assert relink_event["action"] == "relink"
    assert relink_event["source"] == str(relocated.resolve())
    assert relink_event["before_source"] == expected_source
    assert relink_event["backup_path"] == ""

    # Unassign & remove still populates source from before_record with empty before_source
    assign(call, "diag", [], [])
    assert execute(call, info(call))["applied"] == 1
    remove_event = call("history", {})[0]
    assert remove_event["action"] == "remove"
    assert remove_event["source"] == str(relocated.resolve())
    assert remove_event["before_source"] == ""
    assert remove_event["backup_path"] == ""


def test_multi_device_mac_binding_and_auto_sync(tmp_path, monkeypatch):
    import subprocess

    base = tmp_path.resolve()
    check_links(base)

    # Set up a bare origin and two checkouts simulating Device A and Device B
    origin = base / "origin.git"
    subprocess.run(["git", "init", "--bare", "-b", "main", str(origin)], check=True)

    clone_a = base / "clone-a"
    subprocess.run(["git", "clone", str(origin), str(clone_a)], check=True)
    for key, val in (("user.name", "Tester"), ("user.email", "test@example.com")):
        subprocess.run(["git", "config", key, val], cwd=clone_a, check=True)
    (clone_a / ".gitignore").write_text(".local/\n", encoding="utf-8")
    (clone_a / "targets").mkdir(parents=True)
    (clone_a / "targets/global.toml").write_text(
        "[assignments]\ncodex = []\nclaude = []\n", encoding="utf-8"
    )
    subprocess.run(["git", "add", ".gitignore", "targets/global.toml"], cwd=clone_a, check=True)
    subprocess.run(["git", "commit", "-m", "bootstrap"], cwd=clone_a, check=True)
    subprocess.run(["git", "push", "-u", "origin", "main"], cwd=clone_a, check=True)

    clone_b = base / "clone-b"
    subprocess.run(["git", "clone", str(origin), str(clone_b)], check=True)
    for key, val in (("user.name", "Tester"), ("user.email", "test@example.com")):
        subprocess.run(["git", "config", key, val], cwd=clone_b, check=True)

    home_a = base / "home-device-a"
    home_b = base / "home-device-b"
    ops_a = Operations(clone_a, home_a).dispatch
    ops_b = Operations(clone_b, home_b).dispatch

    # Reading workspace() MUST NOT create targets/devices.toml or dirty Git worktree
    ws_a0 = ops_a("workspace", {})
    ws_b0 = ops_b("workspace", {})
    assert not (clone_a / "targets/devices.toml").exists()
    assert not (clone_b / "targets/devices.toml").exists()
    mac_a = ws_a0["current_device"]["mac"]
    mac_b = ws_b0["current_device"]["mac"]
    assert mac_a != mac_b
    assert ws_a0["current_device"]["is_current"] is True
    assert len(ws_a0["devices"]) == 1

    # Device A creates skills and binds 3 projects including nested folders
    work_a = base / "work-a"
    (work_a / "enjoyshop").mkdir(parents=True)
    (work_a / "study/chatbot").mkdir(parents=True)
    (work_a / "rfc-video/video").mkdir(parents=True)

    ops_a("asset_save", SKILL)
    ops_a(
        "asset_save",
        {
            "kind": "skill",
            "slug": "helper",
            "content": "---\nname: helper\ndescription: Helper\n---\n# Helper\n",
        },
    )
    ops_a("project_create", {"id": "enjoyshop", "name": "EnjoyShop", "path": str(work_a / "enjoyshop")})
    ops_a("project_create", {"id": "chatbot", "name": "ChatBot", "path": str(work_a / "study/chatbot")})
    ops_a(
        "project_create",
        {"id": "rfc-video", "name": "RFC Video", "path": str(work_a / "rfc-video/video")},
    )
    for pid in ("enjoyshop", "chatbot", "rfc-video"):
        assign(ops_a, pid, [], ["skill/demo"])

    # Saving Device A alias also auto-applies pending safe symlinks on Device A
    save_a = ops_a("device_save", {"name": "MacBook-Pro-A"})
    assert save_a["device"]["name"] == "MacBook-Pro-A"
    assert save_a["applied"] == 3
    assert (work_a / "enjoyshop/.claude/skills/demo").is_symlink()
    assert (work_a / "study/chatbot/.claude/skills/demo").is_symlink()
    assert (work_a / "rfc-video/video/.claude/skills/demo").is_symlink()

    # Pre-register a Windows device record with Windows paths without failing local_path validation
    win_mac = "02:fe:dc:ba:98:76"
    save_win = ops_a(
        "device_save",
        {
            "device_id": win_mac,
            "name": "Office-Windows-PC",
            "projects": {"enjoyshop": r"D:\Work\enjoyshop"},
        },
    )
    assert save_win["applied"] == 0
    assert save_win["device"]["projects"] == {"enjoyshop": r"D:\Work\enjoyshop"}
    assert save_win["device"]["is_current"] is False

    # Publish from Device A and pull on Device B
    ops_a("git_publish", {"message": "feat: add projects and device A bindings"})
    pull_b1 = ops_b("git_pull", {})
    assert pull_b1["auto_synced"] == 0  # Device B has not bound local folders yet

    ws_b1 = ops_b("workspace", {})
    assert ws_b1["current_device"]["id"] == mac_b
    assert ws_b1["current_device"]["projects"] == {}
    assert [d["id"] for d in ws_b1["devices"]] == [mac_b, mac_a, win_mac]
    assert all(
        t["path"] is None for t in ws_b1["targets"] if t["id"] != "global"
    )

    # Device B sets up differently located workspace parent dir and runs device_scan_projects
    work_b = base / "work-b"
    (work_b / "enjoyshop").mkdir(parents=True)
    (work_b / "study/chatbot").mkdir(parents=True)
    (work_b / "rfc-video/video").mkdir(parents=True)
    (work_b / "node_modules/enjoyshop").mkdir(parents=True)
    (work_b / ".git/enjoyshop").mkdir(parents=True)

    # Pre-populate a real conflict directory in enjoyshop to ensure _auto_apply_safe NEVER overwrites conflicts
    conflict_dir = work_b / "enjoyshop/.codex/agents"
    conflict_dir.mkdir(parents=True)

    scan_res = ops_b("device_scan_projects", {"parent_dir": str(work_b)})
    assert scan_res["matched"] == {
        "enjoyshop": str((work_b / "enjoyshop").resolve()),
        "chatbot": str((work_b / "study/chatbot").resolve()),
        "rfc-video": str((work_b / "rfc-video/video").resolve()),
    }
    assert scan_res["applied"] == 3
    assert (work_b / "enjoyshop/.claude/skills/demo").is_symlink()
    assert (work_b / "study/chatbot/.claude/skills/demo").is_symlink()
    assert (work_b / "rfc-video/video/.claude/skills/demo").is_symlink()

    # Verify Device A and Windows paths in targets/devices.toml were untouched by Device B
    devices_toml = tomllib.loads((clone_b / "targets/devices.toml").read_text(encoding="utf-8"))[
        "devices"
    ]
    assert devices_toml[mac_a]["projects"]["enjoyshop"] == str((work_a / "enjoyshop").resolve())
    assert devices_toml[win_mac]["projects"]["enjoyshop"] == r"D:\Work\enjoyshop"
    assert devices_toml[mac_b]["projects"]["rfc-video"] == str(
        (work_b / "rfc-video/video").resolve()
    )

    # Multi-NIC MAC rotation: switching primary MAC from Wi-Fi to Ethernet dock still matches Device B!
    dock_mac = "02:aa:bb:cc:dd:ee"
    monkeypatch.setenv("LSH_DEVICE_MAC", f"{mac_b},{dock_mac}")
    ops_b("device_save", {"name": "MacMini-B"})
    monkeypatch.setenv("LSH_DEVICE_MAC", dock_mac)
    ws_b_docked = ops_b("workspace", {})
    assert ws_b_docked["current_device"]["id"] == mac_b
    assert ws_b_docked["current_device"]["name"] == "MacMini-B"
    assert set(ws_b_docked["current_device"]["macs"]) >= {mac_b, dock_mac}
    monkeypatch.delenv("LSH_DEVICE_MAC", raising=False)

    # Device A assigns a second skill and publishes; Device B pulls (even with uncommitted devices.toml!)
    # and git_pull automatically creates the new symlinks on Device B!
    assign(ops_a, "enjoyshop", [], ["skill/demo", "skill/helper"])
    ops_a("git_publish", {"message": "feat: assign helper to enjoyshop"})
    pull_b2 = ops_b("git_pull", {})
    assert pull_b2["auto_synced"] == 1
    assert (work_b / "enjoyshop/.claude/skills/helper").is_symlink()

    # Unbinding a project via device_save empty string auto-removes its managed symlinks
    unbind_res = ops_b("device_save", {"projects": {"chatbot": ""}})
    assert "chatbot" not in unbind_res["device"]["projects"]
    assert unbind_res["applied"] == 1
    assert not (work_b / "study/chatbot/.claude/skills/demo").exists()

    # Validation checks: duplicate folder binding & removing current active device are rejected
    with pytest.raises(ValueError, match="已绑定其他项目"):
        ops_b("device_save", {"projects": {"chatbot": str(work_b / "enjoyshop")}})
    with pytest.raises(ValueError, match="不能移除当前正在使用的本机设备记录"):
        ops_b("device_remove", {"device_id": mac_b})

    # Removing retired non-current Windows device succeeds
    assert ops_b("device_remove", {"device_id": win_mac}) == {"removed": win_mac}
    assert win_mac not in {d["id"] for d in ops_b("workspace", {})["devices"]}

    # Deleting a project removes it across ALL devices in targets/devices.toml
    ops_b("git_publish", {"message": "chore: sync device B bindings"})
    ops_a("git_pull", {})
    assign(ops_a, "chatbot", [], [])
    ops_a("device_save", {})  # auto-removes chatbot symlink on Device A
    assert ops_a("project_remove", {"key": "chatbot"}) == {"removed": "chatbot"}
    final_devices = tomllib.loads((clone_a / "targets/devices.toml").read_text(encoding="utf-8"))[
        "devices"
    ]
    assert all("chatbot" not in entry.get("projects", {}) for entry in final_devices.values())


def test_device_id_parsers_and_cross_os_resilience(tmp_path):
    from hub.device_id import _linux_macs, _parse_networksetup_ports, detect_device, normalize_mac

    assert normalize_mac("3C-06-30-1E-36-F6") == "3c:06:30:1e:36:f6"
    assert normalize_mac("00:00:00:00:00:00") is None
    assert normalize_mac("ff:ff:ff:ff:ff:ff") is None
    assert normalize_mac("N/A") is None

    # macOS networksetup prioritizes Wi-Fi (en0), then Ethernet (en3/en4), then Thunderbolt en*,
    # excluding Thunderbolt Bridge (bridge0) when physical en* ports exist.
    sample_macos = """
Hardware Port: Ethernet Adapter (en3)
Device: en3
Ethernet Address: ba:75:43:26:04:b3

Hardware Port: Thunderbolt Bridge
Device: bridge0
Ethernet Address: 36:69:25:72:49:40

Hardware Port: Wi-Fi
Device: en0
Ethernet Address: 3c:06:30:1e:36:f6

Hardware Port: Thunderbolt 1
Device: en1
Ethernet Address: 36:69:25:72:49:44
"""
    assert _parse_networksetup_ports(sample_macos) == [
        "3c:06:30:1e:36:f6",
        "ba:75:43:26:04:b3",
        "36:69:25:72:49:44",
    ]

    # Linux /sys/class/net scanner skips virtual interfaces and prioritizes NICs with /device
    net_root = tmp_path / "sys_net"
    for iface, addr, real in (
        ("lo", "00:00:00:00:00:00", False),
        ("docker0", "02:42:ac:11:00:01", False),
        ("veth123", "02:42:ac:11:00:02", False),
        ("wlan0", "aa:bb:cc:dd:ee:02", True),
        ("enp3s0", "aa:bb:cc:dd:ee:01", True),
    ):
        d = net_root / iface
        d.mkdir(parents=True)
        (d / "address").write_text(addr + "\n", encoding="utf-8")
        if real:
            (d / "device").mkdir()
    assert _linux_macs(net_root) == ["aa:bb:cc:dd:ee:01", "aa:bb:cc:dd:ee:02"]

    # Deterministic isolated synthetic MAC has unicast/globally-unique lower 2 bits cleared
    det = detect_device(tmp_path / "synthetic-home")
    first_octet = int(det["mac"].split(":")[0], 16)
    assert (first_octet & 0x03) == 0
    assert det == detect_device(tmp_path / "synthetic-home")

    # Synced missing project path or invalid tool override on current device never crashes workspace()
    root = tmp_path / "resilient-hub"
    (root / "targets/projects").mkdir(parents=True)
    (root / "targets/global.toml").write_text(
        "[assignments]\ncodex = []\nclaude = []\n", encoding="utf-8"
    )
    (root / "targets/projects/unmounted.toml").write_text(
        'name = "Unmounted"\n[assignments]\ncodex = ["skill/demo"]\nclaude = []\n',
        encoding="utf-8",
    )
    ops = Operations(root, tmp_path / "synthetic-home")
    ops.dispatch("asset_save", SKILL)
    (root / "targets/devices.toml").write_text(
        f'[devices."{det["mac"]}"]\n'
        f'name = "TestMac"\nmac = "{det["mac"]}"\nmacs = ["{det["mac"]}"]\nplatform = "macOS"\n'
        f'[devices."{det["mac"]}".projects]\n'
        f'unmounted = "{(tmp_path / "does-not-exist-ssd").as_posix()}"\n'
        f'[devices."{det["mac"]}".tools]\n'
        f'codex = "relative/invalid/override"\n',
        encoding="utf-8",
    )
    ws = ops.dispatch("workspace", {})
    assert ws["plan"][0]["action"] == "conflict"
    assert "项目路径不存在" in ws["plan"][0]["reason"]





