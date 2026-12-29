import os
import subprocess
import sys
from pathlib import Path

import pytest

from hub import git_sync


def git(directory: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args],
        cwd=directory,
        text=True,
        capture_output=True,
        check=True,
    ).stdout.strip()


def identity(directory: Path) -> None:
    git(directory, "config", "user.name", "Test User")
    git(directory, "config", "user.email", "test@example.invalid")


def write(directory: Path, path: str, content: str = "example\n") -> Path:
    dest = directory / path
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(content, encoding="utf-8")
    return dest


@pytest.fixture(autouse=True)
def isolated_config(monkeypatch):
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_TERMINAL_PROMPT", "0")


@pytest.fixture
def clones(tmp_path):
    origin = tmp_path / "origin.git"
    origin.mkdir()
    git(origin, "init", "--bare", "-b", "main")
    first = tmp_path / "first"
    git(tmp_path, "clone", str(origin), str(first))
    identity(first)
    write(first, "README.md", "# LocalSkillHub\n")
    git(first, "add", "README.md")
    git(first, "commit", "-m", "Application bootstrap")
    git(first, "push", "-u", "origin", "main")
    second = tmp_path / "second"
    git(tmp_path, "clone", str(origin), str(second))
    identity(second)
    return first, second, origin


def test_impeccable_runtime_is_not_a_portable_payload(clones):
    first, _, _ = clones
    (first / ".git/info/exclude").write_text("/library/**/impeccable/.runtime/\n**/other/.runtime/\n")
    write(first, "library/github/example/tools/default/impeccable/.runtime/bin/.consolidate.lock")
    other = "library/skill/other/other/.runtime/rules.md"
    write(first, other)
    assert git_sync._ignored_payloads(first) == [other]


def test_publish_then_fetch_and_fast_forward(clones):
    first, second, origin = clones
    asset = "library/skill/ui/ui/SKILL.md"
    target = "targets/global.toml"
    write(first, asset, "# UI\n")
    write(first, target, 'assets = ["skill/ui"]\n')
    initial = git_sync.status(first)
    assert initial["can_push"] and not initial["can_pull"]
    assert initial["branch"] == "main"
    assert initial["other_changes"] == 0
    assert {row["path"] for row in initial["changes"]} == {asset, target}

    published = git_sync.publish(first, "Add UI skill")
    assert not published["changes"] and published["ahead"] == 0
    assert published["upstream"] == "origin/main"
    assert git(first, "rev-parse", "HEAD") == git(origin, "rev-parse", "main")
    assert git(second, "rev-parse", "HEAD") != git(first, "rev-parse", "HEAD")
    # Status is offline and reflects the last fetched remote state.
    assert git_sync.status(second)["behind"] == 0
    refreshed = git_sync.fetch(second)
    assert refreshed["behind"] == 1 and refreshed["can_pull"]
    pulled = git_sync.pull(second)
    assert pulled["behind"] == 0
    assert (second / asset).read_text(encoding="utf-8") == "# UI\n"

    (first / target).unlink()
    git_sync.publish(first, "Remove obsolete target")
    git_sync.pull(second)
    assert not (second / target).exists()


