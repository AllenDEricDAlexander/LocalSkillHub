"""Exercise local batch creation through the shared operation API."""

from pathlib import Path

import pytest
import tomli_w

from hub import catalog
from hub.operations import Operations


def skill(slug, name=None, **fields):
    return {
        "kind": "skill",
        "slug": slug,
        "content": f"---\nname: {name or slug}\ndescription: Test skill\n---\n# Instructions\n",
        **fields,
    }


def agent(slug, name=None, **fields):
    return {
        "kind": "subagent",
        "slug": slug,
        "content": (
            f'name="{name or slug}"\ndescription="Review"\n'
            'developer_instructions="Review the changes."\n'
        ),
        **fields,
    }


@pytest.fixture
def client(tmp_path):
    root = tmp_path.resolve() / "workspace"
    (root / "targets").mkdir(parents=True)
    (root / "targets/global.toml").write_text("[assignments]\ncodex=[]\nclaude=[]\n")
    return root, Operations(root, tmp_path.resolve() / "home").dispatch


def snapshot(root):
    """Compare existing files and directories without including local cache files."""
    result = {}
    for folder in ("library", "targets"):
        base = root / folder
        for path in [base, *base.rglob("*")]:
            if path.is_dir():
                result[path.relative_to(root)] = None
            elif path.is_file():
                result[path.relative_to(root)] = (path.read_bytes(), path.stat().st_mtime_ns)
    return result


def test_batch_creates_mixed_local_resources_and_uses_one_inventory(client, monkeypatch):
    root, call = client
    drafts = [
        agent("review", name="helper", category="研发", tags=["agent"], summary="代码审查"),
        skill("my-helper", name="helper", category="研发", tags=["skill", "skill"]),
    ]
    inventory = catalog.inventory
    scans = 0

    def count_scans(*args, **kwargs):
        nonlocal scans
        scans += 1
        return inventory(*args, **kwargs)

    monkeypatch.setattr(catalog, "inventory", count_scans)
    result = call("asset_create_batch", {"group": " 我的工具 ", "items": drafts})
    assert scans == 1
    assets = result["assets"]
    assert [asset["id"] for asset in assets] == ["subagent/review", "skill/my-helper"]
    assert [asset["source"] for asset in assets] == [
        "library/subagent/review/helper.toml",
        "library/skill/my-helper/helper",
    ]
    assert assets[0]["summary"] == "代码审查"
    assert assets[1]["tags"] == ["skill"]
    for draft, asset in zip(drafts, assets, strict=True):
        assert asset["group"] == "我的工具"
        assert asset["origin"] == "本地" and asset["upstream"] is None
        detail = call("asset_detail", {"asset_id": asset["id"]})
        assert detail.pop("content") == draft["content"]
        assert detail.pop("tree")
        assert detail == asset

    state = call("workspace", {})
    assert {asset["id"]: asset for asset in state["assets"]} == {asset["id"]: asset for asset in assets}
    assert state["issues"] == state["plan"] == []
    assert all(not ids for ids in state["targets"][0]["assignments"].values())
    before = snapshot(root)
    with pytest.raises(ValueError, match="资源已存在"):
        call("asset_create_batch", {"group": "我的工具", "items": drafts})
    assert snapshot(root) == before


def test_batch_can_create_without_a_group_and_join_an_existing_group(client):
    _, call = client
    standalone = call("asset_create_batch", {"items": [skill("standalone")]})["assets"][0]
    initial = call("asset_save", {**skill("initial"), "group": "自用"})
    extension = call("asset_create_batch", {"group": "自用", "items": [agent("new")]})["assets"][0]
    assert "group" not in standalone
    assert initial["group"] == extension["group"] == "自用"
    assert all(asset["upstream"] is None for asset in (standalone, initial, extension))


@pytest.mark.parametrize(
    "invalid",
    [
        skill("GOOD", name="unrelated"),
        skill("other", name="Good"),
        skill("../escape"),
        skill("syntax", content="broken"),
        agent("syntax", content='name="broken"\ndescription="description"\n'),
        agent("syntax", content='name = "broken"\n[invalid'),
        skill("bad-category", category=" "),
        skill("bad-tag", tags=[" "]),
        skill("edited", updated_at=None),
        skill("external", upstream={"repo": "owner/repo"}),
        skill("nested-group", group="other"),
    ],
)
def test_invalid_member_leaves_no_partial_group(client, invalid):
    root, call = client
    before = snapshot(root)
    with pytest.raises(ValueError):
        call("asset_create_batch", {"group": "我的工具", "items": [skill("good"), invalid]})
    assert snapshot(root) == before
    assert not (root / "library").exists()


