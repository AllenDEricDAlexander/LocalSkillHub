"""Exercise upstream batch checks and pulls against an isolated resource library."""

import shutil
import tomllib
from pathlib import Path

import pytest
import tomli_w

from hub import catalog, upstream, upstream_fetch
from hub.operations import Operations

COORD = {"provider": "github", "repo": "author/demos", "ref": "main"}


def skill(name, body="original"):
    return f"---\nname: {name}\ndescription: Test {name}\n---\n{body}\n".encode()


def agent(name, body="original"):
    return f'name="{name}"\ndescription="Test"\ndeveloper_instructions="{body}"\n'.encode()


@pytest.fixture
def client(tmp_path, monkeypatch):
    class Provider:
        def __init__(self):
            self.revision = "a" * 40
            self.files = {}
            self.calls = []
            self.before_fetch = None

        def fetch(self, provider, repo, ref, destination, paths=None):
            self.calls.append((provider, repo, ref, paths))
            if self.before_fetch:
                self.before_fetch()
            for path, content in self.files.items():
                if paths is not None and not any(
                    not item or path == item or path.startswith(item + "/") for item in paths
                ):
                    continue
                file = destination / path
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(content)
            return self.revision

    provider = Provider()
    root = tmp_path.resolve()
    (root / "targets").mkdir()
    (root / "targets/global.toml").write_text("[assignments]\ncodex=[]\nclaude=[]\n")
    call = Operations(root, root / "home").dispatch
    monkeypatch.setattr(upstream_fetch, "fetch", provider.fetch)
    return call, root, provider


def import_group(call, channel, paths, *, kind="skill"):
    preview = call("upstream_preview", {**COORD, "channel": channel, "kind": kind})
    chosen = {row["path"]: row["key"] for row in preview["items"] if row["status"] == "new"}
    assert set(paths) <= chosen.keys(), [(row["path"], row["reason"]) for row in preview["items"]]
    call("upstream_apply", {"token": preview["token"], "keys": [chosen[path] for path in paths]})
    return {row["path"]: row["asset_id"] for row in preview["items"] if row["path"] in paths}


def clone_legacy_group(root, original, paths, channel):
    # Prior releases allowed the same upstream resource in different groups.
    # Seed that historical layout directly to verify updates still work.
    result = {}
    for path in paths:
        item = catalog.detail(root, original[path])
        old_meta = root / "library" / item["id"] / "meta.toml"
        metadata = tomllib.loads(old_meta.read_text(encoding="utf-8"))
        metadata["upstream"]["channel"] = channel
        destination = catalog.upstream_path(root, metadata["upstream"])
        shutil.copytree(root / item["source"], destination)
        identifier = "skill/" + channel + "-" + item["slug"]
        meta = root / "library" / identifier / "meta.toml"
        meta.parent.mkdir(parents=True)
        meta.write_text(tomli_w.dumps(metadata), encoding="utf-8")
        result[path] = identifier
    return result


def groups(result):
    return {row["channel"]: row for row in result["groups"]}


def rows(result):
    return {row["path"]: row for row in result["items"]}


def library_state(root):
    return {
        path.relative_to(root).as_posix(): (path.read_bytes(), path.stat().st_mtime_ns)
        for folder in (root / "library", root / "targets")
        for path in folder.rglob("*")
        if path.is_file()
    }


def payload(root, asset_id):
    return root / catalog.detail(root, asset_id)["source"] / "SKILL.md"