def test_upstream_bytes_and_labels_survive_a_second_checkout(clones, monkeypatch):
    from hub import catalog, upstream, upstream_fetch

    first, second, _ = clones
    project = Path(__file__).resolve().parents[2]
    for name in (".gitattributes", ".gitignore"):
        write(first, name, (project / name).read_text(encoding="utf-8"))
    git(first, "add", ".gitattributes", ".gitignore")
    git(first, "commit", "-m", "Configure checkout rules")
    git(first, "push", "origin", "main")
    git_sync.pull(second)
    git(second, "config", "core.autocrlf", "true")
    payload = b"---\r\nname: ui\r\ndescription: UI reviews\r\n---\r\n"

    def fetch(provider, repo, ref, destination, paths):
        folder = destination / "skills" / "ui"
        folder.mkdir(parents=True)
        (folder / "SKILL.md").write_bytes(payload)
        (folder / "LICENSE").write_bytes(b"license\r\n")
        return "1" * 40

    monkeypatch.setattr(upstream_fetch, "fetch", fetch)
    preview = upstream.preview(first, "github", "owner/tools")
    upstream.apply(first, preview["token"], [preview["items"][0]["key"]])
    saved = catalog.detail(first, "skill/ui")
    catalog.update_metadata(first, saved["id"], "前端", ["UI"], "检查界面", saved["updated_at"])
    git_sync.publish(first, "Add labeled UI skill")
    git_sync.pull(second)

    restored = catalog.detail(second, saved["id"])
    assert restored["summary"] == "检查界面" and restored["tags"] == ["UI"]
    assert restored["source"] == "library/github/owner/tools/default/skills/ui"
    source = second / restored["source"]
    assert (source / "SKILL.md").read_bytes() == payload
    assert upstream.digest(source) == restored["upstream"]["digest"]
    check = upstream.preview(second, "github", "owner/tools", registered_only=True)
    assert check["items"][0]["status"] == "same"


def test_nonmanaged_changes_and_commits_are_protected(clones):
    first, _, origin = clones
    remote_before = git(origin, "rev-parse", "main")
    write(first, "library/skill/x/SKILL.md")
    write(first, "README.md", "local code edit\n")
    git(first, "add", "README.md")
    state = git_sync.status(first)
    assert state["other_changes"] == 1
    assert not state["can_push"]
    with pytest.raises(ValueError, match="资源库之外"):
        git_sync.publish(first, "Do not include README")
    assert git(first, "diff", "--cached", "--name-only") == "README.md"
    assert git(origin, "rev-parse", "main") == remote_before
    git(first, "commit", "-m", "Unpublished program code")
    assert not git_sync.status(first)["can_push"]
    with pytest.raises(ValueError, match="待推送提交包含"):
        git_sync.publish(first, "Do not push code history")
    assert git(origin, "rev-parse", "main") == remote_before


def test_rename_across_scope_is_protected(clones):
    first, _, _ = clones
    write(first, "targets/global.toml")
    git_sync.publish(first, "Create target")
    git(first, "mv", "targets/global.toml", "global.toml")
    state = git_sync.status(first)
    assert state["other_changes"] == 1
    assert not state["can_push"]
    with pytest.raises(ValueError, match="资源库之外"):
        git_sync.publish(first, "Move outside scope")


def test_publish_rename_within_scope_and_skip_untracked_caches(clones):
    first, second, _ = clones
    write(first, "targets/old.toml")
    git_sync.publish(first, "Create target")
    git(first, "mv", "targets/old.toml", "targets/new.toml")
    write(first, "library/skill/ui/ui/SKILL.md")
    write(first, "library/skill/ui/ui/.cache/output.dat")
    write(first, "library/skill/ui/ui/node_modules/example/index.js")
    write(first, "library/skill/ui/ui/__pycache__/data.pyc")
    write(first, "library/skill/ui/ui/.DS_Store")
    git_sync.publish(first, "Rename and add skill")
    git_sync.pull(second)
    assert not (second / "targets/old.toml").exists()
    assert (second / "targets/new.toml").is_file()
    assert (second / "library/skill/ui/ui/SKILL.md").is_file()
    assert not (second / "library/skill/ui/ui/node_modules").exists()
    assert not git_sync.status(first)["changes"]


def test_publish_does_not_silently_omit_ignored_payload(clones):
    first, _, origin = clones
    git(first, "config", "core.excludesFile", str(write(first.parent, "excludes", "*.bin\n")))
    write(first, "library/skill/a/SKILL.md")
    write(first, "library/skill/a/image.bin")
    assert not git_sync.status(first)["can_push"]
    with pytest.raises(ValueError, match="资源文件被 Git 忽略"):
        git_sync.publish(first, "Do not omit binary resource")
    assert not git(origin, "ls-tree", "-r", "--name-only", "main", "--", "library")


