"""Extract structured Skill usage evidence from local client records."""

from __future__ import annotations

import json
import re
import shlex
from dataclasses import dataclass
from typing import Literal
from urllib.parse import unquote


@dataclass(frozen=True)
class Evidence:
    kind: Literal["call", "read"]
    name: str = ""
    path: str = ""
    cwd: str = ""
    event_id: str = ""


_SKILL_NAME = re.compile(r"[\w@.-]+(?::[\w@.-]+)*")
_SKILL_LINK = re.compile(r"\[\$([\w@.:-]+)\]\(([^()\r\n]+[/\\]SKILL\.md)\)")
_SKILL_BLOCK = re.compile(
    r"<skill>\s*<name>\s*([^<>\r\n]+?)\s*</name>\s*"
    r"<path>\s*([^<>\r\n]+?)\s*</path>.*?</skill>",
    re.DOTALL,
)
_SLASH_COMMAND = re.compile(
    r"(?:<command-message>[^<>]*</command-message>\s*)?"
    r"<command-name>\s*/([^<>\s]+)\s*</command-name>"
    r"(?:\s*<command-args>.*?</command-args>)?",
    re.DOTALL,
)
_CALL_TYPES = {
    "skill_invocation",
    "skillInvocation",
    "SkillInvocation",
    "skill_call",
    "skillCall",
    "SkillCall",
}
_USER_SKILL_TYPES = _CALL_TYPES | {"skill", "skill_reference", "skillReference"}
_SHELLS = {"sh", "bash", "zsh", "dash", "ksh", "fish"}
_POWERSHELLS = {"powershell", "pwsh"}
_FAILURES = {"failed", "error", "cancelled", "canceled", "aborted", "rejected", "denied"}
_ASSIGN = re.compile(r"([A-Za-z_][A-Za-z0-9_]*)=(.*)", re.DOTALL)
_VAR = re.compile(r"\$([A-Za-z_][A-Za-z0-9_]*)|\$\{([A-Za-z_][A-Za-z0-9_]*)\}")


def _string(value: object) -> str:
    return value if isinstance(value, str) else ""