def test_check_and_pull_reconcile_all_registered_groups_with_one_download(client):
    call, root, remote = client
    remote.files = {
        f"{path}/SKILL.md": skill(path) for path in ("changed", "same", "gone", "invalid", "blocked")
    }
    stock = import_group(call, "stock", ["changed", "same", "gone", "invalid", "blocked"])
    second = clone_legacy_group(root, stock, ["changed", "same"], "second")
    untouched = clone_legacy_group(root, stock, ["changed"], "untouched")
    modified = payload(root, stock["changed"])
    modified.write_bytes(skill("changed", "local customization"))
    unchanged = payload(root, stock["same"])
    original_stat = unchanged.stat()
    before = library_state(root)

    remote.revision = "b" * 40
    remote.files = {
        "changed/SKILL.md": skill("changed", "upstream"),
        "same/SKILL.md": skill("same"),
        "invalid/SKILL.md": skill("some-other-name"),
        "blocked/SKILL.md": skill("blocked"),
        "blocked/credentials.toml": b"blocked secret file",
        "new/SKILL.md": skill("new"),
    }
    expected_paths = ["blocked", "changed", "gone", "invalid", "same"]
    request = {**COORD, "channels": ["stock", "second"], "apply": False}

    remote.calls.clear()
    checked = groups(call("upstream_batch", request))
    assert remote.calls == [("github", "author/demos", "main", expected_paths)]
    assert library_state(root) == before
    assert not any((root / ".local" / upstream.PREVIEWS).iterdir())
    assert checked["stock"]["applied"] == checked["stock"]["synced"] == 0
    assert rows(checked["stock"])["changed"]["status"] == "update"
    assert rows(checked["stock"])["same"]["status"] == "same"
    assert rows(checked["stock"])["same"]["sync_metadata"] is True
    assert rows(checked["stock"])["gone"]["status"] == "missing"
    assert rows(checked["stock"])["invalid"]["status"] == "conflict"
    assert rows(checked["stock"])["blocked"]["status"] == "conflict"
    assert "new" not in rows(checked["stock"])

    remote.calls.clear()
    pulled = groups(call("upstream_batch", {**request, "apply": True}))
    assert remote.calls == [("github", "author/demos", "main", expected_paths)]
    for channel in ("stock", "second"):
        assert [
            (row["key"], row["status"], row["sync_metadata"]) for row in pulled[channel]["items"]
        ] == [(row["key"], row["status"], row["sync_metadata"]) for row in checked[channel]["items"]]
        assert (pulled[channel]["applied"], pulled[channel]["synced"]) == (1, 1)
        assert not pulled[channel].get("error")
    assert modified.read_bytes() == skill("changed", "upstream")
    assert unchanged.stat().st_mtime_ns == original_stat.st_mtime_ns
    assert unchanged.stat().st_ino == original_stat.st_ino
    assert payload(root, second["changed"]).read_bytes() == skill("changed", "upstream")
    assert payload(root, untouched["changed"]).read_bytes() == skill("changed")
    assert payload(root, stock["gone"]).read_bytes() == skill("gone")
    assert payload(root, stock["invalid"]).read_bytes() == skill("invalid")
    assert payload(root, stock["blocked"]).read_bytes() == skill("blocked")
    for group in (stock, second):
        for path in ("changed", "same"):
            record = catalog.detail(root, group[path])["upstream"]
            assert record["revision"] == remote.revision
            assert record["modified"] is False
    assert catalog.detail(root, untouched["changed"])["upstream"]["revision"] != remote.revision
    assert not any((root / ".local" / upstream.PREVIEWS).iterdir())
    backups = root / ".local" / upstream.BACKUPS
    assert any(
        file.read_bytes() == skill("changed", "local customization")
        for file in backups.rglob("SKILL.md")
    )
    assert not (root / "library/github/author/demos/stock/new").exists()
    assert (root / "targets/global.toml").read_bytes() == before["targets/global.toml"][0]

    backup_count = len(list(backups.iterdir()))
    rechecked = groups(call("upstream_batch", request))
    for channel in ("stock", "second"):
        for path in ("changed", "same"):
            assert rows(rechecked[channel])[path]["status"] == "same"
            assert rows(rechecked[channel])[path]["sync_metadata"] is False
    repeated = groups(call("upstream_batch", {**request, "apply": True}))
    assert all(group["applied"] == group["synced"] == 0 for group in repeated.values())
    assert len(list(backups.iterdir())) == backup_count


def test_failed_group_rolls_back_and_next_group_still_updates(client, monkeypatch):
    call, root, remote = client
    remote.files = {"x/SKILL.md": skill("x"), "y/SKILL.md": skill("y"), "z/SKILL.md": skill("z")}
    first = import_group(call, "first", ["x", "y"])
    second = import_group(call, "second", ["z"])
    before = {identifier: catalog.detail(root, identifier) for identifier in first.values()}
    remote.revision = "b" * 40
    remote.files = {f"{name}/SKILL.md": skill(name, "new") for name in ("x", "y", "z")}
    original_rename = Path.rename
    broken_meta = root / "library" / first["y"] / "meta.toml"

    def fail_stage_install(self, target):
        if target == broken_meta and self.parent.parent.name == "stage":
            raise OSError("simulated group install error")
        return original_rename(self, target)

    monkeypatch.setattr(Path, "rename", fail_stage_install)
    remote.calls.clear()
    response = groups(call("upstream_batch", {**COORD, "channels": ["first", "second"], "apply": True}))
    assert len(remote.calls) == 1
    assert "simulated group install error" in response["first"]["error"]
    assert response["first"]["applied"] == response["first"]["synced"] == 0
    assert response["second"]["applied"] == 1 and not response["second"].get("error")
    for identifier in first.values():
        assert catalog.detail(root, identifier) == before[identifier]
    assert payload(root, second["z"]).read_bytes() == skill("z", "new")
    assert not any((root / ".local" / upstream.PREVIEWS).iterdir())


