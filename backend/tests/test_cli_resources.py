"""Exercise the resource commands through their parser and the shared operations."""

import argparse
import io
import json

import pytest
import tomli_w

from hub import catalog
from hub.cli_resources import group_members, normalize_asset_id, register
from hub.operations import Operations


def skill_text(name):
    return f"---\nname: {name}\ndescription: Demo skill\n---\n# Usage\n"


def agent_text(name):
    return f'name="{name}"\ndescription="Review"\ndeveloper_instructions="Review the code."\n'


@pytest.fixture
def workspace(tmp_path):
    root = tmp_path.resolve() / "library-root"
    (root / "targets").mkdir(parents=True)
    (root / "targets/global.toml").write_text("[assignments]\ncodex=[]\nclaude=[]\n")
    return root, Operations(root, root.parent / "home")


@pytest.fixture
def invoke(workspace):
    _, ops = workspace
    parser = argparse.ArgumentParser()
    register(parser.add_subparsers(required=True))

    def run(*arguments):
        args = parser.parse_args(arguments)
        return args.handler(ops, args)

    return run


def test_cli_create_and_batch_are_visible_in_desktop(workspace, invoke, monkeypatch):
    root, ops = workspace
    monkeypatch.setattr("sys.stdin", io.StringIO(skill_text("first")))
    first = invoke(
        "create",
        "skill",
        "first",
        "--file",
        "-",
        "--group",
        "我的资源",
        "--category",
        "研发工具",
        "--tag",
        "测试",
        "--summary",
        "自定义用途",
    )
    assert first["id"] == "skill/first"
    assert first["group"] == "我的资源"
    document = {
        "group": "我的资源",
        "items": [
            {"kind": "skill", "slug": "second", "content": skill_text("second")},
            {"kind": "agent", "slug": "review", "content": agent_text("review")},
        ],
    }
    batch_file = root.parent / "批量资源.json"
    batch_file.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")
    result = invoke("batch", "--file", str(batch_file))
    assert {asset["id"] for asset in result["assets"]} == {"skill/second", "subagent/review"}
    listed = invoke("list", "--group", "我的资源")
    assert listed["count"] == 3 and listed["issues"] == []
    assert {asset["group_key"] for asset in listed["assets"]} == {"local-group:我的资源"}
    groups = invoke("groups")["groups"]
    assert groups == [
        {
            "key": "local-group:我的资源",
            "title": "我的资源",
            "source": "本地",
            "custom": True,
            "ids": ["skill/first", "skill/second", "subagent/review"],
            "count": 3,
        }
    ]
    assert invoke("list", "--kind", "agent", "--local")["assets"][0]["id"] == "subagent/review"
    assert invoke("show", "agent/review")["content"] == agent_text("review")
    assert invoke("list", "--query", "测试 自定义用途")["count"] == 1
    state = ops.dispatch("workspace", {})
    assert {asset["id"] for asset in state["assets"]} == set(groups[0]["ids"])
    assert all(not asset["upstream"] for asset in state["assets"])


def test_import_copies_skill_attachments_and_supports_relative_paths(workspace, invoke, monkeypatch):
    root, _ = workspace
    folder = root.parent / "外部目录" / "source-skill"
    folder.mkdir(parents=True)
    (folder / "SKILL.md").write_text(skill_text("source-skill"), encoding="utf-8")
    (folder / "scripts").mkdir()
    (folder / "scripts/check.py").write_text("print('example')\n", encoding="utf-8")
    agent = folder.parent / "review.toml"
    agent.write_text(agent_text("imported-review"), encoding="utf-8")
    monkeypatch.chdir(root)
    imported = invoke("import", "skill", "../外部目录/source-skill", "--group", "工具")
    copied = root / imported["source"] / "scripts/check.py"
    assert copied.read_bytes() == (folder / "scripts/check.py").read_bytes()
    assert invoke("show", "skill/source-skill")["tree"] == ["SKILL.md", "scripts/check.py"]
    imported = invoke(
        "import", "agent", "../外部目录/review.toml", "--slug", "review", "--group", "工具"
    )
    assert imported["id"] == "subagent/review" and imported["name"] == "imported-review"
    with pytest.raises((ValueError, OSError)):
        invoke("import", "skill", "../外部目录")
    assert invoke("list")["count"] == 2


def test_local_update_preserves_metadata_and_checks_version(workspace, invoke, monkeypatch):
    root, _ = workspace
    source_file = root.parent / "body.md"
    source_file.write_text(skill_text("demo"), encoding="utf-8")
    original = invoke(
        "create",
        "skill",
        "demo",
        "--file",
        str(source_file),
        "--group",
        "独立组",
        "--category",
        "前端",
        "--tag",
        "CSS",
        "--tag",
        "UI",
        "--summary",
        "自定义摘要",
    )
    original_metadata = (root / "library/skill/demo/meta.toml").read_bytes()
    updated_content = skill_text("demo") + "\nUpdate"
    monkeypatch.setattr("sys.stdin", io.StringIO(updated_content))
    updated = invoke("update", "skill/demo", "--file", "-", "--updated-at", original["updated_at"])
    assert {field: updated[field] for field in ("group", "category", "tags", "summary")} == {
        field: original[field] for field in ("group", "category", "tags", "summary")
    }
    assert (root / "library/skill/demo/meta.toml").read_bytes() == original_metadata
    assert updated["updated_at"] != original["updated_at"]
    monkeypatch.setattr("sys.stdin", io.StringIO(skill_text("demo")))
    with pytest.raises(ValueError, match="资源已变更"):
        invoke("update", "skill/demo", "--file", "-", "--updated-at", original["updated_at"])
    assert invoke("show", "skill/demo")["content"] == updated_content


