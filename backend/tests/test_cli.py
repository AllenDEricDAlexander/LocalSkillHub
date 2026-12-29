"""Exercise the public headless CLI in a fresh interpreter and private workspace."""

import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1]
GROUP = "我的开发工具"


def skill(name="demo"):
    return f"---\nname: {name}\ndescription: 中文测试\n---\n# 使用说明\n"


def agent(name="review"):
    return f'name="{name}"\ndescription="代码审查"\ndeveloper_instructions="Check the changes."\n'


@pytest.fixture
def cli(tmp_path):
    base = tmp_path.resolve()
    root = base / "带 空格的资源库"
    home = base / "home"
    home.mkdir()
    (root / "targets").mkdir(parents=True)
    (root / "library").mkdir()
    (root / "targets/global.toml").write_text("[assignments]\ncodex=[]\nclaude=[]\n", encoding="utf-8")

    # Inherit only process/platform settings. CLI tools honor numerous path
    # overrides (CODEX_HOME, CLAUDE_CONFIG_DIR, PI_CONFIG_DIR, etc.) that
    # must never resolve to the developer's actual installations in this test.
    allowed = {"PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TMPDIR", "TMP", "TEMP"}
    env = {key: value for key, value in os.environ.items() if key.upper() in allowed}
    env.update(
        HOME=str(home),
        USERPROFILE=str(home),
        APPDATA=str(home / "AppData/Roaming"),
        LOCALAPPDATA=str(home / "AppData/Local"),
        XDG_CONFIG_HOME=str(home / ".config"),
        LOCALSKILLHUB_ROOT=str(root),
        PYTHONUTF8="1",
        PYTHONIOENCODING="utf-8",
    )

    def run(*arguments, stdin=None, ok=True, explicit_root=True):
        command = [sys.executable, "-m", "hub"]
        if explicit_root:
            command.extend(("--root", str(root)))
        result = subprocess.run(
            [*command, *map(str, arguments)],
            cwd=BACKEND,
            env=env,
            input=stdin if isinstance(stdin, str) else json.dumps(stdin, ensure_ascii=False),
            capture_output=True,
            encoding="utf-8",
            timeout=30,
            check=False,
        )
        assert "Traceback" not in result.stderr, result.stderr
        if ok:
            assert result.returncode == 0, result.stderr
            assert result.stderr == ""
            return json.loads(result.stdout)
        assert result.returncode != 0, result.stdout
        assert not result.stdout, result.stdout
        error = json.loads(result.stderr)
        assert isinstance(error["error"], str) and error["error"]
        return error["error"]

    return run, root, home


def _create_mixed_group(run):
    created = run(
        "batch",
        "--file",
        "-",
        stdin={
            "group": GROUP,
            "items": [
                {"kind": "skill", "slug": "demo", "content": skill()},
                {"kind": "agent", "slug": "review", "content": agent()},
            ],
        },
    )
    assert {item["id"] for item in created["assets"]} == {"skill/demo", "subagent/review"}
    assert all(item["group"] == GROUP and not item["upstream"] for item in created["assets"])


def test_actual_cli_create_read_and_update_local_group(cli):
    run, root, _ = cli
    first = run(
        "create",
        "skill",
        "standalone",
        "--file",
        "-",
        "--category",
        "前端",
        "--summary",
        "中文摘要",
        "--tag",
        "单元测试",
        stdin=skill("standalone"),
    )
    assert first["id"] == "skill/standalone" and not first["upstream"]
    _create_mixed_group(run)
    # The env-selected root and the explicitly selected root read the same files.
    assets = run("--pretty", "list", explicit_root=False)
    assert assets["count"] == 3 and assets["issues"] == []
    grouped = run("list", "--group", f"local-group:{GROUP}", "--local")
    assert grouped["count"] == 2
    assert {entry["id"] for entry in grouped["assets"]} == {"skill/demo", "subagent/review"}
    assert run("list", "--kind", "agent", "--query", GROUP)["count"] == 1
    group = next(row for row in run("groups")["groups"] if row["title"] == GROUP)
    assert group["key"] == f"local-group:{GROUP}" and group["source"] == "本地"
    assert group["ids"] == ["skill/demo", "subagent/review"]
    assert run("show", "agent/review")["content"] == agent()
    assert run("show", "skill/standalone")["content"] == skill("standalone")
    content = skill("standalone") + "新内容\n"
    updated = run(
        "update", first["id"], "--file", "-", "--updated-at", first["updated_at"], stdin=content
    )
    assert updated["summary"] == "中文摘要" and updated["tags"] == ["单元测试"]
    assert updated["category"] == "前端"
    assert (root / updated["source"] / "SKILL.md").read_text(encoding="utf-8") == content
    error = run(
        "update",
        first["id"],
        "--file",
        "-",
        "--updated-at",
        first["updated_at"],
        stdin=skill("standalone"),
        ok=False,
    )
    assert "资源已变更" in error
    assert run("show", first["id"])["content"] == content


