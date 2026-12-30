pub mod lock;

#[cfg(test)]
mod tests;

use rusqlite::Connection;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::bundle;
use crate::catalog::{self, Asset, NewBatchItem};
use crate::config::device_id;
use crate::config::tool_profiles::{default_project_dir, expand_tilde, is_valid_tool, TOOLS};
use crate::config::{self, Config};
use crate::distribution as links;
use crate::mcp;
use crate::plugins;
use crate::prompts;
use crate::sync as git_sync;
use crate::upstream;
use crate::upstream::fetch as upstream_fetch;
use crate::usage;
use self::lock::WorkspaceLock;

pub const ALL_OPERATIONS: &[&str] = &[
    "apply",
    "asset_create_batch",
    "asset_detail",
    "asset_labels",
    "asset_remove",
    "asset_save",
    "assign",
    "bundle_export",
    "bundle_import",
    "bundle_preview",
    "device_remove",
    "device_save",
    "device_scan_projects",
    "git_fetch",
    "git_publish",
    "git_pull",
    "git_status",
    "history",
    "hooks_bind",
    "hooks_clear_events",
    "hooks_settings",
    "hooks_status",
    "hooks_unbind",
    "hooks_unbind_all",
    "import_asset",
    "mcp_assign",
    "mcp_import",
    "mcp_remove",
    "mcp_save",
    "mcp_scan",
    "mcp_status",
    "mcp_sync",
    "order_save",
    "order_status",
    "plugin_assign",
    "plugin_create",
    "plugin_import",
    "plugin_remove",
    "plugin_scan",
    "plugin_sync",
    "plugins_status",
    "project_create",
    "project_edit",
    "project_remove",
    "prompt_import",
    "prompt_remove",
    "prompt_save",
    "prompt_sync",
    "prompts_status",
    "resource_group",
    "rollback",
    "scan",
    "settings",
    "tag_create",
    "tag_delete",
    "tag_rename",
    "tag_set_assets",
    "upstream_apply",
    "upstream_batch",
    "upstream_bind",
    "upstream_check",
    "upstream_discard",
    "upstream_preview",
    "usage",
    "workspace",
];

pub const READ_ONLY_OPERATIONS: &[&str] = &[
    "asset_detail",
    "bundle_preview",
    "git_status",
    "history",
    "hooks_status",
    "mcp_scan",
    "mcp_status",
    "order_status",
    "plugin_scan",
    "plugins_status",
    "prompts_status",
    "scan",
    "upstream_check",
    "upstream_preview",
    "usage",
    "workspace",
];

#[derive(Clone)]
pub struct Hub {
    pub root: PathBuf,
    pub config: Config,
    pub lock: Arc<WorkspaceLock>,
}

impl Hub {
    pub fn new(root: &Path, home: Option<PathBuf>) -> Self {
        let resolved = dunce::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let config = Config::new(&resolved, home);
        let lock = WorkspaceLock::for_root(&resolved);
        Self {
            root: resolved,
            config,
            lock,
        }
    }

    pub fn open_database(&self) -> Result<Connection, String> {
        self.config.ensure_safe()?;
        if !self.config.local.exists() {
            fs::create_dir_all(&self.config.local).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&self.config.local, fs::Permissions::from_mode(0o700));
            }
        }
        Connection::open(self.config.local.join("state.sqlite")).map_err(|e| e.to_string())
    }

    pub fn workspace(&self) -> Result<Value, String> {
        let _guard = self.lock.acquire()?;
        let (mut assets, mut issues) = catalog::inventory(&self.root)?;
        let order = match self.config.order() {
            Ok(o) => o,
            Err(e) => {
                issues.push(e);
                config::order::GlobalOrder::default()
            }
        };
        order.sort_assets(&mut assets);
        let tags = match catalog::list_tags(&self.root, Some(&assets)) {
            Ok(t) => t,
            Err(e) => {
                issues.push(format!("tags.toml: {e}"));
                let mut set: BTreeSet<String> = assets
                    .iter()
                    .flat_map(|a| a.tags.iter().cloned())
                    .collect();
                let mut list: Vec<String> = std::mem::take(&mut set).into_iter().collect();
                list.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| a.cmp(b)));
                list
            }
        };
        let targets = self.config.targets(false, Some(&assets))?;
        let homes = self.config.homes()?;
        let project_dirs = self.config.project_dirs()?;
        let devices = self.config.devices()?;
        let current_device = devices.first().cloned();
        let db = self.open_database()?;
        let rows = links::plan(&db, &self.root, &targets, &assets, &homes, Some(&project_dirs))?;
        let rev = links::plan_revision(&rows);

        let mut homes_json = BTreeMap::new();
        let mut defaults_json = BTreeMap::new();
        let mut default_pdirs = BTreeMap::new();
        for tool in TOOLS {
            homes_json.insert(
                tool.to_string(),
                homes
                    .get(tool)
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_default(),
            );
            defaults_json.insert(
                tool.to_string(),
                self.config
                    .defaults
                    .get(tool)
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_default(),
            );
            default_pdirs.insert(tool.to_string(), default_project_dir(tool).to_string());
        }

        let platform = current_device
            .as_ref()
            .map(|d| d.platform.clone())
            .unwrap_or_else(|| device_id::platform_name().to_string());

        Ok(json!({
            "root": self.root.to_string_lossy(),
            "platform": platform,
            "current_device": current_device,
            "devices": devices,
            "homes": homes_json,
            "defaults": defaults_json,
            "project_dirs": project_dirs,
            "default_project_dirs": default_pdirs,
            "order": order,
            "targets": targets,
            "assets": assets,
            "tags": tags,
            "issues": issues,
            "plan": rows,
            "revision": rev,
        }))
    }

    pub fn apply(&self, revision: &str, keys: &[String]) -> Result<Value, String> {
        let _guard = self.lock.acquire()?;
        let (assets, _) = catalog::inventory(&self.root)?;
        let targets = self.config.targets(false, Some(&assets))?;
        let homes = self.config.homes()?;
        let project_dirs = self.config.project_dirs()?;
        let db = self.open_database()?;
        links::apply(
            &db,
            &self.root,
            &targets,
            &assets,
            &homes,
            revision,
            keys,
            Some(&project_dirs),
        )
    }

    pub fn snapshot(&self, output: &Path, commit: &str) -> Result<(), String> {
        let abs = catalog::absolute_path(output);
        if abs.extension().and_then(|s| s.to_str()) != Some("sqlite") {
            return Err("快照路径必须为独立的 .sqlite 文件".into());
        }
        let resolved_out = dunce::canonicalize(&abs).unwrap_or_else(|_| abs.clone());
        if resolved_out == self.config.local.join("state.sqlite")
            || resolved_out == self.config.local.join("usage.sqlite")
        {
            return Err("快照路径必须为独立的 .sqlite 文件".into());
        }
        let _guard = self.lock.acquire_snapshot()?;
        let (assets, _) = catalog::inventory(&self.root)?;
        let targets = self.config.targets(true, Some(&assets))?;
        catalog::export_snapshot(&self.root, &targets, &abs, commit)
    }
}

