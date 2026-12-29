"""Verify shared locking across desktop workers and CLI processes."""

import errno
import multiprocessing
import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event

import pytest

from hub.core import Hub
from hub.operations import Operations


def make_workspace(root: Path) -> Path:
    (root / "library").mkdir(parents=True)
    (root / "targets").mkdir()
    (root / "targets/global.toml").write_text("[assignments]\n", encoding="utf-8")
    return root


def asset(slug: str) -> dict:
    return {
        "kind": "skill",
        "slug": slug,
        "content": "---\nname: same-name\ndescription: Demo\n---\n",
    }


def hold_lock(root, ready, acquired, finish):
    hub = Hub(root)
    ready.set()
    with hub.lock:
        acquired.set()
        finish.wait(30)


def create_skill(root, slug, ready, start, result):
    engine = Operations(root)
    ready.set()
    if not start.wait(15):
        return
    try:
        result.put(engine.dispatch("asset_save", asset(slug))["id"])
    except ValueError as exc:
        result.put(str(exc))


def test_same_workspace_reentrant_across_hubs_and_independent_roots(tmp_path):
    root = make_workspace(tmp_path.resolve() / "first")
    other = make_workspace(tmp_path.resolve() / "other")
    first, second, unrelated = Hub(root), Hub(root), Hub(other)
    started, acquired = Event(), Event()

    def use_second():
        started.set()
        with second.lock:
            acquired.set()

    with ThreadPoolExecutor(max_workers=2) as pool:
        with first.lock:
            with second.lock:
                # Two separate service objects share the thread's ownership.
                assert first.workspace()["root"] == str(root)
                waiter = pool.submit(use_second)
                assert started.wait(5)
                assert not acquired.wait(0.2)
                assert pool.submit(unrelated.workspace).result(timeout=5)["root"] == str(other)
            assert not acquired.is_set()
        waiter.result(timeout=5)
        assert acquired.is_set()

    with pytest.raises(RuntimeError, match="test error"), first.lock:
        raise RuntimeError("test error")
    with second.lock:
        assert first.workspace()["assets"] == []


def test_lock_blocks_other_process_and_releases_after_termination(tmp_path):
    root = make_workspace(tmp_path.resolve() / "first")
    other = make_workspace(tmp_path.resolve() / "other")
    ctx = multiprocessing.get_context("spawn")
    processes = []

    def launch(path):
        ready, acquired, finish = ctx.Event(), ctx.Event(), ctx.Event()
        process = ctx.Process(target=hold_lock, args=(path, ready, acquired, finish))
        process.start()
        processes.append(process)
        assert ready.wait(15)
        return process, acquired, finish

    try:
        holder, acquired, _ = launch(root)
        assert acquired.wait(5)
        _, blocked, waiter_finish = launch(root)
        assert not blocked.wait(0.2)
        _, independent, independent_finish = launch(other)
        assert independent.wait(5)
        independent_finish.set()

        holder.terminate()
        holder.join(timeout=10)
        assert not holder.is_alive()
        assert blocked.wait(5)
        waiter_finish.set()
    finally:
        for process in processes:
            process.join(timeout=5)
            if process.is_alive():
                process.terminate()
                process.join(timeout=5)


def test_concurrent_create_rejects_duplicate_name(tmp_path):
    root = make_workspace(tmp_path.resolve() / "workspace")
    ctx = multiprocessing.get_context("spawn")
    start, result = ctx.Event(), ctx.Queue()
    processes = []
    try:
        for slug in ("first", "second"):
            ready = ctx.Event()
            process = ctx.Process(target=create_skill, args=(root, slug, ready, start, result))
            process.start()
            processes.append(process)
            assert ready.wait(15)
        start.set()
        replies = [result.get(timeout=15) for _ in processes]
        for process in processes:
            process.join(timeout=5)
            assert process.exitcode == 0
        assert len([reply for reply in replies if reply.startswith("skill/")]) == 1
        assets = Hub(root).workspace()["assets"]
        assert [item["name"] for item in assets] == ["same-name"]
        assert assets[0]["id"] in replies
        assert any("同名" in reply for reply in replies)
    finally:
        for process in processes:
            if process.is_alive():
                process.terminate()
                process.join(timeout=5)
        result.close()


