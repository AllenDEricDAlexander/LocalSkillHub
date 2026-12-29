"""Build and launch the native LocalSkillHub application without a web server."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
UI = ROOT / "frontend"
TAURI = UI / "src-tauri"
ENGINE = ROOT / "backend"
WORK = ROOT / ".local" / "desktop"
RELEASE = TAURI / "target" / "release"
MAC = sys.platform == "darwin"
WINDOWS = os.name == "nt"
EXE = ".exe" if WINDOWS else ""
APP = RELEASE / "bundle" / "macos" / "LocalSkillHub.app" if MAC else RELEASE / f"localskillhub{EXE}"


def tool(name: str) -> str:
    path = shutil.which(name)
    if not path:
        raise RuntimeError(f"构建需要 {name}，请按 README 安装开发工具。")
    return path


def output(*args: str) -> str:
    return subprocess.check_output(args, cwd=ROOT, text=True).strip()


def build_engine() -> Path:
    """Freeze the engine for the host OS and architecture, before Tauri builds."""
    target = next(
        line[6:] for line in output(tool("rustc"), "-vV").splitlines() if line.startswith("host: ")
    )
    venv = WORK / "venv"
    subprocess.run(
        [tool("uv"), "sync", "--frozen", "--no-dev", "--group", "desktop", "--python", "3.13"],
        cwd=ENGINE,
        env={**os.environ, "UV_PROJECT_ENVIRONMENT": str(venv)},
        check=True,
    )
    python = venv / ("Scripts/python.exe" if WINDOWS else "bin/python")
    name = "localskillhub-engine"
    binaries = TAURI / "binaries"
    binaries.mkdir(parents=True, exist_ok=True)
    # macOS rechecks freshly unpacked libraries on every launch of a single
    # file executable. Ship them once inside the signed application instead.
    binary = binaries / name / name if MAC else binaries / f"{name}-{target}{EXE}"
    subprocess.run(
        [
            python,
            "-B",
            "-m",
            "PyInstaller",
            "--onedir" if MAC else "--onefile",
            "--noconfirm",
            "--noupx",
            "--name",
            name,
            "--paths",
            ENGINE,
            "--distpath",
            binaries if MAC else WORK / "dist",
            "--workpath",
            WORK / "build",
            "--specpath",
            WORK,
            "--collect-data",
            "certifi",
            ENGINE / "hub/worker.py",
        ],
        cwd=ROOT,
        check=True,
    )
    if not MAC:
        shutil.copy2(WORK / "dist" / f"{name}{EXE}", binary)
    check_engine(binary)
    return binary


def check_engine(binary: Path) -> None:
    """Smoke-test the actual frozen executable, never the user's library."""
    with tempfile.TemporaryDirectory(dir=WORK, prefix="smoke-") as temp:
        root = Path(temp).resolve()
        (root / "targets").mkdir()
        (root / "library").mkdir()
        (root / "targets/global.toml").write_bytes(b"[assignments]\ncodex=[]\nclaude=[]\n")
        sample = root / "library/skill/sample"
        (sample / "sample").mkdir(parents=True)
        (sample / "meta.toml").write_text('category = "测试"\ntags = ["桌面"]\n', encoding="utf-8")
        (sample / "sample/SKILL.md").write_bytes(b"---\nname: sample\ndescription: Test\n---\n")
        messages = b"".join(
            json.dumps({"id": i, "operation": name, "data": {}}).encode() + b"\n"
            for i, name in enumerate(("workspace", "history", "git_status"), start=1)
        )
        result = subprocess.run(
            [binary, "--root", root, "--home", root / "home"],
            input=messages,
            stdout=subprocess.PIPE,
            cwd=temp,
            timeout=90,
            check=True,
        )
        rows = [json.loads(line) for line in result.stdout.splitlines()]
        replies = {row["id"]: row.get("result") for row in rows}
        if len(rows) != 3 or set(replies) != {1, 2, 3} or any("error" in row for row in rows):
            raise RuntimeError(f"内置引擎自检失败，{rows}")
        if replies[1]["assets"][0]["category"] != "测试" or replies[1]["plan"] or replies[2]:
            raise RuntimeError("内置引擎的隔离资源库自检失败。")
        # Exercise the frozen CLI separately from the long-running JSON Lines worker.
        cli = subprocess.run(
            [binary, "--cli", "--root", root, "list", "--local", "--ids-only"],
            stdout=subprocess.PIPE,
            cwd=temp,
            timeout=90,
            check=True,
        )
        if json.loads(cli.stdout) != {"ids": ["skill/sample"], "count": 1, "issues": []}:
            raise RuntimeError("内置命令行的隔离资源库自检失败。")
    print("内置引擎自检通过。", flush=True)


def ensure_ui() -> None:
    runtime = output(tool("node"), "-p", "process.version+' '+process.platform+' '+process.arch")
    stamp = UI / "node_modules/.localskillhub-dependencies"
    signature = hashlib.sha256(
        (UI / "package-lock.json").read_bytes() + (UI / "package.json").read_bytes() + runtime.encode()
    ).hexdigest()
    if (
        stamp.is_file()
        and stamp.read_text().strip() == signature
        and (UI / "node_modules/@tauri-apps/cli/tauri.js").is_file()
    ):
        return
    subprocess.run([tool("npm"), "ci", "--no-audit", "--no-fund"], cwd=UI, check=True)
    stamp.write_text(signature + "\n", encoding="utf-8")


def build(package: bool) -> None:
    ensure_ui()
    build_engine()
    command = [tool("node"), "node_modules/@tauri-apps/cli/tauri.js", "build"]
    if package or MAC:
        command.extend(["--bundles", "app" if MAC else "nsis" if WINDOWS else "deb"])
    else:
        command.append("--no-bundle")
    subprocess.run(
        [*command, "--", "--locked"],
        cwd=UI,
        env={**os.environ, "CARGO_TARGET_DIR": str(TAURI / "target")},
        check=True,
    )
    if not APP.exists():
        raise RuntimeError(f"构建结果缺失，{APP}")
    if MAC:
        subprocess.run(["codesign", "--verify", "--deep", "--strict", APP], check=True)
        check_engine(APP / "Contents/Resources/engine/localskillhub-engine")
    print(f"桌面程序已生成于 {APP}", flush=True)


def launch() -> None:
    if MAC:
        subprocess.run(["open", APP, "--args", "--workspace", ROOT], check=True)
    else:
        subprocess.Popen([APP, "--workspace", ROOT], cwd=RELEASE, start_new_session=not WINDOWS)


def main() -> None:
    parser = argparse.ArgumentParser(description="构建并启动 LocalSkillHub 桌面应用")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--build", action="store_true", help="仅构建当前系统的发布包")
    mode.add_argument("--engine", action="store_true", help="仅构建和检查本机内置引擎")
    mode.add_argument("--rebuild", action="store_true", help="重新构建桌面程序并启动")
    args = parser.parse_args()
    if args.engine:
        build_engine()
        return
    if args.build or args.rebuild or not APP.exists():
        build(package=args.build)
    if not args.build:
        launch()


if __name__ == "__main__":
    # Windows runners can use a legacy code page for pipes. Emit UTF-8 for
    # redirected build logs, including messages containing non-ASCII paths.
    for stream in (sys.stdout, sys.stderr):
        if stream is not None and not stream.isatty():
            stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    try:
        main()
    except (RuntimeError, OSError, subprocess.SubprocessError) as exc:
        raise SystemExit(f"LocalSkillHub 启动或构建失败，{exc}") from exc
