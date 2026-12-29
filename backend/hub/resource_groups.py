"""Change a resource's maintenance group without moving its linked payload."""

from __future__ import annotations

import os
import shutil
import tomllib
import uuid
from dataclasses import dataclass
from pathlib import Path

import tomli_w

from . import catalog, upstream, upstream_fetch


@dataclass
class _Change:
    asset: dict
    meta: Path
    original: bytes
    replacement: bytes
    times: tuple[int, int]

    def validate(self, root: Path) -> None:
        catalog._assert_real_path(self.meta)
        catalog._require_file(self.meta)
        if (
            catalog.detail(root, self.asset["id"])["updated_at"] != self.asset["updated_at"]
            or self.meta.read_bytes() != self.original
        ):
            raise ValueError("资源已发生变化，请重新打开分组设置")

    def restore(self) -> None:
        catalog._assert_real_path(self.meta)
        catalog._require_file(self.meta)
        current = self.meta.read_bytes()
        if current == self.original:
            return
        if current != self.replacement:
            raise ValueError(f"元数据被其他操作修改：{self.asset['id']}")
        catalog._atomic_write(self.meta, self.original)
        os.utime(self.meta, ns=self.times, follow_symlinks=False)


def _validate_fork_target(kind: str, source: dict, others: list[tuple[str, dict, str]]) -> None:
    """Check the new tracking coordinate independently from the physical path."""
    catalog._upstream_parts(source)
    catalog._check_upstream_kind(kind, source)
    for other_kind, other, identifier in others:
        if (
            other_kind != kind
            or other["provider"] != source["provider"]
            or upstream._normalized(other["repo"]) != upstream._normalized(source["repo"])
        ):
            continue
        if upstream._normalized(other["path"]) == upstream._normalized(source["path"]):
            raise ValueError(f"目标仓库已有对应资源 {identifier}")
        if upstream._normalized(other["channel"]) == upstream._normalized(source["channel"]):
            if (
                other["repo"] != source["repo"]
                or other["channel"] != source["channel"]
                or other["ref"] != source["ref"]
            ):
                raise ValueError("目标分组已使用其他跟踪分支或分组拼写")
            if kind == "skill" and upstream._overlap(Path(other["path"]), Path(source["path"])):
                raise ValueError(f"目标分组的上游路径与 {identifier} 重叠")


@catalog._user_errors
def change(
    root: Path,
    assets: list[dict],
    action: str,
    group: str,
    repo: str | None = None,
    ref: str | None = None,
) -> dict:
    """Validate the full selection, back up metadata and replace it as a group.

    The caller holds the workspace lock. The existing payload coordinates stay
    in managed_source after a fork or a transition to local maintenance.
    """
    root = catalog._root(root)
    group = catalog._optional_text(group, "资源分组")
    if len(group) > 64 or any(ord(char) < 32 for char in group):
        raise ValueError("资源分组最多 64 个字符且不能含有控制字符")
    if action not in {"local", "fork"}:
        raise ValueError("不支持的资源分组操作")

    identifiers = [item["id"] for item in assets]
    if not identifiers or len(set(identifiers)) != len(identifiers):
        raise ValueError("请选择互不重复的资源")
    current = {item["id"]: item for item in upstream._inventory(root)}
    selected = []
    for item in assets:
        asset = current.get(item["id"])
        if asset is None or asset["updated_at"] != item["updated_at"]:
            raise ValueError("资源已发生变化，请重新打开分组设置")
        selected.append(asset)

    others = [
        (item["kind"], item["upstream"], item["id"])
        for item in current.values()
        if item["id"] not in identifiers and item["upstream"]
    ]
    if action == "fork":
        repo = catalog._optional_text(repo or "", "目标 GitHub 仓库")
        ref = catalog._optional_text(ref or "", "跟踪分支")
        upstream_fetch._github_repo(repo)
        upstream_fetch._github_ref(ref)
        channel = catalog._slug(group or "default")
        origins = [asset["upstream"] or asset.get("managed_source") for asset in selected]
        if any(not source or source["provider"] != "github" for source in origins):
            raise ValueError("请先将所选资源关联到同一个 GitHub 仓库")
        source_repos = {upstream._normalized(source["repo"]) for source in origins}
        if len(source_repos) != 1:
            raise ValueError("切换 fork 时请选择来自同一个 GitHub 仓库的资源")
        if upstream._normalized(repo) in source_repos:
            raise ValueError("目标 fork 仓库必须与当前来源不同")

    changes = []
    for asset in selected:
        meta = upstream._meta_path(root, asset["id"])
        catalog._require_file(meta)
        original = meta.read_bytes()
        info = meta.stat()
        raw = tomllib.loads(original.decode("utf-8"))
        metadata = catalog._canonical_metadata(raw, asset["kind"])
        if metadata.get("upstream") and not metadata.get("managed_source"):
            metadata["managed_source"] = catalog.stored_source(metadata)
        if action == "local":
            metadata.pop("upstream", None)
            if group:
                metadata["group"] = group
            else:
                metadata.pop("group", None)
        else:
            source = asset["upstream"] or asset["managed_source"]
            target = {
                "provider": "github",
                "repo": repo,
                "ref": ref,
                "channel": channel,
                "path": source["path"],
                "revision": "",
                "digest": "",
                "modified": False,
            }
            _validate_fork_target(asset["kind"], target, others)
            others.append((asset["kind"], target, asset["id"]))
            metadata["upstream"] = target
            metadata.pop("group", None)
        if metadata != raw:
            changes.append(
                _Change(
                    asset,
                    meta,
                    original,
                    tomli_w.dumps(metadata).encode("utf-8"),
                    (info.st_atime_ns, info.st_mtime_ns),
                )
            )

    if not changes:
        return {"updated": 0, "backup": "", "assets": selected}

    backup = catalog._repo_path(root, ".local", "resource-group-backups", uuid.uuid4().hex)
    started = []
    backup.mkdir(mode=0o700, parents=True, exist_ok=False)
    try:
        for change in changes:
            saved = backup / change.asset["id"] / "meta.toml"
            saved.parent.mkdir(parents=True)
            saved.write_bytes(change.original)
        for change in changes:
            change.validate(root)
            started.append(change)
            catalog._atomic_write(change.meta, change.replacement, newer_than=change.asset["updated_at"])
        latest = {item["id"]: item for item in upstream._inventory(root)}
        for asset in selected:
            if latest[asset["id"]]["source"] != asset["source"]:
                raise ValueError("资源分组切换意外改变了本地路径")
    except BaseException as exc:
        failures = []
        for change in reversed(started):
            try:
                change.restore()
            except (OSError, ValueError) as error:
                failures.append(str(error))
        if failures:
            raise ValueError(
                f"恢复资源分组时发生错误，保留备份 {backup.relative_to(root)}：{'；'.join(failures)}"
            ) from exc
        shutil.rmtree(backup)
        raise
    return {
        "updated": len(changes),
        "backup": backup.relative_to(root).as_posix(),
        "assets": [latest[asset["id"]] for asset in selected],
    }