@pytest.mark.skipif("fork" not in multiprocessing.get_all_start_methods(), reason="requires POSIX fork")
def test_fork_cannot_reuse_parent_lock(tmp_path):
    root = make_workspace(tmp_path.resolve() / "workspace")
    hub = Hub(root)
    ctx = multiprocessing.get_context("fork")
    ready, acquired, finish = ctx.Event(), ctx.Event(), ctx.Event()
    child = ctx.Process(target=hold_lock, args=(root, ready, acquired, finish))
    try:
        with hub.lock:
            child.start()
            assert ready.wait(5)
            assert not acquired.wait(0.2)
        assert acquired.wait(5)
        finish.set()
        child.join(timeout=5)
        assert child.exitcode == 0
    finally:
        if child.pid is not None and child.is_alive():
            child.terminate()
            child.join(timeout=5)


@pytest.mark.parametrize("invalid", ["directory", "symlink", "symlink_parent", "hardlink"])
def test_reject_unsafe_lock_paths(tmp_path, invalid):
    root = make_workspace(tmp_path.resolve() / "workspace")
    local = root / ".local"
    foreign = tmp_path.resolve() / "foreign"
    foreign.mkdir()
    outside = foreign / "workspace.lock"
    outside.write_text("preserve", encoding="utf-8")
    try:
        if invalid == "symlink_parent":
            local.symlink_to(foreign, target_is_directory=True)
        else:
            local.mkdir()
            path = local / "workspace.lock"
            if invalid == "directory":
                path.mkdir()
            elif invalid == "symlink":
                path.symlink_to(outside)
            else:
                os.link(outside, path)
    except OSError:
        pytest.skip(f"{invalid} unavailable on this filesystem")
    with pytest.raises(ValueError, match="普通文件|符号链接"):
        Hub(root).workspace()
    assert outside.read_text(encoding="utf-8") == "preserve"


def test_snapshot_can_export_from_read_only_checkout(tmp_path, monkeypatch):
    root = make_workspace(tmp_path.resolve() / "workspace")
    local = root / ".local"
    original_mkdir = Path.mkdir

    def mkdir(path, *args, **kwargs):
        if path == local:
            raise OSError(errno.EROFS, "Read-only file system", str(path))
        return original_mkdir(path, *args, **kwargs)

    monkeypatch.setattr(Path, "mkdir", mkdir)
    hub = Hub(root)
    output = tmp_path.resolve() / "catalog.sqlite"
    hub.snapshot(output, "test")
    with sqlite3.connect(output) as db:
        assert db.execute("SELECT value FROM metadata WHERE key = 'commit'").fetchone() == ("test",)
    db.close()
    assert not local.exists()
    # Ordinary operations still require the real cross-process mutex.
    with pytest.raises(OSError, match="Read-only file system"):
        hub.workspace()


def test_snapshot_acquires_existing_read_only_lock(tmp_path, monkeypatch):
    root = make_workspace(tmp_path.resolve() / "workspace")
    hub = Hub(root)
    with hub.lock:
        pass
    path = root / ".local/workspace.lock"
    original_open = os.open
    flags_used = []

    def open_file(file, flags, *args, **kwargs):
        if file == path:
            flags_used.append(flags)
            if flags & os.O_RDWR:
                raise OSError(errno.EROFS, "Read-only file system", str(file))
        return original_open(file, flags, *args, **kwargs)

    monkeypatch.setattr(os, "open", open_file)
    hub.snapshot(tmp_path.resolve() / "catalog.sqlite", "test")
    assert len(flags_used) == 2 and flags_used[0] & os.O_RDWR
    assert not flags_used[1] & (os.O_RDWR | os.O_WRONLY | os.O_CREAT)