def test_explicit_fetch_and_push_override_unrelated_config(clones):
    first, second, origin = clones
    git(first, "config", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/other")
    git(first, "config", "push.followTags", "true")
    git(first, "tag", "-a", "local-tag", "-m", "local tag")
    write(second, "targets/new.toml")
    git_sync.publish(second, "Remote change")
    write(first, "targets/old.toml")
    with pytest.raises(ValueError, match="远端包含新提交"):
        git_sync.publish(first, "Do not push stale state")
    (first / "targets/old.toml").unlink()
    assert git_sync.pull(first)["behind"] == 0
    write(first, "targets/old.toml")
    assert git_sync.publish(first, "Local change")["ahead"] == 0
    assert git(first, "rev-parse", "HEAD") == git(origin, "rev-parse", "main")
    assert not git(origin, "tag", "--list")


def test_pull_dirty_and_publish_diverged(clones):
    first, second, origin = clones
    write(first, "targets/a.toml")
    git_sync.publish(first, "Device A")
    write(second, "targets/b.toml")
    with pytest.raises(ValueError, match="未提交"):
        git_sync.pull(second)
    with pytest.raises(ValueError, match="远端包含新提交"):
        git_sync.publish(second, "Device B")
    assert git(second, "diff", "--cached", "--name-only") == ""
    git(second, "add", "targets/b.toml")
    git(second, "commit", "-m", "Device B offline")
    state = git_sync.status(second)
    assert state["ahead"] == 1 and state["behind"] == 1
    with pytest.raises(ValueError, match="merge 失败"):
        git_sync.pull(second)
    with pytest.raises(ValueError, match="远端包含新提交"):
        git_sync.publish(second, "Do not overwrite A")
    assert git(origin, "rev-parse", "main") == git(first, "rev-parse", "HEAD")


def test_unpublished_commit_can_retry_after_push_failure(clones, monkeypatch):
    first, second, origin = clones
    remote_before = git(origin, "rev-parse", "main")
    write(first, "targets/b.toml")
    execute = git_sync._git

    def fail_push(root, *args, **kwargs):
        if args[0] == "push":
            raise ValueError("Git push 失败：连接中断")
        return execute(root, *args, **kwargs)

    monkeypatch.setattr(git_sync, "_git", fail_push)
    with pytest.raises(ValueError, match="连接中断"):
        git_sync.publish(first, "Queued change")
    local_after = git(first, "rev-parse", "HEAD")
    assert local_after != remote_before
    assert git(origin, "rev-parse", "main") == remote_before
    state = git_sync.status(first)
    assert not state["changes"] and state["can_push"] and state["ahead"] == 1
    monkeypatch.setattr(git_sync, "_git", execute)
    git_sync.publish(first, "Retry")
    assert git(origin, "rev-parse", "main") == local_after
    git_sync.pull(second)
    assert (second / "targets/b.toml").is_file()


@pytest.mark.parametrize(
    "path,content",
    [
        ("library/skill/a/.env.local", "TOKEN=test\n"),
        ("library/subagent/a/a.toml", 'token = "ghp_' + "A" * 36 + '"\n'),
        ("library/skill/a/key.txt", "-----BEGIN PRIVATE KEY-----\n" + "A" * 64 + "\n"),
    ],
)
def test_sensitive_content_is_rejected(clones, path, content):
    first, _, origin = clones
    before = git(origin, "rev-parse", "main")
    write(first, path, content)
    with pytest.raises(ValueError, match="凭证或私钥") as caught:
        git_sync.publish(first, "Credential candidate")
    assert content.strip() not in str(caught.value)
    assert git(origin, "rev-parse", "main") == before
    assert git(first, "rev-parse", "HEAD") == before


def test_secret_in_unpushed_history_remains_protected(clones):
    first, _, origin = clones
    before = git(origin, "rev-parse", "main")
    path = write(first, "targets/.env", "TOKEN=secret\n")
    git(first, "add", "targets/.env")
    git(first, "commit", "-m", "Accidental secret")
    path.unlink()
    git(first, "add", "-u", "targets")
    git(first, "commit", "-m", "Delete secret")
    with pytest.raises(ValueError, match="凭证或私钥"):
        git_sync.publish(first, "Do not publish secret history")
    assert git(origin, "rev-parse", "main") == before


def test_symlink_is_rejected(clones):
    first, _, origin = clones
    before = git(origin, "rev-parse", "main")
    destination = first / "library/skill/external"
    destination.parent.mkdir(parents=True)
    try:
        destination.symlink_to(first / "README.md")
    except OSError:
        pytest.skip("Operating system has not enabled symlink creation")
    with pytest.raises(ValueError, match="软链接"):
        git_sync.publish(first, "Invalid link")
    assert git(origin, "rev-parse", "main") == before


def test_new_data_only_repo_without_upstream(tmp_path):
    origin = tmp_path / "origin.git"
    origin.mkdir()
    git(origin, "init", "--bare", "-b", "main")
    first = tmp_path / "first"
    first.mkdir()
    git(first, "init", "-b", "main")
    identity(first)
    git(first, "remote", "add", "origin", str(origin))
    write(first, "targets/global.toml")
    assert git_sync.status(first)["can_push"]
    result = git_sync.publish(first, "Initial resources")
    assert result["upstream"] == "origin/main"
    assert git(origin, "rev-parse", "main") == git(first, "rev-parse", "HEAD")


def test_status_without_repository_or_remote_and_diagnostic_redaction(tmp_path):
    assert not git_sync.status(tmp_path)["can_push"]
    git(tmp_path, "init", "-b", "main")
    assert not git_sync.status(tmp_path)["can_push"]
    git(tmp_path, "remote", "add", "origin", "https://user:secret@example.invalid/repo?token=private")
    state = git_sync.status(tmp_path)
    assert state["remote"] == "https://example.invalid/repo"
    diagnostic = git_sync._diagnostic(
        b"Could not access https://user:secret@example.invalid/repo?token=private"
    )
    assert "secret" not in diagnostic and "private" not in diagnostic


def test_frozen_git_uses_system_library_paths(tmp_path, monkeypatch):
    bundle = tmp_path / "bundle"
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "_MEIPASS", str(bundle), raising=False)
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setenv("LD_LIBRARY_PATH", str(bundle))
    monkeypatch.setenv("LD_LIBRARY_PATH_ORIG", "/system/lib")
    monkeypatch.setenv("PATH", os.pathsep.join([str(bundle), str(bundle / "bin"), "/usr/bin"]))
    monkeypatch.setenv("DYLD_LIBRARY_PATH", os.pathsep.join([str(bundle), "/system/lib"]))
    env = git_sync._external_git_environment()
    assert env["PATH"] == "/usr/bin"
    assert env["DYLD_LIBRARY_PATH"] == env["LD_LIBRARY_PATH"] == "/system/lib"
    assert os.environ["LD_LIBRARY_PATH"] == str(bundle)
    monkeypatch.delenv("LD_LIBRARY_PATH_ORIG")
    assert "LD_LIBRARY_PATH" not in git_sync._external_git_environment()


