"""Application services shared by the desktop worker and CLI."""

import os
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path

from . import catalog, links
from .config import Config
from .tool_profiles import PROJECT_DIRS, TOOLS
from .workspace_lock import WorkspaceLock

ROOT = Path(__file__).resolve().parents[2]


class Hub:
    def __init__(self, root: Path = ROOT, home: Path | None = None):
        self.root = root.resolve()
        self.config = Config(self.root, home)
        self.lock = WorkspaceLock.for_root(self.root)

    @contextmanager
    def database(self):
        self.config.ensure_safe()
        self.config.local.mkdir(mode=0o700, exist_ok=True)
        with closing(sqlite3.connect(self.config.local / "state.sqlite")) as db:
            db.row_factory = sqlite3.Row
            yield db

    def workspace(self):
        with self.lock:
            assets, issues = catalog.inventory(self.root)
            try:
                tags = catalog.list_tags(self.root, assets)
            except ValueError as exc:
                issues.append(f"tags.toml: {exc}")
                tags = sorted(
                    {tag for asset in assets for tag in asset.get("tags", ())},
                    key=lambda tag: (tag.casefold(), tag),
                )
            targets = self.config.targets(assets=assets)
            homes = self.config.homes()
            project_dirs = self.config.project_dirs()
            devices = self.config.devices()
            current_device = devices[0]
            with self.database() as db:
                rows = links.plan(db, self.root, targets, assets, homes, project_dirs)
            return {
                "root": str(self.root),
                "platform": current_device["platform"],
                "current_device": current_device,
                "devices": devices,
                "homes": {tool: str(homes.get(tool, "")) for tool in TOOLS},
                "defaults": {tool: str(self.config.defaults.get(tool, "")) for tool in TOOLS},
                "project_dirs": project_dirs,
                "default_project_dirs": {tool: PROJECT_DIRS.get(tool, "") for tool in TOOLS},
                "targets": targets,
                "assets": assets,
                "tags": tags,
                "issues": issues,
                "plan": rows,
                "revision": links.revision(rows),
            }

    def apply(self, revision: str, keys: list[str]):
        with self.lock:
            assets, _ = catalog.inventory(self.root)
            with self.database() as db:
                return links.apply(
                    db,
                    self.root,
                    self.config.targets(assets=assets),
                    assets,
                    self.config.homes(),
                    revision,
                    keys,
                    self.config.project_dirs(),
                )

    def snapshot(self, output: Path, commit: str):
        # Normalize a CLI path such as ../.local/catalog.sqlite without following
        # symlinks. The catalog writer will still check each parent.
        output = Path(os.path.abspath(output.expanduser()))
        if output.suffix != ".sqlite" or output.resolve() in {
            self.config.local / "state.sqlite",
            self.config.local / "usage.sqlite",
        }:
            raise ValueError("快照路径必须为独立的 .sqlite 文件")
        with self.lock.snapshot():
            assets, _ = catalog.inventory(self.root)
            catalog.export_snapshot(
                self.root, self.config.targets(shared_only=True, assets=assets), output, commit
            )
