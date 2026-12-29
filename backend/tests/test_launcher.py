import os
import subprocess
import sys
from pathlib import Path


def test_launcher_output_with_legacy_windows_pipe_encoding(tmp_path):
    launcher = Path(__file__).resolve().parents[2] / "run.py"
    result = subprocess.run(
        [sys.executable, "-B", launcher, "--help"],
        cwd=tmp_path,
        env={**os.environ, "PYTHONIOENCODING": "cp1252:strict"},
        capture_output=True,
        check=True,
    )
    assert "构建并启动 LocalSkillHub 桌面应用" in result.stdout.decode("utf-8")
