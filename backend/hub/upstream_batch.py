"""Check or update registered resource paths across upstream groups."""

from __future__ import annotations

import shutil
import tempfile
import uuid
from contextlib import AbstractContextManager, nullcontext
from pathlib import Path

from . import catalog, upstream, upstream_fetch


@catalog._user_errors
def run(
    root: Path,
    provider: str,
    repo: str,
    ref: str,
    channels: list[str],
    apply: bool,
    *,
    kind: str = "skill",
    asset_ids: list[str] | None = None,
    workspace_lock: AbstractContextManager | None = None,
) -> dict:
    """Use one pinned download, with a separate transaction per requested group."""
    root = catalog._root(root)
    lock = workspace_lock if workspace_lock is not None else nullcontext()
    if not channels or len({upstream._normalized(channel) for channel in channels}) != len(channels):
        raise ValueError("请选择互不重复的来源分组")

    results = {
        channel: {"channel": channel, "items": [], "applied": 0, "synced": 0} for channel in channels
    }
    groups = {}
    with lock:
        assets = upstream._inventory(root)
        for channel in channels:
            try:
                group = upstream._group_info(root, provider, repo, channel, ref, kind=kind)
                matching = upstream._matching(assets, group)
                if not matching:
                    raise ValueError("该来源组尚未登记资源")
                recorded = matching[0]["upstream"]
                if any(a["upstream"]["ref"] != ref for a in matching):
                    raise ValueError("来源组的跟踪分支或版本已变更，请重新检查上游")
                group = {
                    **group,
                    "repo": recorded["repo"],
                    "channel": recorded["channel"],
                }
                paths = sorted({a["upstream"]["path"] for a in matching})
                groups[channel] = (group, paths, matching)
            except (OSError, ValueError) as exc:
                results[channel]["error"] = str(exc)

    selected = None if asset_ids is None else set(asset_ids)
    if selected is not None:
        registered = {a["id"] for _, _, matching in groups.values() for a in matching}
        if not selected or not selected <= registered:
            raise ValueError("所选资源的上游分组已变更，请重新检查")

    if not groups:
        return {"revision": "", "groups": list(results.values())}

    paths = sorted({path for _, group_paths, _ in groups.values() for path in group_paths})
    canonical_repo = next(iter(groups.values()))[0]["repo"]
    previews = catalog._repo_path(root, ".local", upstream.PREVIEWS)
    previews.mkdir(parents=True, exist_ok=True)
    # The temporary download covers all groups. Each applied group still owns
    # its own cache, stage and backup so its rollback stays independent.
    with tempfile.TemporaryDirectory(prefix=".batch-", dir=previews) as scratch:
        download = Path(scratch) / "download"
        download.mkdir()
        revision = upstream_fetch.fetch(provider, canonical_repo, ref, download, paths=paths)
        if not isinstance(revision, str) or not revision.strip():
            raise ValueError("上游未返回有效版本")

        with lock:
            current = upstream._inventory(root)
            for channel, (group, group_paths, original) in groups.items():
                result = results[channel]
                cache = None
                try:
                    # A group edited or rebound since the download started
                    # needs another check before an automatic overwrite.
                    if upstream._matching(current, group) != original:
                        raise ValueError("本地资源已发生变化，请重新检查上游")
                    if not apply:
                        state = upstream._evaluate(
                            root, download, group, revision, group_paths, assets=current
                        )
                        result["items"] = [entry["row"] for entry in state]
                        continue

                    cache = upstream._cache_dir(root, uuid.uuid4().hex)
                    cache.mkdir()
                    preview = upstream._record_preview(
                        root, cache, group, revision, group_paths, assets=current, download=download
                    )
                    result["items"] = preview["items"]
                    # Keep the full comparison for the library, but never expand a
                    # filtered or multi-selected pull to the rest of a repository.
                    keys = [
                        row["key"]
                        for row in preview["items"]
                        if row["status"] != "new"
                        and upstream.is_writable(row)
                        and (selected is None or row["asset_id"] in selected)
                    ]
                    if keys:
                        completed = upstream.apply(root, preview["token"], keys, download=download)
                        result["applied"] = completed["applied"]
                        result["synced"] = completed["synced"]
                except (OSError, ValueError) as exc:
                    result["error"] = str(exc)
                finally:
                    if cache is not None and cache.exists() and not (cache / "stage").exists():
                        shutil.rmtree(cache, ignore_errors=True)
    return {"revision": revision, "groups": list(results.values())}
