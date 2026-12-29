"""Create local resources as a group with complete validation before writing."""

from __future__ import annotations

import shutil
import tempfile
from dataclasses import dataclass
from pathlib import Path

import yaml

from . import catalog


@dataclass
class LocalAsset:
    kind: str
    slug: str
    name: str
    destination: Path
    content: bytes
    metadata: bytes


def _prepare(root: Path, group: str, items: list[dict]) -> list[LocalAsset]:
    if not items:
        raise ValueError("请选择至少一个资源")

    # A single inventory supplies existing installation names, including
    # upstream resources that must also remain unique within each kind.
    existing, _ = catalog.inventory(root)
    names = {(item["kind"], item["name"].casefold()): item["id"] for item in existing}
    ids = {}
    prepared = []
    for index, item in enumerate(items, 1):
        try:
            kind = catalog._kind(item["kind"])
            slug = catalog._slug(item["slug"])
            base = catalog._repo_path(root, "library", kind)
            if kind not in ids:
                if base.exists():
                    catalog._require_directory(base)
                ids[kind] = {path.name.casefold() for path in base.iterdir()} if base.exists() else set()
            if slug.casefold() in ids[kind]:
                raise ValueError(f"资源已存在或 ID 重复：{kind}/{slug}")

            name, _ = catalog._parse_content(kind, item["content"])
            name_key = (kind, name.casefold())
            if name_key in names:
                raise ValueError(f"已有同名资源 {names[name_key]}，请直接分配已有资源")
            metadata = catalog._meta_bytes(
                item.get("category", "未分类"),
                item.get("tags", []),
                item.get("summary"),
                group,
            )
            prepared.append(
                LocalAsset(kind, slug, name, base / slug, item["content"].encode("utf-8"), metadata)
            )
            ids[kind].add(slug.casefold())
            names[name_key] = f"{kind}/{slug}"
        except (ValueError, yaml.YAMLError) as error:
            raise ValueError(f"第 {index} 个成员 {item['kind']}/{item['slug']}：{error}") from error
    return prepared


@catalog._user_errors
def create(root: Path, group: str, items: list[dict]) -> dict:
    """Stage every new resource before publishing, with rollback on failure.

    The caller holds the workspace lock across validation and publication.
    Each staging directory shares a filesystem with its intended destination.
    """
    root = catalog._root(root)
    resources = _prepare(root, group, items)
    created_dirs: list[Path] = []
    staged: list[tuple[LocalAsset, Path]] = []
    published: list[tuple[LocalAsset, Path]] = []
    try:
        for resource in resources:
            base = resource.destination.parent
            for directory in (base.parent, base):
                if not directory.exists():
                    catalog._repo_path(root, *directory.relative_to(root).parts).mkdir()
                    created_dirs.append(directory)
            staging = Path(tempfile.mkdtemp(prefix=".staging-", dir=base))
            staged.append((resource, staging))
            catalog._write_new_asset(
                staging, resource.kind, resource.name, resource.content, resource.metadata
            )

        for resource, staging in staged:
            destination = resource.destination
            if any(
                path.name.casefold() == destination.name.casefold()
                for path in destination.parent.iterdir()
            ):
                raise ValueError(f"资源已存在，请改用其他 ID：{resource.kind}/{resource.slug}")
            staging.rename(destination)
            published.append((resource, staging))

        # Read back using the ordinary catalog format, without scanning the
        # entire inventory separately for each newly created local resource.
        return {
            "assets": [
                catalog._entry(root, resource.kind, resource.slug, check_slug=False)[0]
                for resource in resources
            ]
        }
    except BaseException as exc:
        failures = []
        for resource, staging in reversed(published):
            try:
                resource.destination.rename(staging)
            except OSError as error:
                failures.append(str(error))
        for _, staging in reversed(staged):
            try:
                shutil.rmtree(staging)
            except FileNotFoundError:
                pass
            except OSError as error:
                failures.append(str(error))
        for directory in reversed(created_dirs):
            try:
                directory.rmdir()
            except FileNotFoundError:
                pass
            except OSError as error:
                failures.append(str(error))
        if failures:
            raise ValueError("批量创建失败，部分文件未能回滚：" + "；".join(failures)) from exc
        raise