def test_new_device_restores_project_and_sees_updates_from_git(clones):
    """Exercise two isolated checkouts, independent homes and real links."""
    from hub import catalog
    from hub.core import Hub

    first, second, _ = clones
    a = Hub(first, first.parent.resolve() / "user-a")
    b = Hub(second, second.parent.resolve() / "user-b")
    work_a = first.parent / "work-a"
    work_b = second.parent / "work-b"
    work_a.mkdir()
    work_b.mkdir()
    if os.name == "nt":
        try:
            (work_a / "probe").symlink_to(work_b, target_is_directory=True)
            (work_a / "probe").unlink()
        except OSError:
            pytest.skip("Developer Mode or permission required")
    write(first, ".gitignore", ".local/\n")
    git(first, "add", ".gitignore")
    git(first, "commit", "-m", "Ignore device state")
    git(first, "push", "origin", "main")
    write(first, "targets/global.toml", "[assignments]\ncodex = []\nclaude = []\n")
    content = "---\nname: demo\ndescription: test\n---\n# Version 1\n"
    asset = catalog.save(first, "skill", "demo", content, "Test", [], True)
    a.config.set_project("shared", "Shared", str(work_a), True)
    a.config.assign("shared", {"codex": [asset["id"]], "claude": []}, [asset])
    git_sync.publish(first, "Add shared configuration")
    git_sync.pull(second)
    assert b.workspace()["plan"][0]["action"] == "unbound"
    b.config.set_project("shared", "Shared", str(work_b), False)
    git_sync.publish(second, "Bind second device project path")
    git_sync.pull(first)
    for device, folder in ((a, work_a), (b, work_b)):
        state = device.workspace()
        assert device.apply(state["revision"], [state["plan"][0]["key"]])["applied"] == 1
        link = folder / ".agents/skills/demo"
        assert link.is_symlink() and link.samefile(device.root / asset["source"])
    catalog.save(first, "skill", "demo", content + "Version 2\n", "Test", [], False)
    git_sync.publish(first, "Update skill")
    git_sync.pull(second)
    assert b.workspace()["plan"][0]["action"] == "keep"
    assert "Version 2" in (work_b / ".agents/skills/demo/SKILL.md").read_text(encoding="utf-8")
    assert git(second, "status", "--porcelain") == ""
    assert len(b.config.devices()) == 2
    assert {d["projects"]["shared"] for d in b.config.devices()} == {
        str(work_a.resolve()),
        str(work_b.resolve()),
    }
    assert not (second / ".local" / "device.toml").samefile(first / ".local" / "device.toml")


