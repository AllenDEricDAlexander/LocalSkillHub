"""The desktop transport uses private UTF-8 pipes and correlated responses."""

import io
import json
import subprocess
import sys
from pathlib import Path
from threading import Event

import pytest

from hub.worker import serve


def request(request_id, operation, data):
    return (
        json.dumps({"id": request_id, "operation": operation, "data": data}, ensure_ascii=False) + "\n"
    ).encode("utf-8")


@pytest.fixture
def workspace(tmp_path):
    root = tmp_path.resolve() / "带 空格的仓库"
    (root / "targets").mkdir(parents=True)
    (root / "targets/global.toml").write_text("[assignments]\ncodex=[]\nclaude=[]\n")
    return root, root.parent / "home"


def run_worker(workspace, payload):
    root, home = workspace
    result = subprocess.run(
        [sys.executable, "-m", "hub.worker", "--root", str(root), "--home", str(home)],
        cwd=Path(__file__).resolve().parents[1],
        input=payload,
        capture_output=True,
        timeout=25,
        check=False,
    )
    assert result.returncode == 0, result.stderr.decode("utf-8", errors="replace")
    return [json.loads(line) for line in result.stdout.splitlines()]


def test_actual_process_round_trip_isolated_workspace(workspace):
    root, home = workspace
    created = {
        "kind": "skill",
        "slug": "readonly-test",
        "content": "---\nname: readonly-test\ndescription: 中文测试\n---\n",
        "category": "测试",
        "summary": "核对 UTF-8 与资源对应关系",
    }
    responses = run_worker(
        workspace,
        b"\xff\n"
        + request(1, "asset_save", created)
        + request(2, "unknown_operation", {})
        + request(3, "workspace", {"root": str(root.parent)})
        + b'{"id":4,"operation":"workspace","data":[]}\n',
    )
    by_id = {line["id"]: line for line in responses}
    assert len(responses) == len(by_id) == 5
    assert "无法解析" in by_id[None]["error"]
    assert by_id[1]["result"]["summary"] == created["summary"]
    assert "未知的本地操作" in by_id[2]["error"]
    assert "请求参数无效" in by_id[3]["error"]
    assert "请求参数无效" in by_id[4]["error"]

    # Closing stdin waits for all work. A newly started process sees the same
    # workspace without any migration or edits to the original installation.
    restored = run_worker(
        workspace,
        request(5, "workspace", {}) + request(6, "asset_detail", {"asset_id": "skill/readonly-test"}),
    )
    by_id = {line["id"]: line for line in restored}
    result = by_id[5]["result"]
    assert result["root"] == str(root)
    assert result["plan"] == [] and result["issues"] == []
    assert result["assets"][0]["id"] == "skill/readonly-test"
    assert by_id[6]["result"]["content"] == created["content"]
    assert not home.exists()
    assert not any(p.is_symlink() for p in (root / "library").rglob("*"))


def test_each_request_can_complete_while_another_waits():
    blocked = Event()
    release = Event()

    class ConcurrentOperations:
        def dispatch(self, operation, data):
            if operation == "first":
                blocked.set()
                if not release.wait(3):
                    raise ValueError("Operation was serialized by the transport")
                return "first done"
            if not blocked.wait(3):
                raise ValueError("First operation never started")
            release.set()
            return "second done"

    incoming = io.BytesIO(request(1, "first", {}) + request(2, "second", {}))
    outgoing = io.BytesIO()
    serve(ConcurrentOperations(), incoming, outgoing)
    responses = {line["id"]: line for line in map(json.loads, outgoing.getvalue().splitlines())}
    assert responses[1]["result"] == "first done"
    assert responses[2]["result"] == "second done"
