"""Exercise maintenance groups, fork updates and link identity through the RPC API."""

import os

import pytest

from hub import catalog, upstream_fetch
from hub.operations import Operations

STOCK = {"provider": "github", "repo": "author/resources", "channel": "default", "ref": ""}
SKILL = {"kind": "skill", "slug": "draft", "content": "---\nname: draft\ndescription: Draft\n---\n"}
AGENT = {
    "kind": "subagent",
    "slug": "helper",
    "content": 'name="helper"\ndescription="Helper"\ndeveloper_instructions="Assist"\n',
}
BACKUPS = ".local/resource-group-backups"


def versions(*assets):
    return [{"id": asset["id"], "updated_at": asset["updated_at"]} for asset in assets]


def current(call, asset):
    return call("asset_detail", {"asset_id": asset["id"]})


@pytest.fixture
def client(tmp_path, monkeypatch):
    root = tmp_path.resolve() / "workspace"
    (root / "targets").mkdir(parents=True)
    (root / "targets/global.toml").write_text("[assignments]\ncodex=[]\nclaude=[]\n")
    home = root.parent / "home"
    call = Operations(root, home).dispatch
    source = {
        "author/resources": {
            "revision": "a" * 40,
            "files": {
                "skills/draft/SKILL.md": SKILL["content"].encode(),
                "agents/helper.toml": AGENT["content"].encode(),
            },
        },
        "me/resources": {
            "revision": "b" * 40,
            "files": {
                "skills/draft/SKILL.md": (SKILL["content"] + "fork implementation").encode(),
                "agents/helper.toml": AGENT["content"].replace("Assist", "Fork").encode(),
            },
        },
    }
    requests = []

    def fetch(provider, repo, ref, destination, paths=None):
        requests.append((provider, repo, ref, paths))
        for path, content in source[repo]["files"].items():
            if paths is not None and not any(
                not item or path == item or path.startswith(item + "/") for item in paths
            ):
                continue
            dest = destination / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(content)
        return source[repo]["revision"]

    monkeypatch.setattr(upstream_fetch, "fetch", fetch)
    return call, root, home, requests, source


def import_upstream(call, kind, coordinate=STOCK):
    preview = call("upstream_preview", {**coordinate, "kind": kind})
    row = next(item for item in preview["items"] if item["status"] == "new")
    call("upstream_apply", {"token": preview["token"], "keys": [row["key"]]})
    return current(call, {"id": row["asset_id"]})


def metadata(root, asset):
    return root / "library" / asset["id"] / "meta.toml"


def test_local_groups_creation_and_import_preserve_group_on_edit(client, tmp_path):
    call, _root, _, _, _ = client
    skill = call("asset_save", {**SKILL, "group": "开发工具"})
    assert skill["group"] == "开发工具"
    edited = call("asset_save", {**SKILL, "group": "", "updated_at": skill["updated_at"]})
    assert edited["group"] == "开发工具"
    file = tmp_path.resolve() / "helper.toml"
    file.write_text(AGENT["content"], encoding="utf-8")
    subagent = call(
        "import_asset", {"kind": "subagent", "slug": "helper", "path": str(file), "group": "测试组"}
    )
    assert subagent["group"] == "测试组"
    result = call(
        "resource_group", {"assets": versions(edited, subagent), "action": "local", "group": "工具"}
    )
    assert result["updated"] == 2
    assert all(asset["group"] == "工具" for asset in result["assets"])
    assert all(not asset["upstream"] for asset in result["assets"])
    cleared = call(
        "resource_group", {"assets": versions(*result["assets"]), "action": "local", "group": ""}
    )
    assert cleared["updated"] == 2 and all(not asset.get("group") for asset in cleared["assets"])
    repeated = call(
        "resource_group", {"assets": versions(*cleared["assets"]), "action": "local", "group": ""}
    )
    assert repeated["updated"] == 0 and not repeated["backup"]