def _mapping(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def _items(value: object) -> list:
    return value if isinstance(value, list) else []


def _event_id(obj: dict) -> str:
    return _string(obj.get("call_id")) or _string(obj.get("id")) or _string(obj.get("uuid"))


def _skill_path(value: object) -> str:
    path = _string(value)
    if not path or any(ch in path for ch in ("\n", "\r", "\x00")):
        return ""
    fixed = re.sub(r"^\$(?:HOME|\{HOME\})[/\\]", "", path, count=1)
    # The importer resolves the home-relative path and validates its identity.
    if any(ch in fixed for ch in "$`*?[]{}|&><;") or "://" in path:
        return ""
    if re.split(r"[/\\]", path)[-1].casefold() != "skill.md":
        return ""
    return path


def _basename(command: str) -> str:
    return re.split(r"[/\\]", command)[-1].lower().removesuffix(".exe")


def _tokens(command: str, *, powershell: bool = False) -> list[str]:
    if len(command) > 32_768 or "\x00" in command or "`" in command or "$(" in command:
        return []
    lexer = shlex.shlex(command, posix=True, punctuation_chars="|&;<>()\n")
    lexer.whitespace = " \t\r"
    lexer.whitespace_split = True
    lexer.commenters = ""
    if powershell:
        lexer.escape = ""
    try:
        return list(lexer)
    except ValueError:
        return []


def _head_tail_args(args: list[str]) -> list[str] | None:
    remaining = list(args)
    while remaining:
        option = remaining[0]
        if option == "--":
            return remaining[1:]
        if option in ("-n", "--lines", "-c", "--bytes"):
            if len(remaining) < 2 or not re.fullmatch(r"[+-]?\d+", remaining[1]):
                return None
            remaining = remaining[2:]
        elif re.fullmatch(r"-\d+|--(?:lines|bytes)=[+-]?\d+|-(?:n|c)[+-]?\d+", option) or option in (
            "-q",
            "--quiet",
            "--silent",
            "-v",
            "--verbose",
        ):
            remaining = remaining[1:]
        elif option.startswith("-"):
            return None
        else:
            break
    return remaining


def _sed_args(args: list[str]) -> list[str] | None:
    remaining = list(args)
    while remaining and remaining[0] in ("-n", "--quiet", "--silent", "-e"):
        remaining.pop(0)
    # Arbitrary sed programs can execute commands, read or write other files.
    if not remaining or not re.fullmatch(r"(?:(?:\d+|\$)(?:,(?:\d+|\$))?)?p", remaining[0]):
        return None
    return remaining[1:]


def _simple_args(args: list[str], allowed: set[str]) -> list[str] | None:
    remaining = list(args)
    while remaining and remaining[0].startswith("-"):
        option = remaining.pop(0)
        if option == "--":
            break
        if option not in allowed:
            return None
    return remaining


def _get_content_args(args: list[str]) -> list[str] | None:
    remaining = list(args)
    paths: list[str] = []
    while remaining:
        part = remaining.pop(0)
        if part.lower() in ("-literalpath", "-path"):
            if not remaining:
                return None
            paths.append(remaining.pop(0))
        elif part.lower() in ("-totalcount", "-head", "-tail", "-first", "-last"):
            if not remaining or not remaining.pop(0).isdigit():
                return None
        elif part.lower() == "-raw":
            continue
        elif part.startswith("-"):
            return None
        else:
            paths.append(part)
    return paths


def _direct_read(parts: list[str]) -> str:
    if "|" in parts:
        index = parts.index("|")
        suffix = parts[index + 1 :]
        if not suffix or _basename(suffix[0]) not in ("head", "tail"):
            return ""
        if _head_tail_args(suffix[1:]) != []:
            return ""
        parts = parts[:index]
    if not parts or any(re.fullmatch(r"[|&;<>()]+", part) for part in parts):
        return ""
    name, args = _basename(parts[0]), parts[1:]
    if name in ("head", "tail"):
        files = _head_tail_args(args)
    elif name == "sed":
        files = _sed_args(args)
    elif name in ("get-content", "gc"):
        files = _get_content_args(args)
    elif name == "nl":
        files = _simple_args(args, {"-ba"})
    elif name == "cat":
        files = _simple_args(args, {"-n", "-b", "-s", "-v", "-A", "-T", "-E", "-e", "-t"})
    else:
        return ""
    return _skill_path(files[0]) if files and len(files) == 1 else ""


def _expand(value: str, variables: dict[str, str]) -> str:
    return _VAR.sub(lambda m: variables.get(m[1] or m[2], m[0]), value)


def _read_path(command: object, cwd: str) -> str:
    direct_argv = isinstance(command, list) and all(isinstance(arg, str) for arg in command)
    if direct_argv:
        parts = command
    elif isinstance(command, str):
        first_word = command.lstrip().split(maxsplit=1)[0] if command.strip() else ""
        powershell = first_word.casefold() in {"get-content", "gc"}
        parts = _tokens(command, powershell=powershell)
    else:
        return ""
    if not parts:
        return ""
    if _basename(parts[0]) in _SHELLS:
        if len(parts) != 3 or parts[1] not in ("-c", "-lc", "-cl"):
            return ""
        parts = _tokens(parts[2])
    elif _basename(parts[0]) in _POWERSHELLS:
        args = parts[1:]
        while args and args[0].casefold() in {"-noprofile", "-nologo", "-noninteractive"}:
            args = args[1:]
        if len(args) != 2 or args[0].casefold() not in ("-command", "-c"):
            return ""
        parts = _tokens(args[1], powershell=True)
    elif direct_argv:
        return _direct_read(parts) if "|" not in parts else ""
    # Interpret only simple top-level command segments, never executable code.
    segments: list[list[str]] = [[]]
    for token in parts:
        if re.fullmatch(r"[;\n]+|&&[\n]*|[\n]+&&[\n]*", token):
            if segments[-1]:
                segments.append([])
        elif (
            re.fullmatch(r"[|&;<>()\n]+", token)
            and token != "|"
            or "\n" in token
            or "\r" in token
            or "`" in token
            or "$(" in token
        ):
            return ""
        else:
            segments[-1].append(token)
    variables = {"PWD": cwd} if cwd else {}
    paths: list[str] = []
    mentioned: set[str] = set()
    for segment in filter(None, segments):
        if len(segment) == 1 and (assignment := _ASSIGN.fullmatch(segment[0])):
            value = _expand(assignment[2], variables)
            if (
                value
                and not any(ch in value for ch in "`*?[]|&><;")
                and not re.search(r"\$(?!(?:HOME|\{HOME\})(?:[/\\]|$))", value)
            ):
                variables[assignment[1]] = value
                continue
            return ""
        # Refuse loops, scripts and arbitrary opaque commands in mixed shell
        # snippets. These cannot establish which direct read actually happened.
        if _basename(segment[0]) not in {
            "cat",
            "head",
            "tail",
            "sed",
            "nl",
            "get-content",
            "gc",
            "pwd",
            "ls",
            "rg",
            "grep",
            "echo",
            "printf",
            "true",
            "stat",
            "wc",
        }:
            return ""
        expanded = [_expand(token, variables) for token in segment]
        segment_paths = {path for token in expanded[1:] if (path := _skill_path(token))}
        mentioned.update(segment_paths)
        path = _direct_read(expanded)
        if path:
            paths.append(path)
        elif segment_paths and _basename(segment[0]) in {
            "cat",
            "head",
            "tail",
            "sed",
            "nl",
            "get-content",
            "gc",
        }:
            return ""
    return paths[0] if len(paths) == 1 and mentioned == {paths[0]} else ""


def _explicit(item: dict, *, event_id: str = "", cwd: str = "") -> Evidence | None:
    if _string(item.get("status")) in _FAILURES:
        return None
    nested = _mapping(item.get("skill"))
    name = _string(item.get("name")) or _string(item.get("skill")) or _string(nested.get("name"))
    raw_path = item.get("path") or item.get("skill_path") or item.get("skillPath") or nested.get("path")
    path = _skill_path(raw_path)
    if raw_path and not path:
        return None
    if name and not _SKILL_NAME.fullmatch(name):
        return None
    if not name and not path:
        return None
    return Evidence("call", name, path, _string(item.get("cwd")) or cwd, _event_id(item) or event_id)


def _explicit_text(text: str, *, event_id: str, cwd: str) -> list[Evidence]:
    text = text.strip()
    # A picker can insert one or more leading [$name](.../SKILL.md) chips.
    # Do not count ordinary links, a prose mention, or an example in a code block.
    if text.startswith("[$"):
        found = []
        while link := _SKILL_LINK.match(text):
            evidence = _explicit({"name": link[1], "path": unquote(link[2])}, event_id=event_id, cwd=cwd)
            if evidence:
                found.append(evidence)
            text = text[link.end() :].lstrip()
        return found
    # A complete client-generated block occupies its own content item.
    matches = list(_SKILL_BLOCK.finditer(text))
    if not matches:
        return []
    start = 0
    for match in matches:
        if text[start : match.start()].strip() or "<skill>" in match.group(0)[len("<skill>") :]:
            return []
        start = match.end()
    if text[start:].strip():
        return []
    found = []
    for index, match in enumerate(matches):
        evidence = _explicit(
            {"name": match.group(1).strip(), "path": match.group(2).strip()},
            event_id=f"{event_id}:{index}" if event_id and len(matches) > 1 else event_id,
            cwd=cwd,
        )
        if evidence:
            found.append(evidence)
    return found


def _codex_message(payload: dict, cwd: str) -> list[Evidence]:
    if payload.get("role") != "user":
        return []
    found = []
    parent_id = _event_id(payload)
    for index, content in enumerate(_items(payload.get("content"))):
        content = _mapping(content)
        event_id = _event_id(content) or (f"{parent_id}:{index}" if parent_id else "")
        if _string(content.get("type")) in _USER_SKILL_TYPES:
            evidence = _explicit(content, event_id=event_id, cwd=cwd)
            if evidence:
                found.append(evidence)
        elif content.get("type") in ("input_text", "text"):
            found.extend(_explicit_text(_string(content.get("text")), event_id=event_id, cwd=cwd))
    return found


def _codex_read(item: dict, cwd: str) -> Evidence | None:
    exit_code = item.get("exit_code", item.get("exitCode"))
    if item.get("status") != "completed" or type(exit_code) is not int or exit_code != 0:
        return None
    command = item.get("command")
    if command is None:
        actions = _items(item.get("parsed_cmd", item.get("commandActions")))
        if len(actions) != 1 or _mapping(actions[0]).get("type") != "read":
            return None
        action = actions[0]
        command = action.get("cmd", action.get("command"))
    cwd = _string(item.get("cwd")) or cwd
    path = _read_path(command, cwd)
    if path:
        return Evidence("read", path=path, cwd=cwd, event_id=_event_id(item))
    return None


def _extract_codex(record: dict) -> list[Evidence]:
    payload = _mapping(record.get("payload"))
    cwd = _string(payload.get("cwd")) or _string(record.get("cwd"))
    if record.get("type") == "event_msg" and payload.get("type") == "user_message":
        return _explicit_text(_string(payload.get("message")), event_id=_event_id(payload), cwd=cwd)
    if record.get("type") == "event_msg" and payload.get("type") == "item_completed":
        item = _mapping(payload.get("item"))
        if item.get("type") in ("CommandExecution", "commandExecution", "command_execution"):
            evidence = _codex_read(item, cwd)
        elif _string(item.get("type")) in _CALL_TYPES:
            evidence = _explicit(item, cwd=cwd)
        else:
            return []
        return [evidence] if evidence else []
    if record.get("type") != "response_item":
        return []
    if payload.get("type") == "message":
        return _codex_message(payload, cwd)
    if _string(payload.get("type")) in _CALL_TYPES:
        evidence = _explicit(payload, cwd=cwd)
        return [evidence] if evidence else []
    if payload.get("type") == "function_call" and payload.get("name") in (
        "Skill",
        "skill",
        "invoke_skill",
    ):
        if _string(payload.get("status")) in _FAILURES:
            return []
        arguments = payload.get("arguments")
        if isinstance(arguments, str):
            try:
                arguments = json.loads(arguments)
            except ValueError:
                return []
        evidence = _explicit(_mapping(arguments), event_id=_event_id(payload), cwd=cwd)
        return [evidence] if evidence else []
    return []


def _extract_claude(record: dict) -> list[Evidence]:
    message = _mapping(record.get("message"))
    cwd = _string(record.get("cwd"))
    if record.get("type") == "assistant" and message.get("role", "assistant") == "assistant":
        found = []
        for entry in _items(message.get("content")):
            entry = _mapping(entry)
            if entry.get("type") != "tool_use":
                continue
            args = _mapping(entry.get("input"))
            event_id = _event_id(entry)
            if entry.get("name") == "Skill":
                evidence = _explicit(
                    {"name": args.get("skill"), "path": args.get("path")}, event_id=event_id, cwd=cwd
                )
            elif entry.get("name") == "Read":
                path = _skill_path(args.get("file_path"))
                evidence = Evidence("read", path=path, cwd=cwd, event_id=event_id) if path else None
            else:
                continue
            if evidence:
                found.append(evidence)
        return found
    if record.get("type") != "user" or message.get("role", "user") != "user":
        return []
    content = message.get("content")
    texts = (
        [content]
        if isinstance(content, str)
        else [
            _string(entry.get("text"))
            for entry in _items(content)
            if isinstance(entry, dict) and entry.get("type") == "text"
        ]
    )
    found = []
    for index, text in enumerate(texts):
        match = _SLASH_COMMAND.fullmatch(text.strip())
        if match:
            event_id = _event_id(record)
            evidence = _explicit(
                {"name": match.group(1)},
                event_id=f"{event_id}:{index}" if event_id and len(texts) > 1 else event_id,
                cwd=cwd,
            )
            if evidence:
                found.append(evidence)
    return found


def extract(record: dict, tool: str) -> list[Evidence]:
    """Interpret one client record according to its structured event type."""
    if not isinstance(record, dict):
        return []
    if tool == "codex":
        return _extract_codex(record)
    if tool == "claude":
        return _extract_claude(record)
    return []