def test_cli_assignment_uses_compatible_group_members_without_overwriting_other_tools(cli):
    run, root, home = cli
    _create_mixed_group(run)
    run("create", "skill", "existing", "--file", "-", stdin=skill("existing"))
    initial = run("assign", "skill/existing", "--tool", "codex")
    assert initial["added"] == ["skill/existing"]

    config = root / "targets/global.toml"
    before = config.read_bytes()
    preview = run("assign", "--tool", "codex", "--group", GROUP, "--dry-run")
    assert preview["dry_run"] and preview["added"] == ["skill/demo", "subagent/review"]
    assert preview["assigned_count"] == 3 and config.read_bytes() == before
    assigned = run("assign", "--tool", "codex", "--group", GROUP)
    assert assigned["added"] == preview["added"] and assigned["assigned_count"] == 3
    claude = run("assign", "--tool", "claude", "--group", GROUP)
    assert claude["added"] == ["skill/demo"] and claude["skipped"] == ["subagent/review"]
    tools = run("tools")["tools"]
    assert len(tools) == 15
    assert next(item for item in tools if item["id"] == "codex")["kinds"] == ["skill", "subagent"]
    error = run("assign", "agent/review", "--tool", "claude", ok=False)
    assert "仅支持 Codex" in error
    unchanged = run("assign", "agent/review", "--tool", "codex")
    assert unchanged["added"] == [] and unchanged["assigned_count"] == 3

    preview = run("assign", "--tool", "codex", "--group", GROUP, "--remove", "--dry-run")
    assert preview["removed"] == ["skill/demo", "subagent/review"]
    actual = run("assign", "--tool", "codex", "--group", GROUP, "--remove")
    assert actual["removed"] == preview["removed"] and actual["assigned_count"] == 1
    target = next(item for item in run("targets")["targets"] if item["id"] == "global")
    assert target["assignments"]["codex"] == ["skill/existing"]
    assert target["assignments"]["claude"] == ["skill/demo"]
    assert not (home / ".codex").exists() and not (home / ".claude").exists()
    plan = run("plan")
    assert plan["issues"] == [] and plan["revision"]
    assert {row["asset_id"] for row in plan["plan"]} == {"skill/existing", "skill/demo"}
    assert all(row["action"] == "create" for row in plan["plan"])
    assert all(Path(row["destination"]).is_relative_to(home) for row in plan["plan"])


def test_cli_schema_generic_dispatch_and_json_failures(cli):
    run, root, home = cli
    schemas = run("schema")
    assert "asset_create_batch" in schemas["operations"]
    assert "workspace" in schemas["read_only"] and "asset_save" not in schemas["read_only"]
    batch = run("schema", "asset_create_batch")
    assert batch["requires_yes"] and {"group", "items"} <= batch["input"]["properties"].keys()
    read = run("schema", "workspace")
    assert read["requires_yes"] is False
    current = run("call", "workspace")
    assert current["root"] == str(root) and current["assets"] == []
    assert all(Path(path).is_relative_to(home) for path in current["homes"].values() if path)

    request = {"kind": "skill", "slug": "generic", "content": skill("generic")}
    error = run("call", "asset_save", "--file", "-", stdin=request, ok=False)
    assert "--yes" in error and run("list")["count"] == 0
    result = run("call", "asset_save", "--file", "-", "--yes", stdin=request)
    assert result["id"] == "skill/generic"
    error = run("call", "__dict__", "--yes", ok=False)
    assert "未知操作" in error
    error = run("schema", "not-found", ok=False)
    assert "未知操作" in error
    error = run("call", "workspace", "--file", "-", stdin="{", ok=False)
    assert error
    error = run("call", "workspace", "--file", "-", stdin={"path": str(root)}, ok=False)
    assert "请求参数无效" in error
    error = run("list", "--kind", "invalid", ok=False)
    assert "invalid" in error
    error = run("show", "agent/nonexistent", ok=False)
    assert "不存在" in error

    broken_batch = {
        "items": [
            {"kind": "skill", "slug": "valid", "content": skill("valid")},
            {"kind": "agent", "slug": "invalid", "content": "not a valid TOML agent"},
        ]
    }
    error = run("batch", "--file", "-", stdin=broken_batch, ok=False)
    assert "第 2 个成员 subagent/invalid" in error
    assert [row["id"] for row in run("list")["assets"]] == ["skill/generic"]
    assert run("list", "--json", "--local", "--ids-only")["ids"] == ["skill/generic"]
    assert "找不到资源分组" in run("upstream", "pull", "--yes", "--group", "", ok=False)


def test_cli_no_upstream_and_legacy_snapshot(cli):
    run, root, _ = cli
    _create_mixed_group(run)
    initial_plan = run("plan")
    assert set(initial_plan) == {"issues", "revision", "plan"}
    assert initial_plan["plan"] == []
    assert run("upstream", "check") == {"kind": "skill", "apply": False, "sources": [], "failed": 0}
    error = run("upstream", "pull", ok=False)
    assert "--yes" in error
    assert run("upstream", "pull", "--yes", "--kind", "agent") == {
        "kind": "subagent",
        "apply": True,
        "sources": [],
        "failed": 0,
    }
    error = run("upstream", "check", "--group", GROUP, ok=False)
    assert "没有选定类型的上游资源" in error
    run("assign", "skill/demo", "--tool", "codex")
    snapshot = root.parent / "catalog.sqlite"
    result = run("snapshot", "--output", snapshot, "--commit", "test-commit")
    assert result == {"output": str(snapshot), "commit": "test-commit"}
    with sqlite3.connect(snapshot) as db:
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert {row[0] for row in db.execute("SELECT id FROM assets")} == {
            "skill/demo",
            "subagent/review",
        }
        assert db.execute("SELECT * FROM assignments").fetchall() == [("global", "codex", "skill/demo")]
        assert db.execute("SELECT value FROM metadata WHERE key='commit'").fetchone() == ("test-commit",)