def _upstream_skill(root):
    upstream = {
        "provider": "github",
        "repo": "Author/Resources",
        "channel": "default",
        "path": "skills/shared",
    }
    payload = catalog.upstream_path(root, upstream)
    payload.mkdir(parents=True)
    (payload / "SKILL.md").write_text(skill_text("shared"), encoding="utf-8")
    folder = root / "library/skill/shared"
    folder.mkdir(parents=True)
    (folder / "meta.toml").write_text(
        tomli_w.dumps(
            {
                "category": "测试",
                "tags": [],
                "upstream": upstream,
            }
        ),
        encoding="utf-8",
    )
    return payload


def test_group_selection_is_unambiguous_and_upstream_detach_explicit(workspace, invoke, monkeypatch):
    root, ops = workspace
    payload = _upstream_skill(root)
    original = invoke("show", "skill/shared")
    monkeypatch.setattr("sys.stdin", io.StringIO(agent_text("local-review")))
    invoke("create", "agent", "review", "--file", "-", "--group", "Author/Resources")
    with pytest.raises(ValueError, match="分组名称有歧义"):
        invoke("list", "--group", "Author/Resources", "--kind", "skill")
    listed = invoke("list", "--group", "github:author/resources")["assets"]
    assert [row["id"] for row in listed] == ["skill/shared"]
    assert [
        row["id"]
        for row in group_members(ops.dispatch("workspace", {})["assets"], "local-group:Author/Resources")
    ] == ["subagent/review"]
    groups = invoke("groups")["groups"]
    assert [(row["key"], row["source"]) for row in groups] == [
        ("github:author/resources", "GitHub"),
        ("local-group:Author/Resources", "本地"),
    ]
    with pytest.raises(ValueError, match="--detach"):
        invoke("group", "我的资源", "agent/review", "skill/shared")
    assert invoke("show", "agent/review")["group"] == "Author/Resources"
    assert invoke("show", "skill/shared")["upstream"] == original["upstream"]
    monkeypatch.setattr("sys.stdin", io.StringIO(skill_text("shared") + "\nEdit"))
    with pytest.raises(ValueError, match="向上游提交修改"):
        invoke("update", "skill/shared", "--file", "-", "--updated-at", original["updated_at"])
    assert (payload / "SKILL.md").read_bytes() == skill_text("shared").encode()
    result = invoke("group", "我的资源", "agent/review", "skill/shared", "--detach")
    assert result["updated"] == 2
    assert invoke("list", "--local", "--group", "我的资源")["count"] == 2
    detached = invoke("show", "skill/shared")
    assert not detached["upstream"] and detached["source"] == original["source"]
    assert (payload / "SKILL.md").read_bytes() == skill_text("shared").encode()
    with pytest.raises(ValueError, match="找不到资源分组"):
        invoke("list", "--group", "does-not-exist")


def test_invalid_batch_does_not_create_partial_resources(workspace, invoke, monkeypatch):
    _, ops = workspace
    document = {
        "group": "组",
        "items": [
            {"kind": "skill", "slug": "good", "content": skill_text("good")},
            {"kind": "agent", "slug": "bad", "content": "invalid"},
        ],
    }
    monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(document)))
    with pytest.raises(ValueError):
        invoke("batch", "--file", "-")
    assert ops.dispatch("workspace", {})["assets"] == []
    monkeypatch.setattr("sys.stdin", io.StringIO('{"items":'))
    with pytest.raises(ValueError, match="JSON 无效"):
        invoke("batch", "--file", "-")


def test_default_groups_and_asset_alias_validation(workspace, invoke, monkeypatch):
    _, ops = workspace
    monkeypatch.setattr("sys.stdin", io.StringIO(agent_text("agent-demo")))
    invoke("create", "agent", "agent-demo", "--file", "-")
    groups = invoke("groups")["groups"]
    assert groups[0]["key"] == "local:未分类"
    assert invoke("list", "--group", "未分类")["count"] == 1
    assert normalize_asset_id("agent/agent-demo") == "subagent/agent-demo"
    with pytest.raises(ValueError):
        normalize_asset_id("agent/../hidden")
    result = invoke("group", "临时组", "subagent/agent-demo")
    assert result["updated"] == 1
    result = invoke("group", "", "agent/agent-demo")
    assert result["updated"] == 1
    assert not ops.dispatch("asset_detail", {"asset_id": "subagent/agent-demo"}).get("group")
