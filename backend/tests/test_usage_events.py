import json

import pytest

from hub.usage_events import Evidence, extract


def codex_command(command, **extra):
    return {
        "type": "event_msg",
        "payload": {
            "type": "item_completed",
            "item": {
                "type": "CommandExecution",
                "id": "command-1",
                "cwd": "/project",
                "command": command,
                "status": "completed",
                "exit_code": 0,
                "parsed_cmd": [{"type": "unknown", "cmd": "wrapped"}],
                **extra,
            },
        },
    }


@pytest.mark.parametrize(
    ("command", "path"),
    [
        (["cat", "/hub/skills/a/SKILL.md"], "/hub/skills/a/SKILL.md"),
        ("head -n 40 ./library/a/SKILL.md", "./library/a/SKILL.md"),
        ('sed -n "1,90p" "/Library With Space/a/SKILL.md"', "/Library With Space/a/SKILL.md"),
        (
            ["/bin/zsh", "-lc", 'cat "$HOME/.codex/skills/a/SKILL.md" | head -100'],
            "$HOME/.codex/skills/a/SKILL.md",
        ),
        ("cat ~/skills/a/SKILL.md", "~/skills/a/SKILL.md"),
        (
            ["/bin/bash", "-lc", 'S="$PWD/library/a"; sed -n "1,40p" "$S/SKILL.md"'],
            "/project/library/a/SKILL.md",
        ),
        (
            ["/bin/sh", "-lc", 'pwd\nS="$HOME/.codex/skills/a"\ncat "$S/SKILL.md"'],
            "$HOME/.codex/skills/a/SKILL.md",
        ),
        ("pwd && cat ./a/SKILL.md", "./a/SKILL.md"),
        ("ls -l; head --lines=100 a/SKILL.md; pwd", "a/SKILL.md"),
        ("nl -ba a/SKILL.md | head -60", "a/SKILL.md"),
        (
            ["Get-Content", "-LiteralPath", r"C:\Users\A B\skills\a\SKILL.md", "-TotalCount", "40"],
            r"C:\Users\A B\skills\a\SKILL.md",
        ),
        (
            r"Get-Content -LiteralPath C:\Users\user\skills\a\SKILL.md",
            r"C:\Users\user\skills\a\SKILL.md",
        ),
        (
            ["pwsh", "-NoProfile", "-Command", r"Get-Content 'C:\Users\A B\skills\a\SKILL.md'"],
            r"C:\Users\A B\skills\a\SKILL.md",
        ),
        ('H="$HOME"; cat "$H/library/a/SKILL.md"', "$HOME/library/a/SKILL.md"),
    ],
)
def test_completed_codex_read(command, path):
    assert extract(codex_command(command), "codex") == [
        Evidence("read", path=path, cwd="/project", event_id="command-1")
    ]


@pytest.mark.parametrize(
    "command",
    [
        "rg -n SKILL.md /hub",
        "find /hub -name SKILL.md",
        "cat a/SKILL.md b/SKILL.md",
        "cat a/SKILL.md other.txt",
        "cat a/SKILL.md other.txt; cat a/SKILL.md",
        ["echo", ";", "cat", "a/SKILL.md"],
        ["cat", "a/SKILL.md", "|", "head"],
        "cat a/SKILL.md; cat b/SKILL.md",
        "cat a/SKILL.md; cat a/SKILL.md",
        "cat a/SKILL.md; ls b/SKILL.md",
        "cat */SKILL.md",
        'cat "$UNKNOWN/SKILL.md"',
        "cat a/SKILL.md > copy.txt",
        "sed -i 's/one/two/' a/SKILL.md",
        "sed -n '1,20p;20e anything' a/SKILL.md",
        "cat a/SKILL.md | rg description",
        "cat a/SKILL.md | head other.txt",
        "cat <<'END'\ncat a/SKILL.md\nEND",
        'for f in a/SKILL.md; do cat "$f"; done',
        "python -c 'print(\"cat a/SKILL.md\")'",
        "echo 'cat a/SKILL.md'",
        "echo skill; cat a/SKILL.md; python -c 'pass'",
        "false && cat a/SKILL.md",
        "true || cat a/SKILL.md",
        "cat $(find /hub -name SKILL.md)",
        "cat https://host/a/SKILL.md",
    ],
)
def test_command_scans_and_ambiguous_reads_are_not_evidence(command):
    assert extract(codex_command(command), "codex") == []


def test_codex_requires_completed_success_and_uses_only_command():
    assert not extract(codex_command("cat a/SKILL.md", exit_code=2), "codex")
    assert not extract(codex_command("cat a/SKILL.md", status="inProgress"), "codex")
    assert not extract(codex_command("pwd", aggregated_output="cat /hub/a/SKILL.md"), "codex")
    record = codex_command(["cat", "a/SKILL.md"])
    record["payload"]["type"] = "item_started"
    assert not extract(record, "codex")


def test_codex_compatibility_with_camel_case_and_parsed_read():
    record = codex_command(
        None,
        type="commandExecution",
        commandActions=[{"type": "read", "command": "cat a/SKILL.md", "path": "a/SKILL.md"}],
        exitCode=0,
    )
    item = record["payload"]["item"]
    del item["exit_code"]
    del item["parsed_cmd"]
    assert extract(record, "codex")[0].path == "a/SKILL.md"


