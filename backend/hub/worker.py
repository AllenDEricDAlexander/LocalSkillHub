"""Private JSON Lines transport between Tauri and the local operations engine."""

from __future__ import annotations

import argparse
import json
import logging
import sqlite3
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Lock
from typing import BinaryIO

from pydantic import BaseModel, ConfigDict, Field, ValidationError

# Absolute imports also allow the entry point to be frozen with --paths backend.
from hub.operations import Operations, validation_message

logger = logging.getLogger(__name__)


class Request(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    id: int = Field(gt=0)
    operation: str
    data: dict


def serve(operations: Operations, incoming: BinaryIO, outgoing: BinaryIO):
    output_lock = Lock()

    def send(response: dict):
        # Multiple requests may complete out of order. Keep each response an
        # indivisible UTF-8 line and correlate via its request ID.
        message = (json.dumps(response, ensure_ascii=True, allow_nan=False) + "\n").encode("utf-8")
        with output_lock:
            try:
                outgoing.write(message)
                outgoing.flush()
            except BrokenPipeError:
                # The desktop application has exited. Finish any in-progress
                # transaction, and stop reading when the parent closes stdin.
                return

    def execute(request: Request):
        try:
            result = operations.dispatch(request.operation, request.data)
            send({"id": request.id, "result": result})
        except (ValueError, OSError, sqlite3.Error) as exc:
            send({"id": request.id, "error": str(exc)})
        except Exception as exc:  # noqa: BLE001 - isolate each IPC request
            logger.error("Unexpected local operation failure (%s)", type(exc).__name__)
            send({"id": request.id, "error": "本地操作失败，请重试"})

    with ThreadPoolExecutor(max_workers=6, thread_name_prefix="hub") as pool:
        for line in incoming:
            request_id = None
            try:
                payload = json.loads(line.decode("utf-8"))
            except (ValueError, RecursionError):
                send({"id": request_id, "error": "无法解析 JSON 请求"})
                continue
            try:
                if isinstance(payload, dict) and type(payload.get("id")) is int and payload["id"] > 0:
                    request_id = payload["id"]
                request = Request.model_validate(payload)
            except ValidationError as exc:
                send({"id": request_id, "error": validation_message(exc)})
                continue
            pool.submit(execute, request)
    # The executor waits for dispatched operations before exiting on stdin EOF.


def main():
    if sys.argv[1:2] == ["--cli"]:
        from hub.cli import main as run_cli

        raise SystemExit(run_cli(sys.argv[2:]))
    parser = argparse.ArgumentParser(description="LocalSkillHub desktop operations worker")
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--home", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    root = args.root.expanduser()
    if not root.is_absolute() or not root.is_dir():
        parser.error("请指定存在的资源库绝对路径")
    serve(Operations(root, args.home), sys.stdin.buffer, sys.stdout.buffer)


if __name__ == "__main__":
    main()
