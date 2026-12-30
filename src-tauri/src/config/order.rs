use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

use crate::catalog::{self, Asset, is_link};
use crate::config::tool_profiles::{TOOLS, is_valid_tool};
use crate::config::write_toml_table;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GlobalOrder {
    /// Complete ordered list of all 15 tool IDs.
    pub tools: Vec<String>,
    /// Tool IDs hidden from toolbars, side rails, and quick assignment pills across the app.
    #[serde(default)]
    pub hidden_tools: Vec<String>,
    /// Custom ordered resource group keys (`github:...`, `local-group:...`, `category:...`, etc.).
    pub groups: Vec<String>,
    /// Custom ordered `skill/<slug>` and `subagent/<slug>` IDs.
    pub assets: Vec<String>,
    /// Custom ordered MCP server slugs.
    pub mcp: Vec<String>,
    /// Custom ordered Plugin slugs.
    pub plugins: Vec<String>,
    /// Whether any custom order or hidden tool list is currently persisted.
    pub customized: bool,
}

impl Default for GlobalOrder {
    fn default() -> Self {
        Self {
            tools: default_tools_vec(),
            hidden_tools: Vec::new(),
            groups: Vec::new(),
            assets: Vec::new(),
            mcp: Vec::new(),
            plugins: Vec::new(),
            customized: false,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OrderSaveInput {
    #[serde(default)]
    pub tools: Option<Vec<String>>,
    #[serde(default)]
    pub hidden_tools: Option<Vec<String>>,
    #[serde(default)]
    pub groups: Option<Vec<String>>,
    #[serde(default)]
    pub assets: Option<Vec<String>>,
    #[serde(default)]
    pub mcp: Option<Vec<String>>,
    #[serde(default)]
    pub plugins: Option<Vec<String>>,
    /// Optional reset target: "all" | "tools" | "hidden_tools" | "groups" | "assets" | "mcp" | "plugins"
    #[serde(default)]
    pub reset: Option<String>,
}

pub fn default_tools_vec() -> Vec<String> {
    TOOLS.iter().map(|t| (*t).to_string()).collect()
}

pub fn normalize_tools_order(raw: &[String]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(TOOLS.len());
    for item in raw {
        let t = item.trim();
        if is_valid_tool(t) && seen.insert(t.to_string()) {
            out.push(t.to_string());
        }
    }
    for default_tool in TOOLS {
        if seen.insert(default_tool.to_string()) {
            out.push(default_tool.to_string());
        }
    }
    out
}

pub fn normalize_hidden_tools(raw: &[String]) -> Result<Vec<String>, String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for item in raw {
        let t = item.trim();
        if is_valid_tool(t) && seen.insert(t.to_string()) {
            out.push(t.to_string());
        }
    }
    if out.len() >= TOOLS.len() {
        return Err("请至少保留 1 个可见工具，不能隐藏全部工具".into());
    }
    Ok(out)
}

fn clean_unique_list(raw: &[String], max_len: usize) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for item in raw {
        let s = item.trim();
        if s.is_empty()
            || s.chars().count() > max_len
            || s.chars().any(|c| c.is_control())
        {
            continue;
        }
        if seen.insert(s.to_string()) {
            out.push(s.to_string());
        }
    }
    out
}

pub fn order_file(root: &Path) -> Result<PathBuf, String> {
    catalog::repo_path(root, &["targets", "order.toml"])
}

pub fn read_order(root: &Path) -> Result<GlobalOrder, String> {
    let file = order_file(root)?;
    if !file.exists() {
        return Ok(GlobalOrder::default());
    }
    if is_link(&file) || !file.is_file() {
        return Err("targets/order.toml 不能是符号链接或目录".into());
    }
    let raw = fs::read_to_string(&file).map_err(|e| e.to_string())?;
    if raw.trim().is_empty() {
        return Ok(GlobalOrder::default());
    }
    let val: toml::Value =
        toml::from_str(&raw).map_err(|e| format!("targets/order.toml 格式无效：{e}"))?;
    let tbl = val
        .as_table()
        .ok_or_else(|| "targets/order.toml 格式无效".to_string())?;

    let read_arr = |key: &str| -> Vec<String> {
        tbl.get(key)
            .and_then(toml::Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default()
    };

    let raw_tools = read_arr("tools");
    let tools = normalize_tools_order(&raw_tools);
    let hidden_tools = normalize_hidden_tools(&read_arr("hidden_tools")).unwrap_or_default();
    let groups = clean_unique_list(&read_arr("groups"), 260);
    let assets = clean_unique_list(&read_arr("assets"), 160);
    let mcp = clean_unique_list(&read_arr("mcp"), 80);
    let plugins = clean_unique_list(&read_arr("plugins"), 80);

    let customized = tools != default_tools_vec()
        || !hidden_tools.is_empty()
        || !groups.is_empty()
        || !assets.is_empty()
        || !mcp.is_empty()
        || !plugins.is_empty();

    Ok(GlobalOrder {
        tools,
        hidden_tools,
        groups,
        assets,
        mcp,
        plugins,
        customized,
    })
}

pub fn save_order(root: &Path, input: OrderSaveInput) -> Result<GlobalOrder, String> {
    let file = order_file(root)?;
    let mut current = read_order(root).unwrap_or_default();

    if let Some(ref rst) = input.reset {
        match rst.trim() {
            "all" => {
                if file.is_file() {
                    fs::remove_file(&file).map_err(|e| e.to_string())?;
                }
                return Ok(GlobalOrder::default());
            }
            "tools" => current.tools = default_tools_vec(),
            "hidden_tools" => current.hidden_tools.clear(),
            "groups" => current.groups.clear(),
            "assets" => current.assets.clear(),
            "mcp" => current.mcp.clear(),
            "plugins" => current.plugins.clear(),
            other => return Err(format!("未知的重置范围：{other}")),
        }
    }

    if let Some(ref t) = input.tools {
        current.tools = normalize_tools_order(t);
    }
    if let Some(ref h) = input.hidden_tools {
        current.hidden_tools = normalize_hidden_tools(h)?;
    }
    if let Some(ref g) = input.groups {
        current.groups = clean_unique_list(g, 260);
    }
    if let Some(ref a) = input.assets {
        current.assets = clean_unique_list(a, 160);
    }
    if let Some(ref m) = input.mcp {
        current.mcp = clean_unique_list(m, 80);
    }
    if let Some(ref p) = input.plugins {
        current.plugins = clean_unique_list(p, 80);
    }

    let default_tools = default_tools_vec();
    current.customized = current.tools != default_tools
        || !current.hidden_tools.is_empty()
        || !current.groups.is_empty()
        || !current.assets.is_empty()
        || !current.mcp.is_empty()
        || !current.plugins.is_empty();

    if !current.customized {
        if file.is_file() {
            fs::remove_file(&file).map_err(|e| e.to_string())?;
        }
        return Ok(GlobalOrder::default());
    }

    let mut tbl = toml::map::Map::new();
    if current.tools != default_tools {
        tbl.insert(
            "tools".into(),
            toml::Value::Array(current.tools.iter().cloned().map(toml::Value::String).collect()),
        );
    }
    if !current.hidden_tools.is_empty() {
        tbl.insert(
            "hidden_tools".into(),
            toml::Value::Array(
                current
                    .hidden_tools
                    .iter()
                    .cloned()
                    .map(toml::Value::String)
                    .collect(),
            ),
        );
    }
    if !current.groups.is_empty() {
        tbl.insert(
            "groups".into(),
            toml::Value::Array(current.groups.iter().cloned().map(toml::Value::String).collect()),
        );
    }
    if !current.assets.is_empty() {
        tbl.insert(
            "assets".into(),
            toml::Value::Array(current.assets.iter().cloned().map(toml::Value::String).collect()),
        );
    }
    if !current.mcp.is_empty() {
        tbl.insert(
            "mcp".into(),
            toml::Value::Array(current.mcp.iter().cloned().map(toml::Value::String).collect()),
        );
    }
    if !current.plugins.is_empty() {
        tbl.insert(
            "plugins".into(),
            toml::Value::Array(current.plugins.iter().cloned().map(toml::Value::String).collect()),
        );
    }

    write_toml_table(&file, &tbl)?;
    Ok(current)
}

impl GlobalOrder {
    pub fn sort_assets(&self, assets: &mut [Asset]) {
        if self.assets.is_empty() {
            return;
        }
        let rank: HashMap<&str, usize> = self
            .assets
            .iter()
            .enumerate()
            .map(|(i, id)| (id.as_str(), i))
            .collect();
        assets.sort_by(|a, b| {
            let ra = rank.get(a.id.as_str()).copied().unwrap_or(usize::MAX);
            let rb = rank.get(b.id.as_str()).copied().unwrap_or(usize::MAX);
            ra.cmp(&rb)
                .then_with(|| a.kind.cmp(&b.kind))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                .then_with(|| a.slug.cmp(&b.slug))
        });
    }

    pub fn sort_by_slug<T, F>(&self, items: &mut [T], order_list: &[String], slug_fn: F)
    where
        F: Fn(&T) -> &str,
    {
        if order_list.is_empty() {
            return;
        }
        let rank: HashMap<&str, usize> = order_list
            .iter()
            .enumerate()
            .map(|(i, s)| (s.as_str(), i))
            .collect();
        items.sort_by(|a, b| {
            let sa = slug_fn(a);
            let sb = slug_fn(b);
            let ra = rank.get(sa).copied().unwrap_or(usize::MAX);
            let rb = rank.get(sb).copied().unwrap_or(usize::MAX);
            ra.cmp(&rb).then_with(|| sa.cmp(sb))
        });
    }
}
