from __future__ import annotations

import io
import json
import stat
import tempfile
import zipfile
from pathlib import Path
from urllib.request import Request

import pytest

from hub import upstream_fetch

_SHA = "abcdef0123456789abcdef0123456789abcdef01"
_PEELED_SHA = "0123456789abcdef0123456789abcdef01234567"


@pytest.fixture
def destination():
    base = Path(__file__).resolve().parents[2] / ".local"
    base.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="test-upstream-fetch-", dir=base) as tmp:
        path = Path(tmp) / "preview"
        path.mkdir()
        yield path


def _pkt_line(value: bytes) -> bytes:
    return f"{len(value) + 4:04x}".encode() + value


def _repo_refs() -> bytes:
    return b"".join(
        [
            _pkt_line(b"# service=git-upload-pack\n"),
            b"0000",
            _pkt_line(f"{_SHA} HEAD\x00symref=HEAD:refs/heads/main\n".encode()),
            _pkt_line(f"{_SHA} refs/heads/main\n".encode()),
            _pkt_line(f"{_PEELED_SHA} refs/heads/feature/test\n".encode()),
            _pkt_line(f"{_SHA} refs/tags/v1.0\n".encode()),
            _pkt_line(f"{_PEELED_SHA} refs/tags/v1.0^{{}}\n".encode()),
            b"0000",
        ]
    )


def _archive(entries: dict[str, bytes]) -> bytes:
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for path, contents in entries.items():
            archive.writestr(path, contents)
    return stream.getvalue()


def _fake_transport(monkeypatch, archive: bytes, payload: bytes | None = None):
    calls = []

    def read(url, output, limit, *, accept):
        calls.append(url)
        if "info/refs" in url:
            output.write(_repo_refs())
        elif "/api/v1/skills/" in url:
            output.write(payload or json.dumps({"latestVersion": {"version": "1.2.3"}}).encode())
        else:
            assert len(archive) <= limit
            output.write(archive)

    monkeypatch.setattr(upstream_fetch, "_read_response", read)
    return calls


def test_github_ref_resolution_and_grouped_extraction(destination, monkeypatch):
    archive = _archive(
        {
            "skills-head/skills/a/SKILL.md": b"skill a",
            "skills-head/skills/a/examples/data.txt": b"example",
            "skills-head/skills/b/SKILL.md": b"skill b",
            "skills-head/docs/README.md": b"not selected",
        }
    )
    calls = _fake_transport(monkeypatch, archive)
    assert upstream_fetch.latest("github", "dev/skills") == _SHA
    assert upstream_fetch.latest("github", "dev/skills", "feature/test") == _PEELED_SHA
    assert upstream_fetch.latest("github", "dev/skills", "v1.0") == _PEELED_SHA
    assert upstream_fetch.latest("github", "dev/skills", "refs/tags/v1.0") == _PEELED_SHA
    result = upstream_fetch.fetch(
        "github", "dev/skills", "", destination, paths=["skills/a", "skills/b"]
    )
    assert result == _SHA
    assert calls[-1].endswith("/zip/" + _SHA)
    assert (destination / "skills/a/SKILL.md").read_bytes() == b"skill a"
    assert (destination / "skills/a/examples/data.txt").read_bytes() == b"example"
    assert (destination / "skills/b/SKILL.md").read_bytes() == b"skill b"
    assert not (destination / "docs").exists()


def test_github_extracts_registered_toml_file_together_with_skill_directory(destination, monkeypatch):
    _fake_transport(
        monkeypatch,
        _archive(
            {
                "repo/agents/reviewer.toml": b"agent",
                "repo/agents/reviewer-extra.toml": b"unselected",
                "repo/skills/example/SKILL.md": b"skill",
                "repo/skills/example/docs/ref.txt": b"reference",
                "repo/config.toml": b"config",
            }
        ),
    )
    assert (
        upstream_fetch.fetch(
            "github",
            "user/repo",
            _SHA,
            destination,
            paths=["agents/reviewer.toml", "agents/missing.toml", "skills/example"],
        )
        == _SHA
    )
    files = {
        path.relative_to(destination).as_posix(): path.read_bytes()
        for path in destination.rglob("*")
        if path.is_file()
    }
    assert files == {
        "agents/reviewer.toml": b"agent",
        "skills/example/SKILL.md": b"skill",
        "skills/example/docs/ref.txt": b"reference",
    }


@pytest.mark.parametrize("repo", ["sample", "@public_org/sample"])
def test_skillhub_queries_version_and_pins_download(destination, monkeypatch, repo):
    calls = _fake_transport(monkeypatch, _archive({"sample/SKILL.md": b"test"}))
    assert upstream_fetch.fetch("skillhub", repo, "", destination) == "1.2.3"
    assert (destination / "SKILL.md").read_bytes() == b"test"
    assert "version=1.2.3" in calls[-1]
    if repo.startswith("@"):
        assert "resolve?coordinate=" in calls[0]
        assert "namespace=public_org" in calls[-1]
    else:
        assert calls[0].endswith("/api/v1/skills/sample")
        assert "namespace=" not in calls[-1]


def test_skillhub_root_pinned_version(destination, monkeypatch):
    calls = _fake_transport(monkeypatch, _archive({"SKILL.md": b"test", "refs/README.md": b"ref"}))
    assert upstream_fetch.fetch("skillhub", "sample", "1.0.0", destination) == "1.0.0"
    assert len(calls) == 1
    assert "version=1.0.0" in calls[0]
    assert (destination / "refs/README.md").read_bytes() == b"ref"


