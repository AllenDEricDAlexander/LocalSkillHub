"""Hardware MAC address detection and deterministic test device isolation."""

from __future__ import annotations

import csv
import hashlib
import os
import re
import shutil
import socket
import subprocess
import sys
import uuid
from pathlib import Path

MAC_RE = re.compile(r"^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$")
_ETHER_RE = re.compile(r"\bether\s+([0-9a-fA-F:]{17})\b")
_INVALID_MACS = {"00:00:00:00:00:00", "ff:ff:ff:ff:ff:ff"}
_VIRTUAL_LINUX_PREFIXES = ("docker", "veth", "br-", "virbr", "tun", "tap", "wg")
_VIRTUAL_MACOS_PREFIXES = ("bridge", "utun", "awdl", "llw", "gif", "stf", "anpi", "ap", "vmenet")


def normalize_mac(value: str) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip().replace("-", ":").lower()
    if not MAC_RE.fullmatch(cleaned) or cleaned in _INVALID_MACS:
        return None
    return cleaned


def platform_name() -> str:
    if sys.platform == "darwin":
        return "macOS"
    if os.name == "nt" or sys.platform == "win32":
        return "Windows"
    return "Linux"


def _synthetic_mac(seed: str) -> str:
    digest = hashlib.sha256(seed.encode("utf-8")).digest()[:6]
    b0 = digest[0] & 0xFC
    if b0 == 0 and all(b == 0 for b in digest[1:]):
        b0 = 0x04
    return ":".join(f"{b:02x}" for b in (b0, *digest[1:]))


def _dedupe(items: list[str]) -> list[str]:
    return list(dict.fromkeys(items))


def _macos_path() -> str:
    entries = os.environ.get("PATH", "").split(os.pathsep)
    return os.pathsep.join(dict.fromkeys([*filter(None, entries), "/usr/sbin", "/sbin", "/usr/bin"]))


def _parse_networksetup_ports(output: str) -> list[str]:
    blocks: list[tuple[str, str, str]] = []
    port = device = ""
    for raw_line in output.splitlines():
        line = raw_line.strip()
        if line.startswith("Hardware Port:"):
            port = line.partition(":")[2].strip()
            device = ""
        elif line.startswith("Device:"):
            device = line.partition(":")[2].strip()
        elif line.startswith("Ethernet Address:"):
            mac = normalize_mac(line.partition(":")[2].strip())
            if mac:
                blocks.append((port, device, mac))
            port = device = ""

    physical: list[tuple[int, str]] = []
    fallback: list[str] = []
    for port_name, dev, mac in blocks:
        port_l = port_name.lower()
        dev_l = dev.lower()
        is_bridge = "bridge" in port_l or dev_l.startswith(_VIRTUAL_MACOS_PREFIXES)
        if not is_bridge and dev_l.startswith("en"):
            if "wi-fi" in port_l or "wifi" in port_l or (dev_l == "en0" and "thunderbolt" not in port_l):
                tier = 0
            elif "ethernet" in port_l:
                tier = 1
            else:
                tier = 2
            physical.append((tier, mac))
        elif not is_bridge:
            fallback.append(mac)

    if physical:
        physical.sort(key=lambda item: item[0])
        return _dedupe([mac for _, mac in physical] + fallback)
    if fallback:
        return _dedupe(fallback)
    return _dedupe([mac for _, _, mac in blocks])


def _macos_macs() -> list[str]:
    search_path = _macos_path()
    networksetup = shutil.which("networksetup", path=search_path)
    if networksetup:
        try:
            proc = subprocess.run(
                [networksetup, "-listallhardwareports"],
                capture_output=True,
                text=True,
                timeout=2,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout:
                macs = _parse_networksetup_ports(proc.stdout)
                if macs:
                    return macs
        except (OSError, subprocess.SubprocessError):
            pass

    ifconfig = shutil.which("ifconfig", path=search_path)
    if ifconfig:
        try:
            proc = subprocess.run(
                [ifconfig, "en0"],
                capture_output=True,
                text=True,
                timeout=2,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout:
                found = [
                    mac
                    for match in _ETHER_RE.finditer(proc.stdout)
                    if (mac := normalize_mac(match.group(1)))
                ]
                if found:
                    return _dedupe(found)
        except (OSError, subprocess.SubprocessError):
            pass
    return []


def _linux_macs(net_root: Path = Path("/sys/class/net")) -> list[str]:
    if not net_root.is_dir():
        return []
    candidates: list[tuple[int, int, str, str]] = []
    try:
        entries = list(net_root.iterdir())
    except OSError:
        return []
    for entry in entries:
        iface = entry.name
        iface_l = iface.lower()
        if iface_l == "lo" or iface_l.startswith(_VIRTUAL_LINUX_PREFIXES):
            continue
        try:
            raw = (entry / "address").read_text(encoding="utf-8")
        except OSError:
            continue
        mac = normalize_mac(raw)
        if not mac:
            continue
        has_device = (entry / "device").exists()
        kind_rank = 0 if iface_l.startswith(("en", "eth")) else 1 if iface_l.startswith("wl") else 2
        candidates.append((0 if has_device else 1, kind_rank, iface_l, mac))
    candidates.sort(key=lambda item: (item[0], item[1], item[2]))
    return _dedupe([mac for _, _, _, mac in candidates])


def _windows_macs() -> list[str]:
    executable = shutil.which("getmac")
    if not executable:
        return []
    try:
        proc = subprocess.run(
            [executable, "/fo", "csv", "/nh"],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if proc.returncode != 0 or not proc.stdout:
        return []
    found: list[str] = []
    for row in csv.reader(proc.stdout.splitlines()):
        if row and (mac := normalize_mac(row[0])):
            found.append(mac)
    return _dedupe(found)


def _uuid_mac() -> list[str]:
    node = uuid.getnode()
    formatted = ":".join(f"{(node >> shift) & 0xFF:02x}" for shift in range(40, -1, -8))
    mac = normalize_mac(formatted)
    if mac:
        return [mac]
    return [_synthetic_mac(socket.gethostname() or "localskillhub")]


def detect_device(home: Path | None = None) -> dict:
    plat = platform_name()
    env_override = _dedupe(
        [
            mac
            for part in os.environ.get("LSH_DEVICE_MAC", "").split(",")
            if (mac := normalize_mac(part))
        ]
    )
    env_name = os.environ.get("LSH_DEVICE_NAME", "").strip()

    if home is not None:
        macs = env_override or [_synthetic_mac(str(home.resolve()))]
        name = env_name or home.name or plat
        return {
            "id": macs[0],
            "mac": macs[0],
            "macs": macs,
            "name": name,
            "platform": plat,
        }

    if env_override:
        macs = env_override
    elif sys.platform == "darwin":
        macs = _macos_macs() or _uuid_mac()
    elif os.name == "nt" or sys.platform == "win32":
        macs = _windows_macs() or _uuid_mac()
    else:
        macs = _linux_macs() or _uuid_mac()

    try:
        raw_host = socket.gethostname()
    except OSError:
        raw_host = ""
    hostname = env_name or raw_host.removesuffix(".local").strip() or plat
    return {
        "id": macs[0],
        "mac": macs[0],
        "macs": macs,
        "name": hostname,
        "platform": plat,
    }
