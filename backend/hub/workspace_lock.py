"""A reentrant workspace mutex shared by all local management processes."""

from __future__ import annotations

import errno
import os
import stat
import time
from contextlib import contextmanager
from pathlib import Path
from threading import Lock, RLock
from typing import Self
from weakref import WeakValueDictionary

from . import catalog

if os.name == "nt":
    import msvcrt
else:
    import fcntl

_registry_lock = Lock()
_registry: WeakValueDictionary = WeakValueDictionary()
_open_flags = getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
_read_only_errors = {errno.EACCES, errno.EPERM, errno.EROFS}


def _lock_file(path: Path, fd: int | None = None) -> None:
    catalog._assert_real_path(path.parent)
    info = catalog._check_stat(path)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink > 1:
        raise ValueError(f"工作区锁必须使用独立的普通文件：{path}")
    if fd is not None and not os.path.samestat(info, os.fstat(fd)):
        raise ValueError("等待期间工作区锁文件已变更，请重试")


def _acquire(fd: int) -> None:
    if os.name != "nt":
        fcntl.flock(fd, fcntl.LOCK_EX)
        return
    # The Windows runtime locks a byte range at the current file position.
    # It also supports a range beyond EOF, so the lock file can stay empty.
    os.lseek(fd, 0, os.SEEK_SET)
    while True:
        try:
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            return
        except OSError as exc:
            if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            time.sleep(0.1)


def _release(fd: int) -> None:
    try:
        if os.name == "nt":
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        else:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


class WorkspaceLock:
    @classmethod
    def for_root(cls, root: Path) -> WorkspaceLock:
        # Hub has already resolved directory symlinks. File identity also
        # shares the thread lock on case-insensitive filesystems.
        try:
            info = root.stat()
            key = (info.st_dev, info.st_ino) if info.st_ino else os.path.normcase(str(root))
        except FileNotFoundError:
            key = os.path.normcase(str(root))
        with _registry_lock:
            lock = _registry.get(key)
            if lock is None:
                lock = cls(root)
                _registry[key] = lock
            return lock

    def __init__(self, root: Path):
        self.root = root
        self._thread_lock = RLock()
        self._depth = 0
        self._fd: int | None = None

    def _open(self, snapshot: bool) -> int | None:
        path = catalog._repo_path(catalog._root(self.root), ".local", "workspace.lock")
        try:
            path.parent.mkdir(mode=0o700, exist_ok=True)
            catalog._require_directory(path.parent)
            try:
                return os.open(path, os.O_RDWR | os.O_CREAT | os.O_EXCL | _open_flags, 0o600)
            except FileExistsError:
                _lock_file(path)
                return os.open(path, os.O_RDWR | _open_flags)
        except OSError as exc:
            if not snapshot or exc.errno not in _read_only_errors:
                raise
            try:
                _lock_file(path)
            except FileNotFoundError:
                # A read-only checkout without a lock file can still export
                # a snapshot elsewhere. A cooperating writer cannot enter
                # the workspace until it can create the same lock file.
                return None
            return os.open(path, os.O_RDONLY | _open_flags)

    def _enter(self, snapshot: bool = False) -> None:
        self._thread_lock.acquire()
        try:
            if self._depth == 0:
                self._fd = self._open(snapshot)
                if self._fd is not None:
                    path = self.root / ".local/workspace.lock"
                    try:
                        _lock_file(path, self._fd)
                        _acquire(self._fd)
                        # Detect replacement of the lock file during a wait.
                        _lock_file(path, self._fd)
                    except BaseException:
                        os.close(self._fd)
                        self._fd = None
                        raise
            elif self._fd is None and not snapshot:
                raise PermissionError("只读工作区快照中不能写入资源")
            self._depth += 1
        except BaseException:
            self._thread_lock.release()
            raise

    def __enter__(self) -> Self:
        self._enter()
        return self

    def __exit__(self, *_args) -> None:
        try:
            self._depth -= 1
            if self._depth == 0 and self._fd is not None:
                fd, self._fd = self._fd, None
                _release(fd)
        finally:
            self._thread_lock.release()

    @contextmanager
    def snapshot(self):
        self._enter(snapshot=True)
        try:
            yield
        finally:
            self.__exit__()


def _reset_after_fork() -> None:
    # A child cannot reuse the parent's thread lock or its open file
    # description. Closing the child's copy leaves the parent's lock intact.
    global _registry_lock
    _registry_lock = Lock()
    for lock in list(_registry.values()):
        if lock._fd is not None:
            os.close(lock._fd)
        lock._fd = None
        lock._depth = 0
        lock._thread_lock = RLock()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_reset_after_fork)
