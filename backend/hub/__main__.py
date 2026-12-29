"""Headless operations for deployment and automation."""

import argparse
import json
from pathlib import Path

from .core import Hub


def main():
    parser = argparse.ArgumentParser(prog="python -m hub")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("plan", help="输出当前链接计划和 revision")
    apply = commands.add_parser("apply", help="按预览版本应用显式指定的链接")
    apply.add_argument("--revision", required=True)
    apply.add_argument("--key", action="append", required=True)
    export = commands.add_parser("snapshot", help="从共享文件生成独立的 SQLite 目录")
    export.add_argument("--output", type=Path, required=True)
    export.add_argument("--commit", default="working-tree")
    args = parser.parse_args()
    hub = Hub()
    try:
        if args.command == "snapshot":
            hub.snapshot(args.output, args.commit)
            return
        if args.command == "plan":
            info = hub.workspace()
            result = {key: info[key] for key in ("issues", "revision", "plan")}
        else:
            result = hub.apply(args.revision, args.key)
        print(json.dumps(result, indent=2, ensure_ascii=False))
        if result.get("failed"):
            raise SystemExit(1)
    except (ValueError, OSError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