def codex_message(*content, role="user"):
    return {
        "type": "response_item",
        "payload": {"type": "message", "role": role, "content": list(content)},
    }


def test_codex_explicit_skill_invocation_uses_typed_user_items():
    block = "<skill>\n<name>a</name>\n<path>/hub/skills/a/SKILL.md</path>\n# Instructions\n</skill>"
    record = codex_message(
        {"type": "input_text", "text": "Please use a"},
        {"type": "input_text", "text": block},
        {"type": "skill", "id": "chosen-1", "name": "b", "path": "/hub/skills/b/SKILL.md"},
    )
    assert extract(record, "codex") == [
        Evidence("call", "a", "/hub/skills/a/SKILL.md"),
        Evidence("call", "b", "/hub/skills/b/SKILL.md", event_id="chosen-1"),
    ]
    assert not extract(codex_message({"type": "input_text", "text": "Example:\n" + block}), "codex")
    assert not extract(codex_message({"type": "input_text", "text": block}, role="assistant"), "codex")
    assert not extract(
        codex_message({"type": "input_text", "text": "```xml\n" + block + "\n```"}), "codex"
    )
    assert not extract(
        codex_message({"type": "input_text", "text": "Install a at /hub/a/SKILL.md"}), "codex"
    )


def test_codex_explicit_function_call():
    record = {
        "type": "response_item",
        "payload": {
            "type": "function_call",
            "name": "Skill",
            "call_id": "call-a",
            "arguments": json.dumps({"skill": "a"}),
        },
    }
    assert extract(record, "codex") == [Evidence("call", name="a", event_id="call-a")]
    record["payload"]["name"] = "list_skills"
    assert extract(record, "codex") == []


def test_codex_reference_records_are_not_standalone_calls():
    for record_type in ("skill_reference", "skillReference", "skill"):
        record = {
            "type": "response_item",
            "payload": {"type": record_type, "name": "a", "path": "a/SKILL.md"},
        }
        assert extract(record, "codex") == []
    assert extract(codex_message({"type": "skill_reference", "name": "a"}), "codex") == [
        Evidence("call", name="a")
    ]
    assert extract(codex_message({"type": {"unexpected": "skill"}}), "codex") == []


def test_claude_structured_tools_return_independent_evidence():
    path = r"C:\Users\user\skills\a\SKILL.md"
    record = {
        "type": "assistant",
        "cwd": "/project",
        "message": {
            "role": "assistant",
            "content": [
                {"type": "tool_use", "id": "first", "name": "Skill", "input": {"skill": "plugin:a"}},
                {"type": "tool_use", "id": "second", "name": "Skill", "input": {"skill": "plugin:b"}},
                {"type": "tool_use", "id": "third", "name": "Read", "input": {"file_path": path}},
                {"type": "tool_use", "id": "scan", "name": "Grep", "input": {"pattern": "SKILL.md"}},
                {
                    "type": "tool_use",
                    "id": "read",
                    "name": "Read",
                    "input": {"file_path": "/hub/a/README.md"},
                },
                {"type": "text", "text": "Using plugin:b and reading SKILL.md"},
            ],
        },
    }
    assert extract(record, "claude") == [
        Evidence("call", name="plugin:a", cwd="/project", event_id="first"),
        Evidence("call", name="plugin:b", cwd="/project", event_id="second"),
        Evidence("read", path=path, cwd="/project", event_id="third"),
    ]


def test_claude_slash_command_metadata():
    record = {
        "type": "user",
        "uuid": "user-1",
        "message": {
            "role": "user",
            "content": "<command-message>plugin:a</command-message>\n<command-name>/plugin:a</command-name>\n<command-args></command-args>",
        },
    }
    assert extract(record, "claude") == [Evidence("call", name="plugin:a", event_id="user-1")]
    record["message"]["content"] = "How do I invoke /plugin:a?"
    assert extract(record, "claude") == []
    record["message"]["content"] = [
        {"type": "tool_result", "content": "<command-name>/plugin:a</command-name>"}
    ]
    assert extract(record, "claude") == []


def test_unrecognized_and_malformed_records():
    assert extract(None, "codex") == []
    assert extract({}, "codex") == []
    assert extract({"type": "event_msg", "payload": "unexpected"}, "codex") == []
    assert extract({}, "claude") == []
    assert extract(codex_command("cat a/SKILL.md"), "other") == []


def test_codex_skill_picker_user_tokens():
    text = "[$demo](/My%20Hub/demo/SKILL.md) write a sample"
    expected = [Evidence("call", "demo", "/My Hub/demo/SKILL.md")]
    assert extract(codex_message({"type": "input_text", "text": text}), "codex") == expected
    assert (
        extract({"type": "event_msg", "payload": {"type": "user_message", "message": text}}, "codex")
        == expected
    )
    for other in ("Example: " + text, text.replace("$", ""), text.replace("SKILL.md", "README.md")):
        assert not extract(codex_message({"type": "input_text", "text": other}), "codex")