@pytest.mark.parametrize(
    "provider,repo,ref",
    [
        ("unknown", "user/repo", ""),
        ("github", "https://example.com/repo", ""),
        ("github", "user/..", ""),
        ("github", "user/repo", "refs/heads/../../other/repo"),
        ("skillhub", "@org/../x", ""),
        ("skillhub", "sample", "https://example.com"),
    ],
)
def test_source_validation_precedes_network(monkeypatch, provider, repo, ref):
    def unexpected(*args, **kwargs):
        pytest.fail("Unexpected network request")

    monkeypatch.setattr(upstream_fetch, "_read_response", unexpected)
    with pytest.raises(ValueError):
        upstream_fetch.latest(provider, repo, ref)


@pytest.mark.parametrize(
    "name",
    [
        "repo/../escape",
        "repo/x/../../escape",
        "repo/CON",
        "repo/.git/config",
        "repo/evil\\file",
        "/escape",
    ],
)
def test_unsafe_archive_never_changes_destination(destination, monkeypatch, name):
    # The Windows ZIP writer normalizes backslashes to slashes. Preserve the
    # raw test name in both ZIP headers, as an external producer could do.
    archive = _archive({"repo/SKILL.md": b"valid", name: b"unsafe"})
    if "\\" in name:
        archive = archive.replace(name.replace("\\", "/").encode(), name.encode())
    with zipfile.ZipFile(io.BytesIO(archive)) as source:
        assert name in {entry.orig_filename for entry in source.infolist()}
    _fake_transport(monkeypatch, archive)
    with pytest.raises(ValueError):
        upstream_fetch.fetch("github", "user/repo", _SHA, destination)
    assert list(destination.iterdir()) == []
    assert not (destination.parent / "escape").exists()


def test_symlink_entry_rejected_without_creating_link(destination, monkeypatch):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w") as archive:
        link = zipfile.ZipInfo("repo/linked")
        link.create_system = 3
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(link, "../../elsewhere")
    _fake_transport(monkeypatch, stream.getvalue())
    with pytest.raises(ValueError, match="符号链接"):
        upstream_fetch.fetch("github", "user/repo", _SHA, destination)
    assert list(destination.iterdir()) == []


def test_casefolded_parent_directory_collision(destination, monkeypatch):
    archive = _archive({"repo/Scripts/a.py": b"a", "repo/scripts/b.py": b"b"})
    _fake_transport(monkeypatch, archive)
    with pytest.raises(ValueError, match="大小写冲突"):
        upstream_fetch.fetch("github", "user/repo", _SHA, destination)
    assert list(destination.iterdir()) == []


def test_compression_bomb_rejected(destination, monkeypatch):
    _fake_transport(monkeypatch, _archive({"repo/blob": b"a" * (3 * 1024 * 1024)}))
    with pytest.raises(ValueError, match="压缩比"):
        upstream_fetch.fetch("github", "user/repo", _SHA, destination)
    assert list(destination.iterdir()) == []


def test_missing_requested_directory_preserved_for_preview(destination, monkeypatch):
    _fake_transport(monkeypatch, _archive({"repo/skills/ok/SKILL.md": b"ok"}))
    assert (
        upstream_fetch.fetch(
            "github", "user/repo", _SHA, destination, paths=["skills/ok", "skills/deleted"]
        )
        == _SHA
    )
    assert (destination / "skills/ok/SKILL.md").read_bytes() == b"ok"
    assert not (destination / "skills/deleted").exists()


def test_all_requested_directories_deleted_returns_empty_snapshot(destination, monkeypatch):
    _fake_transport(monkeypatch, _archive({"repo/skills/ok/SKILL.md": b"ok"}))
    assert (
        upstream_fetch.fetch("github", "user/repo", _SHA, destination, paths=["skills/deleted"]) == _SHA
    )
    assert not list(destination.iterdir())


def test_root_path_preserves_complete_snapshot(destination, monkeypatch):
    _fake_transport(monkeypatch, _archive({"repo/SKILL.md": b"ok", "repo/ref/file.txt": b"test"}))
    assert upstream_fetch.fetch("github", "user/repo", _SHA, destination, paths=[""]) == _SHA
    assert (destination / "SKILL.md").read_bytes() == b"ok"
    assert (destination / "ref/file.txt").read_bytes() == b"test"


def test_nonempty_target_remains_untouched(destination, monkeypatch):
    _fake_transport(monkeypatch, _archive({"repo/SKILL.md": b"new"}))
    path = destination / "SKILL.md"
    path.write_bytes(b"old")
    with pytest.raises(ValueError, match="必须为空"):
        upstream_fetch.fetch("github", "user/repo", _SHA, destination)
    assert path.read_bytes() == b"old"


@pytest.mark.parametrize(
    "target",
    [
        "file:///etc/passwd",
        "http://github.com/",
        "https://github.com@evil.invalid/",
        "https://github.com:8080/",
        "https://skillhub.cn.evil.invalid/",
        "https://evil.invalid/",
    ],
)
def test_redirect_target_restricted(target):
    handler = upstream_fetch._TrustedRedirects()
    with pytest.raises(ValueError, match="官方 HTTPS"):
        handler.redirect_request(Request("https://api.skillhub.cn/"), None, 302, "", {}, target)