def test_local_then_fork_keeps_installed_skill_and_agent_links(client):
    call, root, home, requests, upstreams = client
    if os.name == "nt":
        probe = root.parent / "probe-link"
        try:
            probe.symlink_to(root, target_is_directory=True)
            probe.unlink()
        except OSError:
            pytest.skip("Windows needs Developer Mode or symlink privilege")

    skill = import_upstream(call, "skill")
    agent = import_upstream(call, "subagent")
    ids = [skill["id"], agent["id"]]
    before = {asset["id"]: metadata(root, asset).read_bytes() for asset in (skill, agent)}
    state = call("workspace", {})
    call(
        "assign",
        {"key": "global", "codex": ids, "claude": [], "previous": state["targets"][0]["assignments"]},
    )
    state = call("workspace", {})
    call("apply", {"revision": state["revision"], "keys": [row["key"] for row in state["plan"]]})
    targets = (root / "targets/global.toml").read_bytes()
    installed_skill = home / ".codex/skills/draft"
    installed_agent = home / ".codex/agents/helper.toml"
    assert installed_skill.is_symlink() and installed_agent.is_symlink()
    assert installed_skill.samefile(root / skill["source"])
    assert installed_agent.samefile(root / agent["source"])

    requests.clear()
    local = call(
        "resource_group", {"assets": versions(skill, agent), "action": "local", "group": "我的资源"}
    )
    assert local["updated"] == 2
    for old, new in zip((skill, agent), local["assets"], strict=True):
        assert new["source"] == old["source"]
        assert not new["upstream"] and new["managed_source"] == old["upstream"]
        assert new["group"] == "我的资源"
        assert (root / local["backup"] / old["id"] / "meta.toml").read_bytes() == before[old["id"]]
    assert not requests
    for kind in ("skill", "subagent"):
        error = call(
            "upstream_batch",
            {
                **{key: value for key, value in STOCK.items() if key != "channel"},
                "channels": ["default"],
                "kind": kind,
                "apply": True,
            },
        )
        assert error["groups"][0]["error"]
    assert not requests

    edited = call(
        "asset_save",
        {
            **SKILL,
            "content": SKILL["content"] + "local only",
            "updated_at": local["assets"][0]["updated_at"],
        },
    )
    assert (installed_skill / "SKILL.md").read_text(encoding="utf-8").endswith("local only")
    switched = call(
        "resource_group",
        {
            "assets": versions(edited, local["assets"][1]),
            "action": "fork",
            "group": "fork",
            "repo": "me/resources",
            "ref": "develop",
        },
    )
    assert switched["updated"] == 2 and not requests
    assert (installed_skill / "SKILL.md").read_text(encoding="utf-8").endswith("local only")
    for old, new in zip((skill, agent), switched["assets"], strict=True):
        assert new["upstream"] == {
            **old["upstream"],
            "repo": "me/resources",
            "channel": "fork",
            "ref": "develop",
            "revision": "",
            "digest": "",
            "modified": False,
        }
        assert new["source"] == old["source"]
        assert new["managed_source"] == old["upstream"]
        assert not new.get("group")
    assert all(row["action"] == "keep" for row in call("workspace", {})["plan"])

    for kind in ("skill", "subagent"):
        pulled = call(
            "upstream_batch",
            {
                "provider": "github",
                "repo": "me/resources",
                "ref": "develop",
                "channels": ["fork"],
                "kind": kind,
                "apply": True,
            },
        )
        assert pulled["groups"][0]["applied"] == 1
    assert (installed_skill / "SKILL.md").read_bytes() == upstreams["me/resources"]["files"][
        "skills/draft/SKILL.md"
    ]
    assert installed_agent.read_bytes() == upstreams["me/resources"]["files"]["agents/helper.toml"]
    assert installed_skill.samefile(root / skill["source"]) and installed_agent.samefile(
        root / agent["source"]
    )
    assert all(row["action"] == "keep" for row in call("workspace", {})["plan"])
    assert (root / "targets/global.toml").read_bytes() == targets