@pytest.mark.parametrize("group", ["\n我的工具", "我的\x7f工具", "a" * 65])
def test_rejects_invalid_group_names_before_creating_resources(client, group):
    root, call = client
    with pytest.raises(ValueError):
        call("asset_create_batch", {"group": group, "items": [skill("demo")]})
    with pytest.raises(ValueError):
        call("asset_save", {**skill("demo"), "group": group})
    assert not (root / "library").exists()


def test_empty_batch_and_unrecognized_fields_are_rejected(client):
    root, call = client
    with pytest.raises(ValueError, match="请求参数无效"):
        call("asset_create_batch", {"group": "我的工具", "items": []})
    with pytest.raises(ValueError, match="请求参数无效"):
        call("asset_create_batch", {"items": [skill("demo")], "root": str(root.parent)})
    assert not (root / "library").exists()


def test_batch_checks_existing_local_and_upstream_names_and_broken_ids(client):
    root, call = client
    call("asset_save", skill("existing", name="existing-install"))
    coordinates = {
        "provider": "github",
        "repo": "owner/skills",
        "path": "skills/upstream",
        "channel": "default",
    }
    entry = catalog.upstream_path(root, coordinates) / "SKILL.md"
    entry.parent.mkdir(parents=True)
    entry.write_text(skill("remote", name="upstream")["content"], encoding="utf-8")
    metadata = root / "library/skill/remote/meta.toml"
    metadata.parent.mkdir()
    metadata.write_text(tomli_w.dumps({"category": "研发", "upstream": coordinates}), encoding="utf-8")
    (root / "library/subagent").mkdir()
    (root / "library/subagent/broken").mkdir()
    before = snapshot(root)
    for item in [
        skill("Existing", name="unrelated"),
        skill("new-local", name="Existing-Install"),
        skill("new-remote", name="Upstream"),
        agent("BROKEN"),
    ]:
        with pytest.raises(ValueError, match="资源已存在|同名资源"):
            call("asset_create_batch", {"items": [skill("another"), item]})
        assert snapshot(root) == before


def test_failed_staging_and_publication_roll_back_existing_library(client, monkeypatch):
    root, call = client
    call("asset_save", skill("existing", name="existing-install"))
    before = snapshot(root)
    drafts = {"group": "自用", "items": [skill("first"), agent("second")]}

    write = catalog._write_new_asset

    def fail_write(staging, kind, name, content, metadata):
        write(staging, kind, name, content, metadata)
        if name == "second":
            raise OSError("test staging failure")

    with monkeypatch.context() as patch:
        patch.setattr(catalog, "_write_new_asset", fail_write)
        with pytest.raises(ValueError, match="test staging failure"):
            call("asset_create_batch", drafts)
        assert snapshot(root) == before

    rename = Path.rename

    def fail_rename(path, destination):
        if destination == root / "library/subagent/second" and path.name.startswith(".staging-"):
            assert (root / "library/skill/first").is_dir()
            raise OSError("test publication failure")
        return rename(path, destination)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "rename", fail_rename)
        with pytest.raises(ValueError, match="test publication failure"):
            call("asset_create_batch", drafts)
        assert snapshot(root) == before

    assert len(call("asset_create_batch", drafts)["assets"]) == 2


def test_failed_readback_rolls_back_even_a_new_library(client, monkeypatch):
    root, call = client
    before = snapshot(root)
    read_entry = catalog._entry

    def fail_readback(root, kind, slug, **kwargs):
        if slug == "second":
            raise OSError("test readback failure")
        return read_entry(root, kind, slug, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(catalog, "_entry", fail_readback)
        with pytest.raises(ValueError, match="test readback failure"):
            call("asset_create_batch", {"items": [skill("first"), agent("second")]})
    assert snapshot(root) == before
    assert not (root / "library").exists()
