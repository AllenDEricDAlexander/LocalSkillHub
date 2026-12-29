"""在 Windows、macOS 和 Linux 上启动本地开发服务。"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
HOST = "127.0.0.1"
API_PORT = 8731
WEB_PORT = 5187
WINDOWS = os.name == "nt"
STARTUP_TIMEOUT = 300


class LaunchError(Exception):
    pass


def find_tool(name: str) -> str:
    executable = shutil.which(name)
    if executable is None:
        raise LaunchError(f"找不到 {name}，请安装并加入 PATH。")
    return executable


def require_free_port(port: int) -> None:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            if WINDOWS:
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            else:
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            probe.bind((HOST, port))
    except OSError as exc:
        raise LaunchError(f"端口 {HOST}:{port} 无法绑定，请检查端口占用。({exc})") from exc


def command_line(executable: str, args: list[str]) -> list[str] | str:
    # Windows 的 npm 入口为 cmd 文件，显式使用 cmd.exe 处理含空格的安装路径。
    if WINDOWS and executable.lower().endswith((".cmd", ".bat")):
        interpreter = os.environ.get("COMSPEC", "cmd.exe")
        prefix = subprocess.list2cmdline([interpreter, "/d", "/s", "/c"])
        command = subprocess.list2cmdline([executable, *args])
        return f'{prefix} "{command}"'
    return [executable, *args]


def start_child(
    executable: str,
    args: list[str],
    cwd: Path,
    children: list[subprocess.Popen],
) -> subprocess.Popen:
    options = (
        {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
        if WINDOWS
        else {"start_new_session": True}
    )
    process = subprocess.Popen(
        command_line(executable, args),
        cwd=cwd,
        stdin=subprocess.DEVNULL,
        **options,
    )
    children.append(process)
    return process


def kill_windows_tree(process: subprocess.Popen) -> None:
    if process.poll() is None:
        try:
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=10,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            pass
        if process.poll() is None:
            process.kill()


def signal_group(process: subprocess.Popen, signum: int) -> None:
    try:
        os.killpg(process.pid, signum)
    except ProcessLookupError:
        pass


def group_running(process: subprocess.Popen) -> bool:
    if WINDOWS:
        return process.poll() is None
    try:
        os.killpg(process.pid, 0)
    except ProcessLookupError:
        return False
    return True


def stop_children(children: list[subprocess.Popen]) -> None:
    # 先发送正常退出信号，再处理仍存活的进程组及其子进程。
    for process in reversed(children):
        if WINDOWS:
            try:
                os.kill(process.pid, signal.CTRL_BREAK_EVENT)
            except OSError:
                kill_windows_tree(process)
        else:
            signal_group(process, signal.SIGTERM)

    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        for process in children:
            process.poll()
        if not any(group_running(process) for process in children):
            break
        time.sleep(0.1)

    for process in children:
        if WINDOWS:
            kill_windows_tree(process)
        elif group_running(process):
            signal_group(process, signal.SIGKILL)
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            print(f"子进程 {process.pid} 未能退出。", file=sys.stderr)


def node_runtime(node: str) -> str:
    result = subprocess.run(
        [node, "-p", 'process.version + " " + process.platform + " " + process.arch'],
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    runtime = result.stdout.strip()
    match = re.match(r"v(\d+)\.(\d+)\.", runtime)
    if not match or (int(match[1]), int(match[2])) < (22, 12):
        raise LaunchError("请安装 Node.js 22.12 或更高版本。")
    return runtime


def ensure_frontend(
    npm: str,
    runtime: str,
    children: list[subprocess.Popen],
    stopping: threading.Event,
) -> None:
    frontend = ROOT / "frontend"
    modules = frontend / "node_modules"
    stamp = modules / ".localskillhub-dependencies"
    fingerprint = hashlib.sha256(
        (frontend / "package-lock.json").read_bytes()
        + (frontend / "package.json").read_bytes()
        + runtime.encode()
    ).hexdigest()

    if (
        stamp.is_file()
        and stamp.read_text(encoding="utf-8").strip() == fingerprint
        and (modules / "vite" / "package.json").is_file()
        and (modules / "react" / "package.json").is_file()
    ):
        return

    print("正在根据锁文件安装前端依赖…", flush=True)
    process = start_child(npm, ["ci", "--no-audit", "--no-fund"], frontend, children)
    while process.poll() is None:
        if stopping.wait(0.2):
            raise KeyboardInterrupt
    if process.returncode != 0:
        raise LaunchError(f"npm ci 执行失败（退出码 {process.returncode}）。")
    children.remove(process)
    stamp.write_text(fingerprint + "\n", encoding="utf-8")


def port_listening(port: int) -> bool:
    try:
        with socket.create_connection((HOST, port), timeout=0.2):
            return True
    except OSError:
        return False


def verify_processes(services: dict[str, subprocess.Popen]) -> None:
    for name, process in services.items():
        code = process.poll()
        if code is not None:
            raise LaunchError(f"{name} 已退出（退出码 {code}）。请检查上方日志。")


def main() -> int:
    children: list[subprocess.Popen] = []
    stopping = threading.Event()

    def request_stop(_signum: int, _frame: object) -> None:
        stopping.set()

    signal.signal(signal.SIGINT, request_stop)
    signal.signal(signal.SIGTERM, request_stop)
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, request_stop)
    # 后台使用 nohup 启动时保留其忽略 SIGHUP 的设定。
    if hasattr(signal, "SIGHUP") and signal.getsignal(signal.SIGHUP) != signal.SIG_IGN:
        signal.signal(signal.SIGHUP, request_stop)

    try:
        uv = find_tool("uv")
        node = find_tool("node")
        npm = find_tool("npm.cmd" if WINDOWS else "npm")
        runtime = node_runtime(node)
        for port in (API_PORT, WEB_PORT):
            require_free_port(port)

        ensure_frontend(npm, runtime, children, stopping)
        if stopping.is_set():
            return 130
        # 依赖安装可能耗时，启动服务之前再次确认端口可用。
        for port in (API_PORT, WEB_PORT):
            require_free_port(port)

        backend = start_child(
            uv,
            [
                "run", "--frozen", "python", "-m", "uvicorn", "hub.api:app",
                "--host", HOST, "--port", str(API_PORT),
            ],
            ROOT / "backend",
            children,
        )
        frontend = start_child(
            npm, ["run", "dev"], ROOT / "frontend", children
        )
        services = {"后端": backend, "前端": frontend}

        print("正在等待前端和后端启动…", flush=True)
        deadline = time.monotonic() + STARTUP_TIMEOUT
        while not stopping.is_set():
            verify_processes(services)
            if port_listening(API_PORT) and port_listening(WEB_PORT):
                verify_processes(services)
                print(
                    f"LocalSkillHub 已启动\n"
                    f"管理页面  http://{HOST}:{WEB_PORT}/\n"
                    f"后端接口  http://{HOST}:{API_PORT}/docs\n"
                    "按 Ctrl+C 停止。",
                    flush=True,
                )
                break
            if time.monotonic() >= deadline:
                raise LaunchError("服务启动超时，请检查上方日志。")
            stopping.wait(0.2)

        while not stopping.wait(0.2):
            verify_processes(services)
        return 130
    except KeyboardInterrupt:
        return 130
    except (OSError, LaunchError, subprocess.SubprocessError) as exc:
        print(f"启动失败：{exc}", file=sys.stderr, flush=True)
        return 1
    finally:
        stop_children(children)


if __name__ == "__main__":
    raise SystemExit(main())