def test_validate_entire_selection_before_changing_any_metadata(client):
    call, root, _, requests, _ = client
    skill = import_upstream(call, "skill")
    agent = import_upstream(call, "subagent")
    changed = call(
        "asset_labels",
        {
            "asset_id": agent["id"],
            "updated_at": agent["updated_at"],
            "category": "测试",
            "tags": [],
            "summary": "",
        },
    )
    before = metadata(root, skill).read_bytes()
    for selection in (versions(skill, agent), versions(skill, skill)):
        with pytest.raises(ValueError):
            call("resource_group", {"assets": selection, "action": "local", "group": "test"})
        assert metadata(root, skill).read_bytes() == before
        assert not (root / BACKUPS).exists()
    requests.clear()
    with pytest.raises(ValueError, match="当前来源不同"):
        call(
            "resource_group",
            {
                "assets": versions(skill, changed),
                "action": "fork",
                "group": "",
                "repo": "Author/Resources",
                "ref": "main",
            },
        )
    assert not requests and not (root / BACKUPS).exists()


def test_partial_metadata_write_rolls_back_previous_assets(client, monkeypatch):
    call, root, _, _, _ = client
    first = call("asset_save", SKILL)
    second = call("asset_save", AGENT)
    original = {asset["id"]: metadata(root, asset).read_bytes() for asset in (first, second)}
    original_atomic = catalog._atomic_write

    def fail_second(path, data, **kwargs):
        if path == metadata(root, second):
            raise OSError("simulated metadata write failure")
        return original_atomic(path, data, **kwargs)

    monkeypatch.setattr(catalog, "_atomic_write", fail_second)
    with pytest.raises(ValueError, match="simulated metadata write failure"):
        call("resource_group", {"assets": versions(first, second), "action": "local", "group": "test"})
    for asset in (first, second):
        assert metadata(root, asset).read_bytes() == original[asset["id"]]
        assert current(call, asset)["updated_at"] == asset["updated_at"]
    assert not any((root / BACKUPS).iterdir())


def test_fork_rejects_existing_tracked_path_in_other_group(client):
    call, root, _, requests, source = client
    original = import_upstream(call, "skill")
    source["me/resources"]["files"]["skills/draft/SKILL.md"] = (
        SKILL["content"].replace("name: draft", "name: fork-existing")
    ).encode()
    other = import_upstream(call, "skill", {**STOCK, "repo": "me/resources", "channel": "other"})
    before = [metadata(root, asset).read_bytes() for asset in (original, other)]
    requests.clear()
    with pytest.raises(ValueError, match="目标仓库已有对应资源"):
        call(
            "resource_group",
            {
                "assets": versions(original),
                "action": "fork",
                "group": "default",
                "repo": "me/resources",
                "ref": "",
            },
        )
    assert not requests and not (root / BACKUPS).exists()
    assert before == [metadata(root, asset).read_bytes() for asset in (original, other)]


def test_direct_fork_overwrites_only_after_pull_and_can_detach_again(client):
    call, root, _, requests, source = client
    original = import_upstream(call, "skill")
    requests.clear()
    body = root / original["source"] / "SKILL.md"
    starting = body.read_bytes()
    forked_result = call(
        "resource_group",
        {
            "assets": versions(original),
            "action": "fork",
            "group": "",
            "repo": "me/resources",
            "ref": "develop",
        },
    )
    forked = forked_result["assets"][0]
    assert forked["source"] == original["source"]
    assert (
        forked["managed_source"] == original["upstream"] and forked["upstream"]["channel"] == "default"
    )
    assert body.read_bytes() == starting and not requests
    pulled = call(
        "upstream_batch",
        {
            "provider": "github",
            "repo": "me/resources",
            "ref": "develop",
            "channels": ["default"],
            "apply": True,
        },
    )
    assert pulled["groups"][0]["applied"] == 1
    assert body.read_bytes() == source["me/resources"]["files"]["skills/draft/SKILL.md"]
    latest = current(call, original)
    detached = call(
        "resource_group",
        {
            "assets": versions(latest),
            "action": "local",
            "group": "",
        },
    )["assets"][0]
    assert detached["source"] == original["source"]
    assert not detached["upstream"]
    assert detached["managed_source"] == original["upstream"]
