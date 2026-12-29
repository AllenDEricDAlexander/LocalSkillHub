use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::env;
use std::path::Path;
use std::process::Command;
use std::sync::LazyLock;

static MAC_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$").unwrap());
static ETHER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bether\s+([0-9a-fA-F:]{17})\b").unwrap());

const VIRTUAL_LINUX_PREFIXES: &[&str] = &["docker", "veth", "br-", "virbr", "tun", "tap", "wg"];
const VIRTUAL_MACOS_PREFIXES: &[&str] = &[
    "bridge", "utun", "awdl", "llw", "gif", "stf", "anpi", "ap", "vmenet",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetectedDevice {
    pub id: String,
    pub mac: String,
    pub macs: Vec<String>,
    pub name: String,
    pub platform: String,
}

pub fn normalize_mac(value: &str) -> Option<String> {
    let cleaned = value.trim().replace('-', ":").to_ascii_lowercase();
    if !MAC_RE.is_match(&cleaned)
        || cleaned == "00:00:00:00:00:00"
        || cleaned == "ff:ff:ff:ff:ff:ff"
    {
        return None;
    }
    Some(cleaned)
}

pub fn platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macOS"
    } else if cfg!(target_os = "windows") {
        "Windows"
    } else {
        "Linux"
    }
}

fn synthetic_mac(seed: &str) -> String {
    let digest = Sha256::digest(seed.as_bytes());
    let mut b0 = digest[0] & 0xFC;
    if b0 == 0 && digest[1..6].iter().all(|&b| b == 0) {
        b0 = 0x04;
    }
    format!(
        "{:02x}:{:02x}:{:02x}:{:02x}:{:02x}:{:02x}",
        b0, digest[1], digest[2], digest[3], digest[4], digest[5]
    )
}

fn dedupe(items: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for item in items {
        if !out.contains(&item) {
            out.push(item);
        }
    }
    out
}

pub fn parse_networksetup_ports(output: &str) -> Vec<String> {
    let mut blocks: Vec<(String, String, String)> = Vec::new();
    let mut port = String::new();
    let mut device = String::new();
    for raw_line in output.lines() {
        let line = raw_line.trim();
        if let Some(rest) = line.strip_prefix("Hardware Port:") {
            port = rest.trim().to_string();
            device.clear();
        } else if let Some(rest) = line.strip_prefix("Device:") {
            device = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("Ethernet Address:") {
            if let Some(mac) = normalize_mac(rest.trim()) {
                blocks.push((port.clone(), device.clone(), mac));
            }
            port.clear();
            device.clear();
        }
    }

    let mut physical: Vec<(u8, String)> = Vec::new();
    let mut fallback: Vec<String> = Vec::new();
    for (port_name, dev, mac) in &blocks {
        let port_l = port_name.to_ascii_lowercase();
        let dev_l = dev.to_ascii_lowercase();
        let is_bridge = port_l.contains("bridge")
            || VIRTUAL_MACOS_PREFIXES
                .iter()
                .any(|p| dev_l.starts_with(p));
        if !is_bridge && dev_l.starts_with("en") {
            let tier = if port_l.contains("wi-fi")
                || port_l.contains("wifi")
                || (dev_l == "en0" && !port_l.contains("thunderbolt"))
            {
                0
            } else if port_l.contains("ethernet") {
                1
            } else {
                2
            };
            physical.push((tier, mac.clone()));
        } else if !is_bridge {
            fallback.push(mac.clone());
        }
    }

    if !physical.is_empty() {
        physical.sort_by_key(|(tier, _)| *tier);
        let mut combined: Vec<String> = physical.into_iter().map(|(_, m)| m).collect();
        combined.extend(fallback);
        return dedupe(combined);
    }
    if !fallback.is_empty() {
        return dedupe(fallback);
    }
    dedupe(blocks.into_iter().map(|(_, _, m)| m).collect())
}

fn macos_macs() -> Vec<String> {
    for bin in ["/usr/sbin/networksetup", "networksetup"] {
        if let Ok(out) = Command::new(bin).arg("-listallhardwareports").output() {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                let macs = parse_networksetup_ports(&text);
                if !macs.is_empty() {
                    return macs;
                }
            }
        }
    }
    for bin in ["/sbin/ifconfig", "/usr/sbin/ifconfig", "ifconfig"] {
        if let Ok(out) = Command::new(bin).arg("en0").output() {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                let found: Vec<String> = ETHER_RE
                    .captures_iter(&text)
                    .filter_map(|cap| cap.get(1).and_then(|m| normalize_mac(m.as_str())))
                    .collect();
                if !found.is_empty() {
                    return dedupe(found);
                }
            }
        }
    }
    Vec::new()
}