def test_pull_preserves_uncommitted_local_devices_toml(clones):
    from hub import catalog
    from hub.core import Hub

    first, second, _ = clones
    a = Hub(first, first.parent.resolve() / "dev-a")
    b = Hub(second, second.parent.resolve() / "dev-b")
    work_a = first.parent / "proj-a"
    work_b = second.parent / "proj-b"
    work_a.mkdir()
    work_b.mkdir()
    write(first, ".gitignore", ".local/\n")
    git(first, "add", ".gitignore")
    git(first, "commit", "-m", "Ignore local dir")
    git(first, "push", "origin", "main")
    write(first, "targets/global.toml", "[assignments]\ncodex = []\nclaude = []\n")
    content = "---\nname: demo\ndescription: test\n---\n# V1\n"
    asset = catalog.save(first, "skill", "demo", content, "Test", [], True)
    a.config.set_project("shared", "Shared", str(work_a), True)
    a.config.assign("shared", {"codex": [asset["id"]], "claude": []}, [asset])
    git_sync.publish(first, "Initial device A setup")
    git_sync.pull(second)

    # Device B binds its local path WITHOUT publishing yet (dirty targets/devices.toml)
    b.config.set_project("shared", "Shared", str(work_b), False)
    assert git_sync.status(second)["can_pull"]

    # Device A pushes a skill update and renames Device A alias
    a.config.save_device(name="Primary-Mac")
    catalog.save(first, "skill", "demo", content + "V2\n", "Test", [], False)
    git_sync.publish(first, "Device A update")

    # Device B pulls cleanly while keeping its uncommitted device binding AND receiving Device A's update
    pulled = git_sync.pull(second)
    assert pulled["behind"] == 0
    devices_by_id = {d["id"]: d for d in b.config.devices()}
    assert devices_by_id[a.config.current_device()["id"]]["name"] == "Primary-Mac"
    assert devices_by_id[b.config.current_device()["id"]]["projects"]["shared"] == str(
        work_b.resolve()
    )