#[derive(Clone)]
pub struct Operations {
    pub hub: Hub,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyReq {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UsageReq {
    #[serde(default)]
    refresh: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HookToolReq {
    tool: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HookSettingsReq {
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    scan_logs: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SourceReq {
    path: String,
    kind: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ImportAssetReq {
    path: String,
    kind: String,
    slug: String,
    #[serde(default = "default_category")]
    category: String,
    #[serde(default)]
    tags: Vec<String>,
    summary: Option<String>,
    #[serde(default)]
    group: String,
}

fn default_category() -> String {
    "未分类".into()
}

fn default_kind_skill() -> String {
    "skill".into()
}

fn default_channel() -> String {
    "default".into()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewAssetReq {
    kind: String,
    slug: String,
    #[serde(default = "default_category")]
    category: String,
    #[serde(default)]
    tags: Vec<String>,
    summary: Option<String>,
    content: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AssetSaveReq {
    kind: String,
    slug: String,
    #[serde(default = "default_category")]
    category: String,
    #[serde(default)]
    tags: Vec<String>,
    summary: Option<String>,
    content: String,
    updated_at: Option<String>,
    #[serde(default)]
    group: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BatchCreateReq {
    #[serde(default)]
    group: String,
    items: Vec<NewAssetReq>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AssetRefReq {
    asset_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MetadataReq {
    asset_id: String,
    category: String,
    tags: Vec<String>,
    summary: String,
    updated_at: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TagCreateReq {
    name: String,
    #[serde(default)]
    asset_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TagRenameReq {
    old_name: String,
    new_name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TagDeleteReq {
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TagSetAssetsReq {
    name: String,
    asset_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResourceVersionReq {
    id: String,
    updated_at: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResourceGroupReq {
    assets: Vec<ResourceVersionReq>,
    action: String,
    group: String,
    repo: Option<String>,
    #[serde(rename = "ref")]
    git_ref: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProjectReq {
    id: String,
    name: String,
    path: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TargetRefReq {
    key: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApplyReq {
    revision: String,
    keys: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RollbackReq {
    event_id: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PublishReq {
    message: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TokenReq {
    token: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CoordinateReq {
    provider: String,
    #[serde(default = "default_kind_skill")]
    kind: String,
    repo: String,
    #[serde(default, rename = "ref")]
    git_ref: String,
    #[serde(default = "default_channel")]
    channel: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewReq {
    provider: String,
    #[serde(default = "default_kind_skill")]
    kind: String,
    repo: String,
    #[serde(default, rename = "ref")]
    git_ref: String,
    #[serde(default = "default_channel")]
    channel: String,
    #[serde(default)]
    registered_only: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpstreamApplyReq {
    token: String,
    keys: Vec<String>,
    #[serde(default)]
    allow_modified: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpstreamBindReq {
    provider: String,
    #[serde(default = "default_kind_skill")]
    kind: String,
    repo: String,
    #[serde(default, rename = "ref")]
    git_ref: String,
    #[serde(default = "default_channel")]
    channel: String,
    asset_id: String,
    path: String,
    updated_at: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BatchUpstreamReq {
    provider: String,
    repo: String,
    #[serde(default, rename = "ref")]
    git_ref: String,
    channels: Vec<String>,
    asset_ids: Option<Vec<String>>,
    apply: bool,
    #[serde(default = "default_kind_skill")]
    kind: String,
}

fn default_page_size() -> usize {
    20
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HistoryQueryReq {
    page: Option<usize>,
    #[serde(default = "default_page_size")]
    page_size: usize,
    #[serde(default)]
    target_id: String,
    #[serde(default)]
    tool: String,
    #[serde(default)]
    action: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    query: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeviceSaveReq {
    device_id: Option<String>,
    name: Option<String>,
    projects: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeviceRemoveReq {
    device_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeviceScanReq {
    parent_dir: String,
}

fn default_target_global() -> String {
    "global".into()
}

fn default_true_val() -> bool {
    true
}

fn default_merge_mode() -> String {
    "merge".into()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScopedTargetReq {
    #[serde(default = "default_target_global")]
    target_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PromptSaveReq {
    #[serde(default = "default_target_global")]
    target_id: String,
    tool: String,
    content: String,
    #[serde(default = "default_true_val")]
    sync_to_disk: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PromptImportReq {
    #[serde(default = "default_target_global")]
    target_id: String,
    #[serde(default)]
    tool: Option<String>,
    #[serde(default)]
    overwrite: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PromptSyncReq {
    #[serde(default = "default_target_global")]
    target_id: String,
    #[serde(default)]
    tool: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PromptRemoveReq {
    #[serde(default = "default_target_global")]
    target_id: String,
    tool: String,
    #[serde(default)]
    remove_disk: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SlugReq {
    slug: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct McpImportReq {
    #[serde(default = "default_target_global")]
    target_id: String,
    items: Vec<mcp::McpImportSelection>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ToolSlugAssignReq {
    #[serde(default = "default_target_global")]
    target_id: String,
    tool: String,
    slugs: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct McpSyncReq {
    #[serde(default = "default_target_global")]
    target_id: String,
    #[serde(default)]
    tool: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PluginScanReq {
    #[serde(default = "default_target_global")]
    target_id: String,
    #[serde(default)]
    path: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PluginImportReq {
    path: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    source_tool: Option<String>,
    #[serde(default)]
    assign_target: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PluginCreateReq {
    slug: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    format: String,
    #[serde(default)]
    tags: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PluginSyncReq {
    #[serde(default = "default_target_global")]
    target_id: String,
    #[serde(default)]
    tool: Option<String>,
    #[serde(default)]
    allow_adopt: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BundleExportReq {
    path: String,
    #[serde(default)]
    include_secrets: bool,
    #[serde(default = "default_true_val")]
    include_devices: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BundlePreviewReq {
    path: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BundleImportReq {
    path: String,
    #[serde(default = "default_merge_mode")]
    mode: String,
    #[serde(default)]
    overwrite_conflicts: bool,
    #[serde(default = "default_true_val")]
    import_secrets: bool,
}

fn parse_req<T: DeserializeOwned>(data: Value) -> Result<T, String> {
    if !data.is_object() {
        return Err("请求参数必须为对象".into());
    }
    serde_json::from_value(data).map_err(|e| format!("请求参数无效：{e}"))
}

fn check_source_path(raw: &str, home: &Path) -> Result<PathBuf, String> {
    let source = expand_tilde(raw.trim(), home);
    if !source.is_absolute()
        || catalog::has_parent_dir_component(&source)
        || source.parent().is_none()
    {
        return Err("请指定完整的资源路径".into());
    }
    Ok(source)
}

impl Operations {
    pub fn new(root: &Path, home: Option<PathBuf>) -> Self {
        Self {
            hub: Hub::new(root, home),
        }
    }

    pub fn auto_apply_safe(&self) -> Result<Value, String> {
        let _guard = self.hub.lock.acquire()?;
        let ws = self.hub.workspace()?;
        let rev = ws["revision"].as_str().unwrap_or("").to_string();
        let rows: Vec<links::LinkRow> =
            serde_json::from_value(ws["plan"].clone()).unwrap_or_default();
        let safe_keys: Vec<String> = rows
            .into_iter()
            .filter(|r| matches!(r.action.as_str(), "create" | "relink" | "remove"))
            .map(|r| r.key)
            .collect();
        if safe_keys.is_empty() {
            return Ok(json!({ "applied": 0, "failed": 0, "errors": [] }));
        }
        self.hub.apply(&rev, &safe_keys)
    }

    pub fn dispatch(&self, operation: &str, data: Value) -> Result<Value, String> {
        if !ALL_OPERATIONS.contains(&operation) {
            return Err("未知的本地操作".into());
        }
        if !data.is_object() {
            return Err("请求参数必须为对象".into());
        }

        match operation {
            "workspace" => {
                let _: EmptyReq = parse_req(data)?;
                self.hub.workspace()
            }
            "usage" => {
                let req: UsageReq = parse_req(data)?;
                usage::report(&self.hub, req.refresh)
            }
            "hooks_status" => {
                let _: EmptyReq = parse_req(data)?;
                usage::hooks::status(&self.hub)
            }
            "hooks_bind" => {
                let req: HookToolReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                usage::hooks::bind_tool(&self.hub, &req.tool)
            }
            "hooks_unbind" => {
                let req: HookToolReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                usage::hooks::unbind_tool(&self.hub, &req.tool)
            }
            "hooks_unbind_all" => {
                let _: EmptyReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                usage::hooks::unbind_all(&self.hub)
            }
            "hooks_settings" => {
                let req: HookSettingsReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                usage::hooks::save_prefs(&self.hub, req.enabled, req.scan_logs)?;
                usage::hooks::status(&self.hub)
            }
            "hooks_clear_events" => {
                let _: EmptyReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                usage::hooks::clear_events(&self.hub)
            }
            "order_status" => {
                let _: EmptyReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                let ord = self.hub.config.order()?;
                serde_json::to_value(ord).map_err(|e| e.to_string())
            }
            "order_save" => {
                let req: config::order::OrderSaveInput = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                let ord = self.hub.config.save_order(req)?;
                serde_json::to_value(ord).map_err(|e| e.to_string())
            }
            "prompts_status" => {
                let req: ScopedTargetReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                prompts::status(&self.hub, &req.target_id)
            }
            "prompt_save" => {
                let req: PromptSaveReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                prompts::save(
                    &self.hub,
                    &req.target_id,
                    &req.tool,
                    &req.content,
                    req.sync_to_disk,
                )
            }
            "prompt_import" => {
                let req: PromptImportReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                prompts::import_from_disk(
                    &self.hub,
                    &req.target_id,
                    req.tool.as_deref(),
                    req.overwrite,
                )
            }
            "prompt_sync" => {
                let req: PromptSyncReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                prompts::sync_to_disk(&self.hub, &req.target_id, req.tool.as_deref())
            }
            "prompt_remove" => {
                let req: PromptRemoveReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                prompts::remove(&self.hub, &req.target_id, &req.tool, req.remove_disk)
            }
            "mcp_status" => {
                let req: ScopedTargetReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                mcp::status(&self.hub, &req.target_id)
            }
            "mcp_scan" => {
                let req: ScopedTargetReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                mcp::scan_local(&self.hub, &req.target_id)
            }
            "mcp_import" => {
                let req: McpImportReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                mcp::import_local(&self.hub, &req.target_id, &req.items)
            }
            "mcp_save" => {
                let req: mcp::McpSaveInput = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                mcp::save_server(&self.hub, req)
            }
            "mcp_remove" => {
                let req: SlugReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                mcp::remove_server(&self.hub, &req.slug)
            }
            "mcp_assign" => {
                let req: ToolSlugAssignReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                mcp::assign(&self.hub, &req.target_id, &req.tool, &req.slugs)
            }
            "mcp_sync" => {
                let req: McpSyncReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                mcp::sync(&self.hub, &req.target_id, req.tool.as_deref())
            }
            "plugins_status" => {
                let req: ScopedTargetReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                plugins::status(&self.hub, &req.target_id)
            }
            "plugin_scan" => {
                let req: PluginScanReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                let custom = match req.path {
                    Some(ref p) if !p.trim().is_empty() => {
                        Some(check_source_path(p, &self.hub.config.home)?.to_string_lossy().to_string())
                    }
                    _ => None,
                };
                plugins::scan_local(&self.hub, &req.target_id, custom.as_deref())
            }
            "plugin_import" => {
                let req: PluginImportReq = parse_req(data)?;
                let p = check_source_path(&req.path, &self.hub.config.home)?;
                let _guard = self.hub.lock.acquire()?;
                plugins::import_plugin(
                    &self.hub,
                    &p.to_string_lossy(),
                    req.name.as_deref(),
                    req.slug.as_deref(),
                    req.description.as_deref(),
                    &req.tags,
                    req.source_tool.as_deref(),
                    req.assign_target.as_deref(),
                )
            }
            "plugin_create" => {
                let req: PluginCreateReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                plugins::create_plugin(
                    &self.hub,
                    &req.slug,
                    &req.name,
                    &req.description,
                    &req.format,
                    &req.tags,
                )
            }
            "plugin_remove" => {
                let req: SlugReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                plugins::remove_plugin(&self.hub, &req.slug)
            }
            "plugin_assign" => {
                let req: ToolSlugAssignReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                plugins::assign(&self.hub, &req.target_id, &req.tool, &req.slugs)
            }
            "plugin_sync" => {
                let req: PluginSyncReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                plugins::sync(
                    &self.hub,
                    &req.target_id,
                    req.tool.as_deref(),
                    req.allow_adopt,
                )
            }
            "bundle_export" => {
                let req: BundleExportReq = parse_req(data)?;
                let p = check_source_path(&req.path, &self.hub.config.home)?;
                let _guard = self.hub.lock.acquire()?;
                bundle::export_bundle(&self.hub, &p, req.include_secrets, req.include_devices)
            }
            "bundle_preview" => {
                let req: BundlePreviewReq = parse_req(data)?;
                let p = check_source_path(&req.path, &self.hub.config.home)?;
                let _guard = self.hub.lock.acquire()?;
                bundle::preview_bundle(Some(&self.hub), &p)
            }
            "bundle_import" => {
                let req: BundleImportReq = parse_req(data)?;
                let p = check_source_path(&req.path, &self.hub.config.home)?;
                let _guard = self.hub.lock.acquire()?;
                bundle::import_bundle(
                    &self.hub,
                    &p,
                    &req.mode,
                    req.overwrite_conflicts,
                    req.import_secrets,
                )
            }
            "scan" => {
                let req: SourceReq = parse_req(data)?;
                let p = check_source_path(&req.path, &self.hub.config.home)?;
                let rows = catalog::scan(&p, &req.kind)?;
                serde_json::to_value(rows).map_err(|e| e.to_string())
            }
            "import_asset" => {
                let req: ImportAssetReq = parse_req(data)?;
                let p = check_source_path(&req.path, &self.hub.config.home)?;
                let _guard = self.hub.lock.acquire()?;
                let asset = catalog::import_asset(
                    &self.hub.root,
                    &p,
                    &req.kind,
                    &req.slug,
                    &req.category,
                    &req.tags,
                    req.summary.as_deref(),
                    &req.group,
                )?;
                serde_json::to_value(asset).map_err(|e| e.to_string())
            }
            "asset_detail" => {
                let req: AssetRefReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                let det = catalog::detail(&self.hub.root, &req.asset_id)?;
                serde_json::to_value(det).map_err(|e| e.to_string())
            }
            "asset_save" => {
                let req: AssetSaveReq = parse_req(data)?;
                if req.content.is_empty() {
                    return Err("请求参数无效：content 不能为空".into());
                }
                let _guard = self.hub.lock.acquire()?;
                if let Some(ref expected_ver) = req.updated_at {
                    let old = catalog::detail(
                        &self.hub.root,
                        &format!("{}/{}", req.kind, req.slug),
                    )?;
                    if &old.asset.updated_at != expected_ver {
                        return Err("资源已变更，请重新打开后编辑".into());
                    }
                }
                let asset = catalog::save(
                    &self.hub.root,
                    &req.kind,
                    &req.slug,
                    &req.content,
                    &req.category,
                    &req.tags,
                    req.updated_at.is_none(),
                    req.summary.as_deref(),
                    &req.group,
                )?;
                serde_json::to_value(asset).map_err(|e| e.to_string())
            }
            "asset_create_batch" => {
                let req: BatchCreateReq = parse_req(data)?;
                if req.items.is_empty() {
                    return Err("请求参数无效：items 不能为空".into());
                }
                let items: Vec<NewBatchItem> = req
                    .items
                    .into_iter()
                    .map(|i| NewBatchItem {
                        kind: i.kind,
                        slug: i.slug,
                        category: i.category,
                        tags: i.tags,
                        summary: i.summary,
                        content: i.content,
                    })
                    .collect();
                let _guard = self.hub.lock.acquire()?;
                let assets = catalog::create_batch(&self.hub.root, &req.group, &items)?;
                Ok(json!({ "assets": assets }))
            }
            "asset_labels" => {
                let req: MetadataReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                let asset = catalog::update_metadata(
                    &self.hub.root,
                    &req.asset_id,
                    &req.category,
                    &req.tags,
                    &req.summary,
                    &req.updated_at,
                )?;
                serde_json::to_value(asset).map_err(|e| e.to_string())
            }
            "asset_remove" => {
                let req: AssetRefReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                let targets = self.hub.config.targets(false, None)?;
                if targets
                    .iter()
                    .any(|t| t.assignments.values().any(|ids| ids.contains(&req.asset_id)))
                {
                    return Err("资源仍被分配，请先取消分配并移除链接".into());
                }
                let db = self.hub.open_database()?;
                if links::is_linked(&db, &req.asset_id)? {
                    return Err("请先在全局分配或项目管理中同步移除受管链接".into());
                }
                catalog::remove(&self.hub.root, &req.asset_id)?;
                Ok(json!({ "removed": req.asset_id }))
            }
            "tag_create" => {
                let req: TagCreateReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                catalog::tag_create(&self.hub.root, &req.name, &req.asset_ids)
            }
            "tag_rename" => {
                let req: TagRenameReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                catalog::tag_rename(&self.hub.root, &req.old_name, &req.new_name)
            }
            "tag_delete" => {
                let req: TagDeleteReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                catalog::tag_delete(&self.hub.root, &req.name)
            }
            "tag_set_assets" => {
                let req: TagSetAssetsReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                catalog::tag_set_assets(&self.hub.root, &req.name, &req.asset_ids)
            }
            "resource_group" => {
                let req: ResourceGroupReq = parse_req(data)?;
                if req.assets.is_empty() {
                    return Err("请求参数无效：assets 不能为空".into());
                }
                let pairs: Vec<(String, String)> = req
                    .assets
                    .into_iter()
                    .map(|a| (a.id, a.updated_at))
                    .collect();
                let _guard = self.hub.lock.acquire()?;
                upstream::change_resource_group(
                    &self.hub.root,
                    &pairs,
                    &req.action,
                    &req.group,
                    req.repo.as_deref(),
                    req.git_ref.as_deref(),
                )
            }
            "project_create" => {
                let req: ProjectReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                self.hub
                    .config
                    .set_project(&req.id, &req.name, req.path.as_deref(), true)?;
                let applied = if req.path.as_deref().is_some_and(|p| !p.trim().is_empty()) {
                    self.auto_apply_safe()?["applied"].as_u64().unwrap_or(0)
                } else {
                    0
                };
                Ok(json!({ "id": req.id, "applied": applied }))
            }
            "project_edit" => {
                let req: ProjectReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                self.hub
                    .config
                    .set_project(&req.id, &req.name, req.path.as_deref(), false)?;
                let applied = if req.path.as_deref().is_some_and(|p| !p.trim().is_empty()) {
                    self.auto_apply_safe()?["applied"].as_u64().unwrap_or(0)
                } else {
                    0
                };
                Ok(json!({ "id": req.id, "applied": applied }))
            }
            "project_remove" => {
                let req: TargetRefReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                let db = self.hub.open_database()?;
                let (assets, _) = catalog::inventory(&self.hub.root)?;
                let targets = self.hub.config.targets(false, Some(&assets))?;
                let homes = self.hub.config.homes()?;
                let pdirs = self.hub.config.project_dirs()?;
                let rows = links::plan(&db, &self.hub.root, &targets, &assets, &homes, Some(&pdirs))?;
                if links::target_linked(&db, &req.key, Some(&rows))? {
                    return Err("请先在项目管理中同步移除项目链接".into());
                }
                self.hub.config.delete_project(&req.key)?;
                Ok(json!({ "removed": req.key }))
            }
            "device_save" => {
                let req: DeviceSaveReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                let (updated, is_current) = self.hub.config.save_device(
                    req.device_id.as_deref(),
                    req.name.as_deref(),
                    req.projects.as_ref(),
                )?;
                let applied = if is_current {
                    self.auto_apply_safe()?["applied"].as_u64().unwrap_or(0)
                } else {
                    0
                };
                Ok(json!({ "device": updated, "applied": applied }))
            }
            "device_remove" => {
                let req: DeviceRemoveReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                let removed = self.hub.config.remove_device(&req.device_id)?;
                Ok(json!({ "removed": removed }))
            }
            "device_scan_projects" => {
                let req: DeviceScanReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                let matched = self.hub.config.scan_device_projects(&req.parent_dir)?;
                let applied = self.auto_apply_safe()?["applied"].as_u64().unwrap_or(0);
                Ok(json!({ "matched": matched, "applied": applied }))
            }
            "assign" => self.handle_assign(data),
            "settings" => self.handle_settings(data),
            "apply" => {
                let req: ApplyReq = parse_req(data)?;
                if req.keys.is_empty() {
                    return Err("请求参数无效：keys 不能为空".into());
                }
                self.hub.apply(&req.revision, &req.keys)
            }
            "history" => {
                let req: HistoryQueryReq = parse_req(data)?;
                if !matches!(req.status.as_str(), "" | "success" | "error" | "rollbackable") {
                    return Err("请求参数无效：未知状态筛选".into());
                }
                let _guard = self.hub.lock.acquire()?;
                let db = self.hub.open_database()?;
                match req.page {
                    None => Ok(Value::Array(links::history(&db)?)),
                    Some(page) => links::history_page(
                        &db,
                        page,
                        req.page_size,
                        &req.target_id,
                        &req.tool,
                        &req.action,
                        &req.status,
                        &req.query,
                    ),
                }
            }
            "rollback" => {
                let req: RollbackReq = parse_req(data)?;
                if req.event_id <= 0 {
                    return Err("请求参数无效：event_id 必须为正整数".into());
                }
                let _guard = self.hub.lock.acquire()?;
                let db = self.hub.open_database()?;
                links::rollback(&db, &self.hub.root, req.event_id)
            }
            "git_status" => {
                let _: EmptyReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                Ok(git_sync::status(&self.hub.root))
            }
            "git_fetch" => {
                let _: EmptyReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                git_sync::fetch(&self.hub.root)
            }
            "git_pull" => {
                let _: EmptyReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                let mut st = git_sync::pull(&self.hub.root)?;
                let applied = self.auto_apply_safe()?["applied"].as_u64().unwrap_or(0);
                st["auto_synced"] = json!(applied);
                Ok(st)
            }
            "git_publish" => {
                let req: PublishReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                let (assets, mut issues) = catalog::inventory(&self.hub.root)?;
                if let Err(e) = catalog::list_tags(&self.hub.root, Some(&assets)) {
                    issues.push(format!("tags.toml: {e}"));
                }
                if let Err(e) = mcp::list_servers(&self.hub.root) {
                    issues.push(e);
                }
                if let Err(e) = plugins::list_plugins(&self.hub.root) {
                    issues.push(e);
                }
                let known: BTreeSet<String> = assets.iter().map(|a| a.id.clone()).collect();
                let mut missing = BTreeSet::new();
                for t in self.hub.config.targets(false, None)? {
                    for ids in t.assignments.values() {
                        for k in ids {
                            if !known.contains(k) {
                                missing.insert(k.clone());
                            }
                        }
                    }
                }
                if !issues.is_empty() || !missing.is_empty() {
                    issues.extend(missing);
                    return Err(format!(
                        "请先修复无效资源和分配清单：{}",
                        issues.join("、")
                    ));
                }
                git_sync::publish(&self.hub.root, &req.message)
            }
            "upstream_check" => {
                let req: CoordinateReq = parse_req(data)?;
                upstream::group_info(
                    &self.hub.root,
                    &req.provider,
                    &req.repo,
                    &req.channel,
                    &req.git_ref,
                    &req.kind,
                )?;
                let rev = upstream_fetch::latest(&req.provider, &req.repo, &req.git_ref)?;
                Ok(json!({ "revision": rev }))
            }
            "upstream_batch" => {
                let req: BatchUpstreamReq = parse_req(data)?;
                upstream::run_batch(
                    &self.hub.root,
                    &req.provider,
                    &req.repo,
                    &req.git_ref,
                    &req.channels,
                    req.apply,
                    &req.kind,
                    req.asset_ids.as_deref(),
                    Some(&self.hub.lock),
                )
            }
            "upstream_preview" => {
                let req: PreviewReq = parse_req(data)?;
                upstream::preview(
                    &self.hub.root,
                    &req.provider,
                    &req.repo,
                    &req.channel,
                    &req.git_ref,
                    &req.kind,
                    req.registered_only,
                    Some(&self.hub.lock),
                )
            }
            "upstream_apply" => {
                let req: UpstreamApplyReq = parse_req(data)?;
                let _ = req.allow_modified;
                let _guard = self.hub.lock.acquire()?;
                upstream::apply(&self.hub.root, &req.token, &req.keys, None)
            }
            "upstream_bind" => {
                let req: UpstreamBindReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                let det = upstream::attach(
                    &self.hub,
                    &req.asset_id,
                    &req.provider,
                    &req.kind,
                    &req.repo,
                    &req.git_ref,
                    &req.channel,
                    &req.path,
                    &req.updated_at,
                )?;
                serde_json::to_value(det).map_err(|e| e.to_string())
            }
            "upstream_discard" => {
                let req: TokenReq = parse_req(data)?;
                let _guard = self.hub.lock.acquire()?;
                upstream::discard(&self.hub.root, &req.token)
            }
            _ => Err("未知的本地操作".into()),
        }
    }

    fn handle_assign(&self, data: Value) -> Result<Value, String> {
        let obj = data
            .as_object()
            .ok_or_else(|| "请求参数必须为对象".to_string())?;
        let key = obj
            .get("key")
            .and_then(Value::as_str)
            .ok_or_else(|| "请求参数无效：缺少 key".to_string())?
            .to_string();
        if !obj.contains_key("codex") || !obj.contains_key("claude") || !obj.contains_key("previous")
        {
            return Err("请求参数无效：需要 codex、claude 和 previous 字段".into());
        }

        let parse_tool_map = |v: &Value, err_msg: &str| -> Result<BTreeMap<String, Vec<String>>, String> {
            let m = v.as_object().ok_or_else(|| err_msg.to_string())?;
            let mut out = BTreeMap::new();
            for (tk, tv) in m {
                if !is_valid_tool(tk) {
                    return Err("请求参数无效：未知工具".into());
                }
                let arr = tv.as_array().ok_or_else(|| err_msg.to_string())?;
                let mut vec = Vec::with_capacity(arr.len());
                for item in arr {
                    vec.push(
                        item.as_str()
                            .ok_or_else(|| err_msg.to_string())?
                            .to_string(),
                    );
                }
                out.insert(tk.clone(), vec);
            }
            Ok(out)
        };

        let previous_raw = parse_tool_map(&obj["previous"], "请求参数无效：previous 格式错误")?;
        let group_assignments = match obj.get("group_assignments") {
            Some(v) if !v.is_null() => Some(parse_tool_map(v, "请求参数无效：group_assignments 格式错误")?),
            _ => None,
        };
        let previous_groups = match obj.get("previous_groups") {
            Some(v) if !v.is_null() => Some(parse_tool_map(v, "请求参数无效：previous_groups 格式错误")?),
            _ => None,
        };

        let mut values: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (k, v) in obj {
            if matches!(
                k.as_str(),
                "key" | "previous" | "group_assignments" | "previous_groups"
            ) {
                continue;
            }
            if !is_valid_tool(k) {
                return Err("请求参数无效：未知工具".into());
            }
            let arr = v
                .as_array()
                .ok_or_else(|| "请求参数无效：工具分配必须为数组".to_string())?;
            let mut vec = Vec::with_capacity(arr.len());
            for item in arr {
                vec.push(
                    item.as_str()
                        .ok_or_else(|| "请求参数无效：资源 ID 必须为字符串".to_string())?
                        .to_string(),
                );
            }
            values.insert(k.clone(), vec);
        }

        let _guard = self.hub.lock.acquire()?;
        let assets: Vec<Asset> = catalog::inventory(&self.hub.root)?.0;
        let previous = config::validate_assignment_map(&previous_raw)?;
        let targets = self.hub.config.targets(false, Some(&assets))?;
        let Some(current) = targets.iter().find(|t| t.id == key) else {
            return Err("分配清单已变更，请重新加载".into());
        };
        if values.keys().any(|t| !previous_raw.contains_key(t)) {
            return Err("分配清单已变更，请重新加载".into());
        }
        if let Some(ref pg_raw) = previous_groups {
            let prev_groups = config::validate_group_assignment_map(Some(pg_raw))?;
            for tool in previous_raw.keys() {
                if current.direct_assignments.get(tool) != previous.get(tool) {
                    return Err("分配清单已变更，请重新加载".into());
                }
            }
            for tool in pg_raw.keys() {
                if current.group_assignments.get(tool) != prev_groups.get(tool) {
                    return Err("分配清单已变更，请重新加载".into());
                }
            }
        } else {
            for tool in previous_raw.keys() {
                if current.assignments.get(tool) != previous.get(tool)
                    && current.direct_assignments.get(tool) != previous.get(tool)
                {
                    return Err("分配清单已变更，请重新加载".into());
                }
            }
        }
        self.hub
            .config
            .assign(&key, &values, &assets, group_assignments.as_ref())?;
        Ok(json!({ "id": key }))
    }

    fn handle_settings(&self, data: Value) -> Result<Value, String> {
        let obj = data
            .as_object()
            .ok_or_else(|| "请求参数必须为对象".to_string())?;
        if !obj.contains_key("codex") || !obj.contains_key("claude") {
            return Err("请求参数无效：缺少 codex 或 claude".into());
        }
        let mut values = BTreeMap::new();
        let mut pdirs: Option<BTreeMap<String, String>> = None;
        for (k, v) in obj {
            if k == "project_dirs" {
                if !v.is_null() {
                    let m = v
                        .as_object()
                        .ok_or_else(|| "请求参数无效：project_dirs 必须为对象".to_string())?;
                    let mut map = BTreeMap::new();
                    for (tk, tv) in m {
                        map.insert(
                            tk.clone(),
                            tv.as_str()
                                .ok_or_else(|| "请求参数无效：目录必须为字符串".to_string())?
                                .to_string(),
                        );
                    }
                    pdirs = Some(map);
                }
                continue;
            }
            if !is_valid_tool(k) {
                return Err("本机设置包含未知工具".into());
            }
            values.insert(
                k.clone(),
                v.as_str()
                    .ok_or_else(|| "请求参数无效：路径必须为字符串".to_string())?
                    .to_string(),
            );
        }
        let _guard = self.hub.lock.acquire()?;
        self.hub.config.set_homes(&values, pdirs.as_ref())?;
        Ok(json!({ "ok": true }))
    }
}

pub fn operation_schema(name: &str) -> Result<Value, String> {
    if !ALL_OPERATIONS.contains(&name) {
        return Err("未知操作。使用 schema 列出所有操作".into());
    }
    let props = match name {
        "workspace" | "git_status" | "git_fetch" | "git_pull" | "hooks_status" | "hooks_unbind_all" | "hooks_clear_events" | "order_status" => json!({}),
        "order_save" => json!({
            "tools": { "type": ["array", "null"], "items": { "type": "string" } },
            "hidden_tools": { "type": ["array", "null"], "items": { "type": "string" } },
            "groups": { "type": ["array", "null"], "items": { "type": "string" } },
            "assets": { "type": ["array", "null"], "items": { "type": "string" } },
            "mcp": { "type": ["array", "null"], "items": { "type": "string" } },
            "plugins": { "type": ["array", "null"], "items": { "type": "string" } },
            "reset": { "type": ["string", "null"] }
        }),
        "usage" => json!({ "refresh": { "type": "boolean", "default": false } }),
        "hooks_bind" | "hooks_unbind" => json!({ "tool": { "type": "string" } }),
        "hooks_settings" => json!({
            "enabled": { "type": ["boolean", "null"] },
            "scan_logs": { "type": ["boolean", "null"] }
        }),
        "prompts_status" | "mcp_status" | "mcp_scan" | "plugins_status" => json!({
            "target_id": { "type": "string", "default": "global" }
        }),
        "prompt_save" => json!({
            "target_id": { "type": "string", "default": "global" },
            "tool": { "type": "string" },
            "content": { "type": "string" },
            "sync_to_disk": { "type": "boolean", "default": true }
        }),
        "prompt_import" => json!({
            "target_id": { "type": "string", "default": "global" },
            "tool": { "type": ["string", "null"] },
            "overwrite": { "type": "boolean", "default": false }
        }),
        "prompt_sync" | "mcp_sync" => json!({
            "target_id": { "type": "string", "default": "global" },
            "tool": { "type": ["string", "null"] }
        }),
        "prompt_remove" => json!({
            "target_id": { "type": "string", "default": "global" },
            "tool": { "type": "string" },
            "remove_disk": { "type": "boolean", "default": false }
        }),
        "mcp_save" => json!({
            "slug": { "type": "string" },
            "name": { "type": "string" },
            "description": { "type": "string" },
            "transport": { "enum": ["stdio", "http", "sse"] },
            "command": { "type": "string" },
            "args": { "type": "array", "items": { "type": "string" } },
            "cwd": { "type": ["string", "null"] },
            "url": { "type": "string" },
            "env": { "type": "object" },
            "headers": { "type": "object" },
            "secret_env": { "type": "array", "items": { "type": "string" } },
            "secret_headers": { "type": "array", "items": { "type": "string" } },
            "secret_env_values": { "type": "object" },
            "secret_header_values": { "type": "object" },
            "tags": { "type": "array", "items": { "type": "string" } }
        }),
        "mcp_remove" | "plugin_remove" => json!({ "slug": { "type": "string" } }),
        "mcp_import" => json!({
            "target_id": { "type": "string", "default": "global" },
            "items": { "type": "array", "minItems": 1 }
        }),
        "mcp_assign" | "plugin_assign" => json!({
            "target_id": { "type": "string", "default": "global" },
            "tool": { "type": "string" },
            "slugs": { "type": "array", "items": { "type": "string" } }
        }),
        "plugin_scan" => json!({
            "target_id": { "type": "string", "default": "global" },
            "path": { "type": ["string", "null"] }
        }),
        "plugin_import" => json!({
            "path": { "type": "string" },
            "name": { "type": ["string", "null"] },
            "slug": { "type": ["string", "null"] },
            "description": { "type": ["string", "null"] },
            "tags": { "type": "array", "items": { "type": "string" } },
            "source_tool": { "type": ["string", "null"] },
            "assign_target": { "type": ["string", "null"] }
        }),
        "plugin_create" => json!({
            "slug": { "type": "string" },
            "name": { "type": "string" },
            "description": { "type": "string" },
            "format": { "type": "string" },
            "tags": { "type": "array", "items": { "type": "string" } }
        }),
        "plugin_sync" => json!({
            "target_id": { "type": "string", "default": "global" },
            "tool": { "type": ["string", "null"] },
            "allow_adopt": { "type": "boolean", "default": false }
        }),
        "bundle_export" => json!({
            "path": { "type": "string" },
            "include_secrets": { "type": "boolean", "default": false },
            "include_devices": { "type": "boolean", "default": true }
        }),
        "bundle_preview" => json!({ "path": { "type": "string" } }),
        "bundle_import" => json!({
            "path": { "type": "string" },
            "mode": { "enum": ["merge", "replace"], "default": "merge" },
            "overwrite_conflicts": { "type": "boolean", "default": false },
            "import_secrets": { "type": "boolean", "default": true }
        }),
        "scan" => json!({ "path": { "type": "string" }, "kind": { "enum": ["skill", "subagent"] } }),
        "import_asset" => json!({
            "path": { "type": "string" },
            "kind": { "enum": ["skill", "subagent"] },
            "slug": { "type": "string" },
            "category": { "type": "string", "default": "未分类" },
            "tags": { "type": "array", "items": { "type": "string" } },
            "summary": { "type": ["string", "null"] },
            "group": { "type": "string", "default": "" }
        }),
        "asset_detail" | "asset_remove" => json!({ "asset_id": { "type": "string" } }),
        "asset_save" => json!({
            "kind": { "enum": ["skill", "subagent"] },
            "slug": { "type": "string" },
            "content": { "type": "string" },
            "category": { "type": "string", "default": "未分类" },
            "tags": { "type": "array", "items": { "type": "string" } },
            "summary": { "type": ["string", "null"] },
            "group": { "type": "string", "default": "" },
            "updated_at": { "type": ["string", "null"] }
        }),
        "asset_create_batch" => json!({
            "group": { "type": "string", "default": "" },
            "items": { "type": "array", "minItems": 1 }
        }),
        "asset_labels" => json!({
            "asset_id": { "type": "string" },
            "category": { "type": "string" },
            "tags": { "type": "array", "items": { "type": "string" } },
            "summary": { "type": "string" },
            "updated_at": { "type": "string" }
        }),
        "tag_create" => json!({ "name": { "type": "string" }, "asset_ids": { "type": "array" } }),
        "tag_rename" => json!({ "old_name": { "type": "string" }, "new_name": { "type": "string" } }),
        "tag_delete" => json!({ "name": { "type": "string" } }),
        "tag_set_assets" => json!({ "name": { "type": "string" }, "asset_ids": { "type": "array" } }),
        "resource_group" => json!({
            "assets": { "type": "array", "minItems": 1 },
            "action": { "enum": ["local", "fork"] },
            "group": { "type": "string" },
            "repo": { "type": ["string", "null"] },
            "ref": { "type": ["string", "null"] }
        }),
        "project_create" | "project_edit" => json!({
            "id": { "type": "string" },
            "name": { "type": "string" },
            "path": { "type": ["string", "null"] }
        }),
        "project_remove" => json!({ "key": { "type": "string" } }),
        "device_save" => json!({
            "device_id": { "type": ["string", "null"] },
            "name": { "type": ["string", "null"] },
            "projects": { "type": ["object", "null"] }
        }),
        "device_remove" => json!({ "device_id": { "type": "string" } }),
        "device_scan_projects" => json!({ "parent_dir": { "type": "string" } }),
        "assign" => json!({
            "key": { "type": "string" },
            "codex": { "type": "array" },
            "claude": { "type": "array" },
            "previous": { "type": "object" },
            "group_assignments": { "type": ["object", "null"] },
            "previous_groups": { "type": ["object", "null"] }
        }),
        "settings" => json!({
            "codex": { "type": "string" },
            "claude": { "type": "string" },
            "project_dirs": { "type": ["object", "null"] }
        }),
        "apply" => json!({ "revision": { "type": "string" }, "keys": { "type": "array", "minItems": 1 } }),
        "history" => json!({
            "page": { "type": ["integer", "null"] },
            "page_size": { "type": "integer", "default": 20 },
            "target_id": { "type": "string" },
            "tool": { "type": "string" },
            "action": { "type": "string" },
            "status": { "enum": ["", "success", "error", "rollbackable"] },
            "query": { "type": "string" }
        }),
        "rollback" => json!({ "event_id": { "type": "integer", "minimum": 1 } }),
        "git_publish" => json!({ "message": { "type": "string", "minLength": 1 } }),
        "upstream_check" => json!({
            "provider": { "enum": ["github", "skillhub"] },
            "kind": { "enum": ["skill", "subagent"], "default": "skill" },
            "repo": { "type": "string" },
            "ref": { "type": "string", "default": "" },
            "channel": { "type": "string", "default": "default" }
        }),
        "upstream_preview" => json!({
            "provider": { "enum": ["github", "skillhub"] },
            "kind": { "enum": ["skill", "subagent"], "default": "skill" },
            "repo": { "type": "string" },
            "ref": { "type": "string", "default": "" },
            "channel": { "type": "string", "default": "default" },
            "registered_only": { "type": "boolean", "default": false }
        }),
        "upstream_apply" => json!({
            "token": { "type": "string" },
            "keys": { "type": "array", "minItems": 1 },
            "allow_modified": { "type": "boolean", "default": false }
        }),
        "upstream_bind" => json!({
            "asset_id": { "type": "string" },
            "provider": { "enum": ["github", "skillhub"] },
            "kind": { "enum": ["skill", "subagent"], "default": "skill" },
            "repo": { "type": "string" },
            "path": { "type": "string" },
            "ref": { "type": "string", "default": "" },
            "channel": { "type": "string", "default": "default" },
            "updated_at": { "type": "string" }
        }),
        "upstream_discard" => json!({ "token": { "type": "string" } }),
        "upstream_batch" => json!({
            "provider": { "enum": ["github", "skillhub"] },
            "repo": { "type": "string" },
            "ref": { "type": "string", "default": "" },
            "channels": { "type": "array", "minItems": 1 },
            "asset_ids": { "type": ["array", "null"] },
            "apply": { "type": "boolean" },
            "kind": { "enum": ["skill", "subagent"], "default": "skill" }
        }),
        _ => json!({}),
    };
    Ok(json!({
        "operation": name,
        "requires_yes": !READ_ONLY_OPERATIONS.contains(&name),
        "input": {
            "type": "object",
            "properties": props,
        }
    }))
}
