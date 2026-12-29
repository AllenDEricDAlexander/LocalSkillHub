"""Index local CLI evidence without opening paths mentioned in conversations."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
from collections import defaultdict
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from threading import Lock

from . import catalog
from .config import is_link
from .core import Hub
from .usage_events import Evidence, extract


def _key(*values) -> str:
    return hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()


def _path(value: str | Path) -> Path:
    # Lexical only. Event paths need not exist and must never be followed.
    return Path(os.path.normcase(os.path.normpath(value)))


def _text(value) -> str:
    return value if isinstance(value, str) else ""


class Resolver:
    """Resolve exact paths first and use the active project for name-only invocations."""

    def __init__(self, hub: Hub):
        self.homes = {
            tool: path for tool, path in hub.config.homes().items() if tool in ("codex", "claude")
        }
        project_dirs = hub.config.project_dirs()
        self.home = hub.config.home
        self.projects = {_path(hub.root): "@workspace"}
        self.paths = defaultdict(set)
        self.names = defaultdict(set)
        self.all_names = defaultdict(set)
        assets, _ = catalog.inventory(hub.root)
        targets = hub.config.targets(assets=assets)
        skills = {a["id"]: a for a in assets if a["kind"] == "skill"}
        for key, asset in skills.items():
            self.paths[_path(hub.root / asset["source"] / "SKILL.md")].add((key, "global"))
            self.all_names[asset["name"]].add(key)
        for target in targets:
            scope = target["id"]
            if scope != "global":
                if not target["path"]:
                    continue
                self.projects[_path(target["path"])] = scope
            for tool, assigned in target["assignments"].items():
                if tool not in self.homes:
                    continue
                if scope == "global":
                    dirs = [self.homes[tool] / "skills"]
                    if tool == "codex":
                        dirs.append(self.home / ".agents/skills")
                    origin = "Codex 全局" if tool == "codex" else "Claude Code 全局"
                else:
                    dirs = [Path(target["path"]) / project_dirs[tool]] if project_dirs[tool] else []
                    origin = target["name"]
                # Imported versions remain identifiable before first distribution.
                by_name = defaultdict(set)
                for key, asset in skills.items():
                    if asset.get("imported_scope") == origin:
                        by_name[asset["name"]].add(key)
                active = defaultdict(set)
                for key in assigned:
                    if key in skills:
                        active[skills[key]["name"]].add(key)
                for name, keys in (by_name | active).items():
                    for key in keys:
                        self.names[tool, scope, name].add(key)
                        repo = (skills[key].get("upstream") or {}).get("repo", "")
                        if repo:
                            self.names[tool, scope, f"{repo.split('/')[-1]}:{name}"].add(key)
                        for directory in dirs:
                            self.paths[_path(directory / name / "SKILL.md")].add((key, scope))
        self.version = _key(
            2,
            str(self.home),
            {k: str(v) for k, v in self.homes.items()},
            sorted((str(k), v) for k, v in self.projects.items()),
            sorted((str(p), sorted(v)) for p, v in self.paths.items()),
            sorted((k, sorted(v)) for k, v in self.names.items()),
            sorted((k, sorted(v)) for k, v in self.all_names.items()),
        )

    def resolve(self, tool: str, evidence: Evidence, cwd: str) -> tuple[str, str] | None:
        current = _path(evidence.cwd or cwd)
        scope = next(
            (self.projects[p] for p in (current, *current.parents) if p in self.projects), "global"
        )
        name = evidence.name
        if evidence.path:
            raw = evidence.path
            for prefix in ("~/", "$HOME/", "${HOME}/"):
                if raw.startswith(prefix):
                    raw = str(self.home / raw[len(prefix) :])
                    break
            path = _path(current / raw)
            match = self.paths.get(path)
            if match:
                if len(match) != 1:
                    return None
                key, target = next(iter(match))
                return key, target if target != "global" else scope
            # Never infer identity from the basename of an arbitrary path.
            cache = _path(self.homes[tool] / "plugins/cache")
            if not path.is_relative_to(cache):
                return None
            parts = path.relative_to(cache).parts
            if len(parts) != 6 or parts[3] != "skills" or parts[-1].lower() != "skill.md":
                return None
            name = f"{parts[1]}:{parts[4]}"
        candidates = (
            self.names.get((tool, scope, name))
            or self.names.get((tool, "global", name))
            or self.all_names.get(name)
        )
        if candidates and len(candidates) == 1:
            return next(iter(candidates)), scope
        return None


def _legacy_command(payload: dict, pending: dict, cwd: str) -> list[Evidence]:
    """Older Codex logs have separate function calls and exit-status records."""
    call_id = _text(payload.get("call_id"))
    if not call_id:
        return []
    if payload.get("type") == "function_call" and payload.get("name") in (
        "exec_command",
        "shell",
        "shell_command",
    ):
        args = payload.get("arguments")
        if isinstance(args, str):
            args = json.loads(args)
        if isinstance(args, dict):
            pending[call_id] = {
                "type": "CommandExecution",
                "status": "completed",
                "exit_code": 0,
                "command": args.get("cmd", args.get("command")),
                "cwd": _text(args.get("workdir")) or cwd,
                "id": call_id,
            }
    if payload.get("type") == "function_call_output" and call_id in pending:
        item = pending.pop(call_id)
        output = _text(payload.get("output"))
        if output.startswith("{"):
            meta = json.loads(output)
            status = meta.get("metadata") if isinstance(meta, dict) else None
            if not isinstance(status, dict) or status.get("exit_code") != 0:
                return []
        elif "Process exited with code 0" not in output[:512].splitlines():
            return []
        return extract(
            {"type": "event_msg", "payload": {"type": "item_completed", "item": item}}, "codex"
        )
    return []


_MAX_LINE = 8 * 1024 * 1024


def _scan(path: Path, tool: str, resolver: Resolver):
    if tool not in ("codex", "claude"):
        raise ValueError("当前工具未支持日志解析")
    session, turn, cwd = path.stem, "", ""
    skipped = unmatched = 0
    pending, failed = {}, set()
    evidence = []
    with path.open("rb") as stream:
        while raw := stream.readline(_MAX_LINE):
            if len(raw) == _MAX_LINE and not raw.endswith(b"\n"):
                while raw and not raw.endswith(b"\n"):
                    raw = stream.readline(_MAX_LINE)
                skipped += 1
                continue
            # Discard large text and unrelated records before JSON decoding.
            if tool == "codex":
                header = raw[:384]
                # Large command results can echo many Skill definitions. Only
                # paired legacy commands need their result for the exit code.
                if b'"custom_tool_call_output"' in header or (
                    not pending and b'"function_call_output"' in header
                ):
                    continue
                if not (
                    b"session_meta" in header
                    or b"turn_context" in header
                    or b"task_started" in header
                    or (pending and b"function_call_output" in header)
                    or b"skill" in header.lower()
                    or b"SKILL.md" in raw
                    or (b'"message"' in header and (b"<skill>" in raw or b'"skill"' in raw))
                ):
                    continue
            try:
                row = json.loads(raw)
                if not isinstance(row, dict):
                    raise TypeError
                kind = row.get("type")
                if tool == "codex":
                    payload = row.get("payload")
                    if not isinstance(payload, dict):
                        continue
                    if kind == "session_meta":
                        session = _text(payload.get("id")) or session
                        cwd = _text(payload.get("cwd"))
                        continue
                    if kind == "turn_context" or (
                        kind == "event_msg" and payload.get("type") == "task_started"
                    ):
                        turn = _text(payload.get("turn_id")) or _text(row.get("timestamp")) or turn
                        cwd = _text(payload.get("cwd")) or cwd
                        continue
                    found = _legacy_command(payload, pending, cwd) if kind == "response_item" else []
                else:
                    session = _text(row.get("sessionId")) or session
                    cwd = _text(row.get("cwd")) or cwd
                    if kind == "user" and isinstance(row.get("message"), dict):
                        content = row["message"].get("content")
                        results = (
                            [
                                x
                                for x in content
                                if isinstance(x, dict) and x.get("type") == "tool_result"
                            ]
                            if isinstance(content, list)
                            else []
                        )
                        if results:
                            failed.update(
                                _text(x.get("tool_use_id")) for x in results if x.get("is_error")
                            )
                            continue
                        if not row.get("isMeta"):
                            turn = _text(row.get("uuid")) or _text(row.get("timestamp"))
                    found = []
                found.extend(extract(row, tool))
                if not found:
                    continue
                date = datetime.fromisoformat(_text(row.get("timestamp"))).astimezone(UTC)
                for item in found:
                    evidence.append((session, turn, date.isoformat(), item, cwd))
            except (ValueError, TypeError, RecursionError, OverflowError):
                skipped += 1
    hits = {}
    for session, turn, ts, item, cwd in evidence:
        if item.event_id and item.event_id in failed:
            continue
        match = resolver.resolve(tool, item, cwd)
        if not match:
            unmatched += 1
            continue
        asset, target = match
        group = _key(tool, session, turn or item.event_id or ts, asset)
        # One observation per Skill and turn. Direct invocation takes priority over a read.
        hit = (int(item.kind == "call"), ts, asset, target)
        hits[group] = max(hits.get(group, hit), hit)
    return skipped, unmatched, hits


_SCHEMA = """
CREATE TABLE IF NOT EXISTS metadata (id INTEGER PRIMARY KEY, version TEXT, updated TEXT, warnings TEXT);
CREATE TABLE IF NOT EXISTS logs (id TEXT PRIMARY KEY, stamp TEXT, skipped INTEGER, unmatched INTEGER);
CREATE TABLE IF NOT EXISTS hits (
  log_id TEXT REFERENCES logs(id) ON DELETE CASCADE, turn TEXT, tool TEXT, called INTEGER,
  ts TEXT, asset TEXT, target TEXT, PRIMARY KEY(log_id, turn)
);
"""


def _logs(homes, warnings):
    def onerror(_error):
        warnings.add("部分日志目录无法读取，统计可能不完整。")

    for tool, directory in (
        ("codex", "sessions"),
        ("codex", "archived_sessions"),
        ("claude", "projects"),
    ):
        if tool not in homes:
            continue
        root = homes[tool] / directory
        if any(is_link(part) for part in (root, *root.parents)) or not root.is_dir():
            continue
        for folder, dirs, files in os.walk(root, onerror=onerror):
            base = Path(folder)
            dirs[:] = [d for d in dirs if not is_link(base / d)]
            for name in files:
                if name.endswith(".jsonl"):
                    yield tool, base / name


class UsageIndex:
    def __init__(self, hub: Hub):
        self.hub = hub
        self.lock = Lock()

    def report(self, refresh: bool) -> dict:
        with self.lock:
            config = self.hub.config
            config.ensure_safe()
            path = config.local / "usage.sqlite"
            if any(is_link(path.with_name(path.name + ext)) for ext in ("", "-wal", "-shm", "-journal")):
                raise ValueError("统计缓存不能使用符号链接")
            config.local.mkdir(mode=0o700, exist_ok=True)
            with closing(sqlite3.connect(path)) as db:
                db.execute("PRAGMA foreign_keys = ON")
                db.executescript(_SCHEMA)
                if refresh:
                    with self.hub.lock:
                        resolver = Resolver(self.hub)
                    with db:
                        # CLI and desktop have separate in-process locks. Serialize
                        # the fingerprint read and subsequent writes in SQLite.
                        db.execute("BEGIN IMMEDIATE")
                        self._refresh(db, resolver)
                return self._report(db)

    @staticmethod
    def _refresh(db, resolver):
        warnings = set()
        previous = db.execute("SELECT version FROM metadata WHERE id = 1").fetchone()
        if previous != (resolver.version,):
            db.execute("DELETE FROM logs")
        cached = dict(db.execute("SELECT id, stamp FROM logs"))
        for tool, path in _logs(resolver.homes, warnings):
            key = _key(tool, str(path))
            try:
                if is_link(path) or not path.is_file():
                    continue
                stat = path.stat()
                stamp = f"{stat.st_ino}:{stat.st_size}:{stat.st_mtime_ns}"
                if cached.pop(key, None) == stamp:
                    continue
                skipped, unmatched, hits = _scan(path, tool, resolver)
            except OSError:
                warnings.add("部分日志文件无法读取，统计可能不完整。")
                continue
            db.execute("DELETE FROM logs WHERE id = ?", (key,))
            db.execute("INSERT INTO logs VALUES (?, ?, ?, ?)", (key, stamp, skipped, unmatched))
            db.executemany(
                "INSERT INTO hits VALUES (?, ?, ?, ?, ?, ?, ?)",
                ((key, group, tool, *hit) for group, hit in hits.items()),
            )
        db.executemany("DELETE FROM logs WHERE id = ?", ((key,) for key in cached))
        db.execute(
            "INSERT OR REPLACE INTO metadata VALUES (1, ?, ?, ?)",
            (resolver.version, datetime.now(UTC).isoformat(), json.dumps(sorted(warnings))),
        )

    @staticmethod
    def _report(db):
        meta = db.execute("SELECT updated, warnings FROM metadata WHERE id = 1").fetchone()
        files, skipped, unmatched = db.execute(
            "SELECT COUNT(*), SUM(skipped), SUM(unmatched) FROM logs"
        ).fetchone()
        # Archives can also contain a copy of a live session.
        rows = db.execute("""
            SELECT ts, asset, tool, target, called FROM (
              SELECT *, ROW_NUMBER() OVER (PARTITION BY turn ORDER BY called DESC, ts DESC, log_id) AS n
              FROM hits
            ) WHERE n = 1 ORDER BY ts, asset, tool, target
        """)
        daily = {}
        recent = []
        now = datetime.now(UTC)
        # Use the offset in effect at local midnight, which may differ from the
        # current offset on days when daylight saving time changes.
        midnight = datetime.combine(now.astimezone().date(), datetime.min.time()).astimezone(UTC)
        recent_since = min(midnight, now - timedelta(hours=24))
        for ts, asset, tool, target, called in rows:
            occurred = datetime.fromisoformat(ts)
            date = occurred.astimezone().date().isoformat()
            row = daily.setdefault(
                (date, asset, tool, target),
                {
                    "date": date,
                    "asset_id": asset,
                    "tool": tool,
                    "target_id": target,
                    "calls": 0,
                    "reads": 0,
                },
            )
            row["calls" if called else "reads"] += 1
            row["last_used"] = ts
            if recent_since <= occurred <= now:
                recent.append(
                    {
                        "date": date,
                        "asset_id": asset,
                        "tool": tool,
                        "target_id": target,
                        "calls": called,
                        "reads": 1 - called,
                        "last_used": ts,
                    }
                )
        return {
            "daily": list(daily.values()),
            "recent": recent,
            "updated_at": meta[0] if meta else None,
            "files": files,
            "skipped": skipped or 0,
            "unmatched": unmatched or 0,
            "warnings": json.loads(meta[1]) if meta else [],
        }