def test_network_and_intervening_local_edits_preserve_current_data(client):
    call, root, remote = client
    remote.files = {"x/SKILL.md": skill("x"), "y/SKILL.md": skill("y")}
    first = import_group(call, "first", ["x"])
    second = import_group(call, "second", ["y"])
    original = library_state(root)
    remote.revision = "b" * 40
    remote.files = {f"{name}/SKILL.md": skill(name, "upstream") for name in ("x", "y")}
    request = {**COORD, "channels": ["first", "second"], "apply": True}

    def network_error():
        raise ValueError("network unavailable")

    remote.before_fetch = network_error
    with pytest.raises(ValueError, match="network unavailable"):
        call("upstream_batch", request)
    assert library_state(root) == original
    assert not any((root / ".local" / upstream.PREVIEWS).iterdir())

    entry = catalog.detail(root, first["x"])

    def edit_during_download():
        catalog.update_metadata(root, entry["id"], "设计", [], "summary", entry["updated_at"])

    remote.before_fetch = edit_during_download
    response = groups(call("upstream_batch", request))
    assert "本地资源已发生变化" in response["first"]["error"]
    assert response["first"]["applied"] == 0 and response["second"]["applied"] == 1
    assert payload(root, first["x"]).read_bytes() == skill("x")
    assert catalog.detail(root, first["x"])["category"] == "设计"
    assert payload(root, second["y"]).read_bytes() == skill("y", "upstream")
    assert not any((root / ".local" / upstream.PREVIEWS).iterdir())


def test_invalid_requests_do_not_download_or_apply_unregistered_groups(client):
    call, root, remote = client
    remote.files = {"x/SKILL.md": skill("x")}
    import_group(call, "stock", ["x"])
    before = library_state(root)
    remote.calls.clear()
    for channels in ([], ["stock", "STOCK"]):
        with pytest.raises(ValueError):
            call("upstream_batch", {**COORD, "channels": channels, "apply": True})
    with pytest.raises(ValueError):
        call("upstream_batch", {**COORD, "channels": ["stock"], "apply": "true"})
    with pytest.raises(ValueError):
        call("upstream_batch", {**COORD, "channels": ["stock"], "apply": True, "download": str(root)})
    for request in (
        {**COORD, "channels": ["unknown"]},
        {**COORD, "channels": ["stock"], "ref": "other"},
    ):
        response = call("upstream_batch", {**request, "apply": True})
        assert response["revision"] == "" and response["groups"][0]["error"]
    assert not remote.calls
    assert library_state(root) == before


def test_batch_updates_exact_subagent_toml_and_leaves_skill_group_alone(client):
    call, root, remote = client
    remote.files = {
        "agents/review.toml": agent("review"),
        "skills/example/SKILL.md": skill("example"),
    }
    subagent = import_group(call, "common", ["agents/review.toml"], kind="subagent")
    skill_group = import_group(call, "common", ["skills/example"], kind="skill")
    agent_id = subagent["agents/review.toml"]
    source = root / catalog.detail(root, agent_id)["source"]
    assert source.is_file()
    source.write_bytes(agent("review", "local"))
    untouched = payload(root, skill_group["skills/example"])
    remote.revision = "b" * 40
    remote.files = {
        "agents/review.toml": agent("review", "upstream"),
        "agents/added.toml": agent("added"),
        "skills/example/SKILL.md": skill("example", "new"),
    }
    remote.calls.clear()
    request = {**COORD, "channels": ["common"], "kind": "subagent"}
    checked = groups(call("upstream_batch", {**request, "apply": False}))
    assert remote.calls == [("github", "author/demos", "main", ["agents/review.toml"])]
    assert list(rows(checked["common"])) == ["agents/review.toml"]
    assert rows(checked["common"])["agents/review.toml"]["status"] == "update"
    assert source.read_bytes() == agent("review", "local")
    pulled = groups(call("upstream_batch", {**request, "apply": True}))
    assert pulled["common"]["applied"] == 1 and not pulled["common"].get("error")
    assert source.read_bytes() == agent("review", "upstream")
    assert untouched.read_bytes() == skill("example")
    assert list(rows(pulled["common"])) == ["agents/review.toml"]
    assert catalog.detail(root, agent_id)["upstream"]["revision"] == remote.revision
    assert (groups(call("upstream_batch", {**request, "apply": True}))["common"]["applied"]) == 0


def test_filtered_pull_never_writes_hidden_siblings(client):
    call, root, remote = client
    remote.files = {f"{name}/SKILL.md": skill(name) for name in ("shown", "hidden")}
    ids = import_group(call, "default", ["shown", "hidden"])
    remote.files = {f"{name}/SKILL.md": skill(name, "new") for name in ids}
    request = {**COORD, "channels": ["default"], "apply": True, "asset_ids": [ids["shown"]]}
    hidden = payload(root, ids["hidden"])
    original = hidden.read_bytes()
    result = groups(call("upstream_batch", request))["default"]
    assert result["applied"] == 1
    assert payload(root, ids["shown"]).read_bytes() == skill("shown", "new")
    assert hidden.read_bytes() == original
    after = library_state(root)
    for selection in ([], ["skill/unknown"], [ids["shown"], "subagent/other"]):
        with pytest.raises(ValueError):
            call("upstream_batch", {**request, "asset_ids": selection})
        assert library_state(root) == after