fn linux_macs(net_root: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(net_root) else {
        return Vec::new();
    };
    let mut candidates: Vec<(u8, u8, String, String)> = Vec::new();
    for entry in entries.flatten() {
        let iface = entry.file_name().to_string_lossy().to_string();
        let iface_l = iface.to_ascii_lowercase();
        if iface_l == "lo"
            || VIRTUAL_LINUX_PREFIXES
                .iter()
                .any(|p| iface_l.starts_with(p))
        {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(entry.path().join("address")) else {
            continue;
        };
        let Some(mac) = normalize_mac(&raw) else {
            continue;
        };
        let has_device = entry.path().join("device").exists();
        let kind_rank = if iface_l.starts_with("en") || iface_l.starts_with("eth") {
            0
        } else if iface_l.starts_with("wl") {
            1
        } else {
            2
        };
        candidates.push((if has_device { 0 } else { 1 }, kind_rank, iface_l, mac));
    }
    candidates.sort();
    dedupe(candidates.into_iter().map(|(_, _, _, m)| m).collect())
}

fn windows_macs() -> Vec<String> {
    let mut cmd = Command::new("getmac");
    cmd.args(["/fo", "csv", "/nh"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let Ok(out) = cmd.output() else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut rdr = csv::ReaderBuilder::new()
        .has_headers(false)
        .from_reader(text.as_bytes());
    let mut found = Vec::new();
    for record in rdr.records().flatten() {
        if let Some(first) = record.get(0).and_then(normalize_mac) {
            found.push(first);
        }
    }
    dedupe(found)
}

pub fn detect_device(home: Option<&Path>) -> DetectedDevice {
    let plat = platform_name().to_string();
    let env_override: Vec<String> = env::var("LSH_DEVICE_MAC")
        .unwrap_or_default()
        .split(',')
        .filter_map(normalize_mac)
        .collect();
    let env_override = dedupe(env_override);
    let env_name = env::var("LSH_DEVICE_NAME")
        .unwrap_or_default()
        .trim()
        .to_string();

    if let Some(isolated) = home {
        let resolved = dunce::canonicalize(isolated).unwrap_or_else(|_| isolated.to_path_buf());
        let macs = if !env_override.is_empty() {
            env_override
        } else {
            vec![synthetic_mac(&resolved.to_string_lossy())]
        };
        let name = if !env_name.is_empty() {
            env_name
        } else {
            isolated
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| plat.clone())
        };
        return DetectedDevice {
            id: macs[0].clone(),
            mac: macs[0].clone(),
            macs,
            name,
            platform: plat,
        };
    }

    let raw_host = hostname::get()
        .ok()
        .map(|h| h.to_string_lossy().to_string())
        .unwrap_or_default();

    let mut macs = if !env_override.is_empty() {
        env_override
    } else if cfg!(target_os = "macos") {
        macos_macs()
    } else if cfg!(target_os = "windows") {
        windows_macs()
    } else {
        linux_macs(Path::new("/sys/class/net"))
    };

    if macs.is_empty() {
        let seed = if raw_host.trim().is_empty() {
            "localskillhub"
        } else {
            raw_host.trim()
        };
        macs.push(synthetic_mac(seed));
    }

    let hostname = if !env_name.is_empty() {
        env_name
    } else {
        let trimmed = raw_host
            .strip_suffix(".local")
            .unwrap_or(&raw_host)
            .trim()
            .to_string();
        if trimmed.is_empty() {
            plat.clone()
        } else {
            trimmed
        }
    };

    DetectedDevice {
        id: macs[0].clone(),
        mac: macs[0].clone(),
        macs,
        name: hostname,
        platform: plat,
    }
}
