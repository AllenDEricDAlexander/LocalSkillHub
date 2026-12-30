use clap::{Args, Parser, Subcommand};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use unicode_normalization::UnicodeNormalization;

use crate::catalog::{self, is_link, Asset};
use crate::config::tool_profiles::{expand_tilde, is_valid_tool, label, user_home_dir};
use crate::ops::{
    operation_schema, Operations, ALL_OPERATIONS, READ_ONLY_OPERATIONS,
};

#[derive(Parser)]
#[command(
    name = "localskillhub",
    about = "管理本地资源库。结果默认输出 JSON，错误写入 stderr。",
    disable_version_flag = true
)]
struct Cli {
    /// 资源库根目录（默认 LOCALSKILLHUB_ROOT 或当前应用的资源库）
    #[arg(long, global = true)]
    root: Option<PathBuf>,

    /// 输出 JSON（默认）
    #[arg(long, global = true)]
    json: bool,

    /// 缩进显示 JSON
    #[arg(long, global = true)]
    pretty: bool,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Args, Clone)]
struct MetadataOpts {
    /// 资源用途分类
    #[arg(long, default_value = "未分类")]
    category: String,

    /// 标签，可重复指定
    #[arg(long = "tag")]
    tags: Vec<String>,

    /// 用途摘要
    #[arg(long)]
    summary: Option<String>,

    /// 本地自定义分组
    #[arg(long, default_value = "")]
    group: String,
}

#[derive(Subcommand)]
enum Commands {
    /// 列出资源库中的 Skill 和 Subagent
    List {
        #[arg(long, value_parser = ["skill", "agent", "subagent"])]
        kind: Option<String>,
        #[arg(long)]
        group: Option<String>,
        #[arg(long)]
        local: bool,
        #[arg(long)]
        ids_only: bool,
        #[arg(long)]
        query: Option<String>,
    },
    /// 列出与资源库一致的分组和成员 ID
    Groups,
    /// 查看资源正文、元数据和文件清单
    Show { asset_id: String },
    /// 新建单个本地 Skill 或 Subagent
    Create {
        #[arg(value_parser = ["skill", "agent", "subagent"])]
        kind: String,
        slug: String,
        #[arg(long)]
        file: String,
        #[command(flatten)]
        meta: MetadataOpts,
    },
    /// 按 JSON 一次新建一组本地资源
    Batch {
        #[arg(long)]
        file: String,
    },
    /// 导入一个 Skill 目录或 Subagent TOML 文件
    Import {
        #[arg(value_parser = ["skill", "agent", "subagent"])]
        kind: String,
        path: String,
        #[arg(long)]
        slug: Option<String>,
        #[command(flatten)]
        meta: MetadataOpts,
    },
    /// 按已读取的版本更新本地资源正文
    Update {
        asset_id: String,
        #[arg(long)]
        file: String,
        #[arg(long)]
        updated_at: String,
    },
    /// 将一批资源设为本地自定义分组
    Group {
        name: String,
        #[arg(required = true)]
        asset_ids: Vec<String>,
        #[arg(long)]
        detach: bool,
    },
    /// 增减工具分配，保留其他成员，不自动创建链接
    Assign {
        ids: Vec<String>,
        #[arg(long, default_value = "global")]
        target: String,
        #[arg(long)]
        tool: String,
        #[arg(long)]
        group: Option<String>,
        #[arg(long)]
        subscribe: bool,
        #[arg(long)]
        remove: bool,
        #[arg(long)]
        dry_run: bool,
    },
    /// 检查或拉取已关联资源，跳过本地维护项
    Upstream {
        #[arg(value_parser = ["check", "pull"])]
        action: String,
        #[arg(long, default_value = "skill", value_parser = ["skill", "agent", "subagent"])]
        kind: String,
        #[arg(long)]
        group: Option<String>,
        #[arg(long)]
        yes: bool,
    },
    /// 输出链接计划和 revision
    Plan,
    /// 按预览版本应用显式指定的链接
    Apply {
        #[arg(long)]
        revision: String,
        #[arg(long = "key", required = true)]
        keys: Vec<String>,
    },
    /// 从共享文件生成独立的 SQLite 目录
    Snapshot {
        #[arg(long)]
        output: PathBuf,
        #[arg(long, default_value = "working-tree")]
        commit: String,
    },
    /// 列出工具和可分配类型
    Tools,
    /// 列出项目、全局和当前分配
    Targets,
    /// 列出桌面操作，或查询一项操作的 JSON Schema
    Schema { operation: Option<String> },
    /// 管理调用监控 Hook 绑定或接收工具 Hook 上报
    Hook {
        #[command(subcommand)]
        action: HookAction,
    },
    /// 初始化纯本地资源库（无需 Git 仓库），可选直接从 .zip 迁移包恢复
    Init {
        path: PathBuf,
        #[arg(long)]
        from_bundle: Option<PathBuf>,
        #[arg(long)]
        import_secrets: bool,
    },
    /// 导出资源库与分配清单为单文件 .zip 迁移包
    Export {
        output: PathBuf,
        #[arg(long)]
        include_secrets: bool,
        #[arg(long, default_value_t = true)]
        include_devices: bool,
    },
    /// 预览或导入 .zip 迁移包
    ImportBundle {
        path: PathBuf,
        #[arg(long, default_value = "merge", value_parser = ["merge", "replace"])]
        mode: String,
        #[arg(long)]
        overwrite: bool,
        #[arg(long, default_value_t = true)]
        import_secrets: bool,
        #[arg(long)]
        preview: bool,
        #[arg(long)]
        yes: bool,
    },
    /// 按工具独立管理全局或项目级默认提示词
    Prompt {
        #[command(subcommand)]
        action: PromptAction,
    },
    /// 集中管理 MCP 服务并增量同步到各工具配置
    Mcp {
        #[command(subcommand)]
        action: McpAction,
    },
    /// 集中管理 Plugin / Extension 并软链同步到各工具目录
    Plugin {
        #[command(subcommand)]
        action: PluginAction,
    },
    /// 查看或设置全局生效的工具、资源、分组、MCP 与 Plugin 自定义排序
    Order {
        #[command(subcommand)]
        action: OrderAction,
    },
    /// 执行已登记的桌面操作，输入为 JSON 对象
    Call {
        operation: String,
        #[arg(long)]
        file: Option<String>,
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand)]
enum HookAction {
    /// 从标准输入接收一条工具 Hook 事件（默认 fail-open 返回 {}）
    Record {
        #[arg(long)]
        tool: String,
        #[arg(long)]
        strict: bool,
    },
    /// 查看各工具 Hook 绑定状态与配置路径
    Status,
    /// 为指定工具绑定调用监控 Hook
    Bind {
        #[arg(long)]
        tool: String,
        #[arg(long)]
        yes: bool,
    },
    /// 解绑并清理指定工具的 LocalSkillHub Hook
    Unbind {
        #[arg(long)]
        tool: String,
        #[arg(long)]
        yes: bool,
    },
    /// 解绑全部已由 LocalSkillHub 托管的 Hook
    UnbindAll {
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand)]
enum PromptAction {
    /// 查看各工具默认提示词状态
    Status {
        #[arg(long, default_value = "global")]
        target: String,
    },
    /// 保存指定工具的默认提示词（--file - 从标准输入读取）
    Save {
        #[arg(long)]
        tool: String,
        #[arg(long)]
        file: String,
        #[arg(long, default_value = "global")]
        target: String,
        #[arg(long)]
        no_sync: bool,
    },
    /// 从本机现有提示词文件导入资源库
    Import {
        #[arg(long)]
        tool: Option<String>,
        #[arg(long, default_value = "global")]
        target: String,
        #[arg(long)]
        overwrite: bool,
    },
    /// 将资源库托管的提示词写入本机工具配置
    Sync {
        #[arg(long)]
        tool: Option<String>,
        #[arg(long, default_value = "global")]
        target: String,
        #[arg(long)]
        yes: bool,
    },
    /// 移除资源库中指定工具的托管提示词
    Remove {
        #[arg(long)]
        tool: String,
        #[arg(long, default_value = "global")]
        target: String,
        #[arg(long)]
        remove_disk: bool,
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand)]
enum McpAction {
    /// 查看已托管 MCP 服务及各工具分配/同步状态
    Status {
        #[arg(long, default_value = "global")]
        target: String,
    },
    /// 扫描本机各工具已配置的 MCP 服务
    Scan {
        #[arg(long, default_value = "global")]
        target: String,
    },
    /// 更新指定工具的 MCP 服务分配列表
    Assign {
        slugs: Vec<String>,
        #[arg(long)]
        tool: String,
        #[arg(long, default_value = "global")]
        target: String,
    },
    /// 增量合并已分配的 MCP 服务到对应工具配置
    Sync {
        #[arg(long)]
        tool: Option<String>,
        #[arg(long, default_value = "global")]
        target: String,
        #[arg(long)]
        yes: bool,
    },
    /// 从资源库移除一个 MCP 服务
    Remove {
        slug: String,
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand)]
enum PluginAction {
    /// 查看已托管 Plugin 及各工具软链状态
    Status {
        #[arg(long, default_value = "global")]
        target: String,
    },
    /// 扫描本机各工具或指定目录下的未托管插件
    Scan {
        #[arg(long, default_value = "global")]
        target: String,
        #[arg(long)]
        path: Option<String>,
    },
    /// 导入本机插件目录或脚本文件到资源库
    Import {
        path: String,
        #[arg(long)]
        slug: Option<String>,
        #[arg(long)]
        description: Option<String>,
        #[arg(long = "tag")]
        tags: Vec<String>,
        #[arg(long)]
        source_tool: Option<String>,
        #[arg(long)]
        assign_target: Option<String>,
    },
    /// 按模板新建本地插件
    Create {
        slug: String,
        #[arg(long, default_value = "agy")]
        format: String,
        #[arg(long, default_value = "")]
        name: String,
        #[arg(long, default_value = "")]
        description: String,
        #[arg(long = "tag")]
        tags: Vec<String>,
    },
    /// 更新指定工具的 Plugin 分配列表
    Assign {
        slugs: Vec<String>,
        #[arg(long)]
        tool: String,
        #[arg(long, default_value = "global")]
        target: String,
    },
    /// 同步 Plugin 软链接到工具目录
    Sync {
        #[arg(long)]
        tool: Option<String>,
        #[arg(long, default_value = "global")]
        target: String,
        #[arg(long)]
        adopt: bool,
        #[arg(long)]
        yes: bool,
    },
    /// 从资源库移除一个 Plugin
    Remove {
        slug: String,
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand)]
enum OrderAction {
    /// 查看当前全局自定义排序状态
    Status,
    /// 设置工具的全局显示顺序（未列出的工具自动排在末尾）
    Tools {
        #[arg(required = true)]
        tools: Vec<String>,
    },
    /// 隐藏指定的不常用工具（全局生效，至少保留 1 个可见工具）
    Hide {
        #[arg(required = true)]
        tools: Vec<String>,
    },
    /// 取消隐藏指定的工具（传 --all 可恢复显示全部工具）
    Show {
        tools: Vec<String>,
        #[arg(long)]
        all: bool,
    },
    /// 设置 Skill / Subagent 的全局优先顺序
    Assets {
        #[arg(required = true)]
        ids: Vec<String>,
    },
    /// 设置资源分组的全局优先顺序
    Groups {
        #[arg(required = true)]
        keys: Vec<String>,
    },
    /// 设置 MCP 服务的全局显示与同步顺序
    Mcp {
        #[arg(required = true)]
        slugs: Vec<String>,
    },
    /// 设置 Plugin 的全局显示顺序
    Plugins {
        #[arg(required = true)]
        slugs: Vec<String>,
    },
    /// 重置全局排序为默认顺序
    Reset {
        #[arg(long, default_value = "all", value_parser = ["all", "tools", "hidden_tools", "assets", "groups", "mcp", "plugins"])]
        scope: String,
    },
}

fn normalize_kind(kind: &str) -> Result<&'static str, String> {
    catalog::check_kind(if kind == "agent" { "subagent" } else { kind })
}

pub fn normalize_asset_id(raw: &str) -> Result<String, String> {
    let fixed = if let Some(rest) = raw.strip_prefix("agent/") {
        format!("subagent/{rest}")
    } else {
        raw.to_string()
    };
    let (k, s) = catalog::parse_asset_key(&fixed)?;
    Ok(format!("{k}/{s}"))
}

#[derive(Clone, Serialize)]
struct GroupRow {
    key: String,
    title: String,
    source: String,
    custom: bool,
    ids: Vec<String>,
    count: usize,
}
use serde::Serialize;

fn group_identity(asset: &Asset) -> (String, String, &'static str, bool) {
    if let Some(ref u) = asset.upstream {
        let label = if u.provider == "github" {
            "GitHub"
        } else {
            "SkillHub"
        };
        return (
            format!("{}:{}", u.provider, u.repo.to_lowercase()),
            u.repo.clone(),
            label,
            false,
        );
    }
    if let Some(ref g) = asset.group {
        let trimmed = g.trim();
        if !trimmed.is_empty() {
            return (
                format!("local-group:{trimmed}"),
                trimmed.to_string(),
                "本地",
                true,
            );
        }
    }
    let cat = if asset.category.is_empty() {
        "未分类"
    } else {
        &asset.category
    };
    (format!("local:{cat}"), cat.to_string(), "本地", false)
}

fn compute_groups(assets: &[Asset]) -> Vec<GroupRow> {
    let mut map: BTreeMap<String, GroupRow> = BTreeMap::new();
    for asset in assets {
        let (key, title, source, custom) = group_identity(asset);
        let entry = map.entry(key.clone()).or_insert_with(|| GroupRow {
            key,
            title,
            source: source.to_string(),
            custom,
            ids: Vec::new(),
            count: 0,
        });
        entry.ids.push(asset.id.clone());
    }
    let order = |src: &str| match src {
        "GitHub" => 0,
        "SkillHub" => 1,
        _ => 2,
    };
    let mut list: Vec<GroupRow> = map.into_values().collect();
    list.sort_by(|a, b| {
        order(&a.source)
            .cmp(&order(&b.source))
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
            .then_with(|| a.key.cmp(&b.key))
    });
    for g in &mut list {
        g.ids.sort();
        g.count = g.ids.len();
    }
    list
}

fn resolve_group<'a>(groups: &'a [GroupRow], selector: &str) -> Result<&'a GroupRow, String> {
    let mut matches: Vec<&GroupRow> = groups.iter().filter(|g| g.key == selector).collect();
    if matches.is_empty() {
        matches = groups.iter().filter(|g| g.title == selector).collect();
    }
    if matches.is_empty() {
        return Err(format!("找不到资源分组：{selector}"));
    }
    if matches.len() != 1 {
        let keys: Vec<&str> = matches.iter().map(|g| g.key.as_str()).collect();
        return Err(format!("分组名称有歧义，请指定完整分组 key：{}", keys.join("、")));
    }
    Ok(matches[0])
}

fn group_members(assets: &[Asset], selector: &str) -> Result<Vec<Asset>, String> {
    let groups = compute_groups(assets);
    let grp = resolve_group(&groups, selector)?;
    let id_set: BTreeSet<&str> = grp.ids.iter().map(String::as_str).collect();
    Ok(assets
        .iter()
        .filter(|a| id_set.contains(a.id.as_str()))
        .cloned()
        .collect())
}

fn nfkc_lower(s: &str) -> String {
    s.nfkc().collect::<String>().to_lowercase()
}

fn matches_query(asset: &Asset, query: &str) -> bool {
    let (_, title, source, _) = group_identity(asset);
    let up_path = asset
        .upstream
        .as_ref()
        .map(|u| u.path.as_str())
        .unwrap_or("");
    let mut parts = vec![
        asset.id.as_str(),
        asset.name.as_str(),
        asset.summary.as_str(),
        asset.description.as_str(),
        asset.category.as_str(),
        title.as_str(),
        source,
        up_path,
    ];
    for t in &asset.tags {
        parts.push(t.as_str());
    }
    let haystack = nfkc_lower(&parts.join(" "));
    nfkc_lower(query)
        .split_whitespace()
        .all(|tok| haystack.contains(tok))
}

fn read_input_text(value: &str) -> Result<String, String> {
    if value == "-" {
        let mut buf = String::new();
        io::stdin()
            .read_to_string(&mut buf)
            .map_err(|e| e.to_string())?;
        return Ok(buf);
    }
    let path = catalog::external_path(Path::new(value))?;
    catalog::require_file(&path)?;
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

fn desktop_workspace_preference(identifier: &str) -> Result<Option<PathBuf>, String> {
    let home = user_home_dir();
    let config_root = if cfg!(target_os = "macos") {
        home.join("Library/Application Support")
    } else if cfg!(windows) {
        env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Roaming"))
    } else {
        env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"))
    };
    let settings = config_root.join(identifier).join("workspace.json");
    if !settings.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&settings).map_err(|e| e.to_string())?;
    let val: Value = serde_json::from_str(&raw)
        .map_err(|_| "桌面资源库路径无效，请指定 --root".to_string())?;
    let Some(s) = val.as_str() else {
        return Err("桌面资源库路径无效，请指定 --root".into());
    };
    let p = PathBuf::from(s);
    if !p.is_absolute() {
        return Err("桌面资源库路径无效，请指定 --root".into());
    }
    Ok(Some(p))
}

fn resolve_root(explicit: Option<&Path>, app_identifier: &str) -> Result<PathBuf, String> {
    let home = user_home_dir();
    let candidate = if let Some(exp) = explicit {
        Some(expand_tilde(&exp.to_string_lossy(), &home))
    } else if let Ok(env_root) = env::var("LOCALSKILLHUB_ROOT") {
        if !env_root.trim().is_empty() {
            Some(expand_tilde(env_root.trim(), &home))
        } else {
            None
        }
    } else if let Ok(src_root) = env::var("LOCALSKILLHUB_SOURCE_ROOT") {
        if !src_root.trim().is_empty() {
            Some(PathBuf::from(src_root.trim()))
        } else {
            None
        }
    } else if let Some(pref) = desktop_workspace_preference(app_identifier)? {
        Some(pref)
    } else {
        env::current_exe().ok().and_then(|exe| {
            exe.ancestors()
                .skip(1)
                .find(|p| {
                    p.join("targets/global.toml").is_file()
                        || p.join("src-tauri/Cargo.toml").is_file()
                })
                .map(Path::to_path_buf)
        })
    };

    let Some(raw_root) = candidate else {
        return Err("请用 --root 指定资源库，或先在应用中选择资源库".into());
    };
    let root = dunce::canonicalize(&raw_root)
        .map_err(|_| "请指定含真实 library 目录的资源库根目录".to_string())?;
    if root.parent().is_none() {
        return Err("请指定含真实 library 目录的资源库根目录".into());
    }
    let library = root.join("library");
    let targets = root.join("targets");
    let global_toml = targets.join("global.toml");
    let local = root.join(".local");
    let exact_library = fs::read_dir(&root)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .any(|entry| entry.file_name() == "library" && entry.path().is_dir());
    if [&library, &targets, &global_toml, &local]
        .iter()
        .any(|p| is_link(p))
        || !exact_library
        || (targets.exists() && !targets.is_dir())
        || (global_toml.exists() && !global_toml.is_file())
    {
        return Err("请指定含真实 library 目录的资源库根目录".into());
    }
    Ok(root)
}

pub fn run_from_env(app_identifier: &str) -> i32 {
    let mut raw_args: Vec<String> = env::args().collect();
    if raw_args.get(1).is_some_and(|a| a == "cli" || a == "--cli") {
        raw_args.remove(1);
    }

    // Handle --help cleanly before root validation (so `localskillhub --help` works anywhere).
    let cli = match Cli::try_parse_from(&raw_args) {
        Ok(c) => c,
        Err(err) => {
            if matches!(
                err.kind(),
                clap::error::ErrorKind::DisplayHelp | clap::error::ErrorKind::DisplayVersion
            ) {
                let _ = err.print();
                return 0;
            }
            let msg = err.to_string().trim().to_string();
            eprintln!("{}", json!({ "error": msg }));
            return 2;
        }
    };

    let pretty = cli.pretty;
    let _ = cli.json;

    // Fast fail-open ingestion path for external AI tool hooks: never block or
    // emit non-JSON errors unless `--strict` is explicitly requested.
    if let Commands::Hook {
        action: HookAction::Record { ref tool, strict },
    } = cli.command
    {
        let root_res = resolve_root(cli.root.as_deref(), app_identifier);
        if strict {
            match root_res {
                Ok(root) => return crate::usage::hooks::record_from_stdin(Some(&root), tool, true),
                Err(err) => {
                    eprintln!("{}", json!({ "error": err }));
                    return 2;
                }
            }
        }
        return crate::usage::hooks::record_from_stdin(root_res.ok().as_deref(), tool, false);
    }

    match execute_cli(cli, app_identifier) {
        Ok(result) => {
            let out = if pretty {
                serde_json::to_string_pretty(&result)
            } else {
                serde_json::to_string(&result)
            }
            .unwrap_or_else(|_| "{}".into());
            println!("{out}");

            let has_failure = result
                .as_object()
                .map(|obj| {
                    let failed_nonzero = obj
                        .get("failed")
                        .and_then(Value::as_u64)
                        .is_some_and(|n| n > 0);
                    let group_err = obj
                        .get("groups")
                        .and_then(Value::as_array)
                        .is_some_and(|arr| {
                            arr.iter().any(|g| {
                                g.as_object()
                                    .and_then(|go| go.get("error"))
                                    .and_then(Value::as_str)
                                    .is_some_and(|s| !s.is_empty())
                            })
                        });
                    failed_nonzero || group_err
                })
                .unwrap_or(false);
            if has_failure {
                1
            } else {
                0
            }
        }
        Err(err) => {
            eprintln!("{}", json!({ "error": err }));
            2
        }
    }
}

fn execute_cli(cli: Cli, app_identifier: &str) -> Result<Value, String> {
    // `tools` and `schema` do not even require a workspace on disk if none is configured,
    // unless `root` was explicitly supplied and invalid; keep parity by resolving root for workspace ops.
    if let Commands::Tools = &cli.command {
        let ord = resolve_root(cli.root.as_deref(), app_identifier)
            .ok()
            .and_then(|r| crate::config::order::read_order(&r).ok())
            .unwrap_or_default();
        let hidden_set: BTreeSet<&str> = ord.hidden_tools.iter().map(String::as_str).collect();
        let tools_json: Vec<Value> = ord
            .tools
            .iter()
            .map(|t| {
                json!({
                    "id": t,
                    "name": label(t),
                    "hidden": hidden_set.contains(t.as_str()),
                    "kinds": if t == "codex" { vec!["skill", "subagent"] } else { vec!["skill"] },
                })
            })
            .collect();
        return Ok(json!({ "tools": tools_json }));
    }
    if let Commands::Schema { ref operation } = cli.command {
        return match operation {
            None => Ok(json!({
                "operations": ALL_OPERATIONS,
                "read_only": READ_ONLY_OPERATIONS,
            })),
            Some(op) => operation_schema(op),
        };
    }
    if let Commands::Init {
        ref path,
        ref from_bundle,
        import_secrets,
    } = cli.command
    {
        let initialized = if let Some(ref zip) = from_bundle {
            crate::bundle::init_workspace_from_bundle(path, zip, import_secrets)?
        } else {
            crate::bundle::init_local_workspace(path)?
        };
        return Ok(json!({
            "root": initialized.to_string_lossy(),
            "from_bundle": from_bundle.as_ref().map(|p| p.to_string_lossy().to_string()),
        }));
    }

    let root = resolve_root(cli.root.as_deref(), app_identifier)?;
    let ops = Operations::new(&root, None);

    match cli.command {
        Commands::Tools | Commands::Schema { .. } | Commands::Init { .. } => unreachable!(),
        Commands::Groups => {
            let _guard = ops.hub.lock.acquire()?;
            let (assets, issues) = catalog::inventory(&ops.hub.root)?;
            let ord = ops.hub.config.order().unwrap_or_default();
            let mut groups = compute_groups(&assets);
            if !ord.groups.is_empty() {
                ord.sort_by_slug(&mut groups, &ord.groups, |g| g.key.as_str());
            }
            Ok(json!({
                "groups": groups,
                "issues": issues,
            }))
        }
        Commands::List {
            kind,
            group,
            local,
            ids_only,
            query,
        } => {
            let _guard = ops.hub.lock.acquire()?;
            let (mut assets, issues) = catalog::inventory(&ops.hub.root)?;
            let ord = ops.hub.config.order().unwrap_or_default();
            ord.sort_assets(&mut assets);
            if let Some(ref g) = group {
                assets = group_members(&assets, g)?;
            }
            let kind_filter = match kind {
                Some(ref k) => Some(normalize_kind(k)?),
                None => None,
            };
            let asset_rank: std::collections::HashMap<&str, usize> = ord
                .assets
                .iter()
                .enumerate()
                .map(|(i, id)| (id.as_str(), i))
                .collect();
            let mut rows: Vec<(usize, String, String, String, Value)> = Vec::new();
            for asset in &assets {
                if let Some(kf) = kind_filter {
                    if asset.kind != kf {
                        continue;
                    }
                }
                if local && asset.upstream.is_some() {
                    continue;
                }
                if let Some(ref q) = query {
                    if !matches_query(asset, q) {
                        continue;
                    }
                }
                let (gkey, title, source, _) = group_identity(asset);
                let val = json!({
                    "id": asset.id,
                    "name": asset.name,
                    "kind": asset.kind,
                    "category": asset.category,
                    "tags": asset.tags,
                    "summary": asset.summary,
                    "description": asset.description,
                    "source": asset.source,
                    "updated_at": asset.updated_at,
                    "upstream": asset.upstream,
                    "group": title,
                    "group_key": gkey,
                    "origin": source,
                });
                rows.push((
                    asset_rank.get(asset.id.as_str()).copied().unwrap_or(usize::MAX),
                    asset.kind.clone(),
                    asset.name.to_lowercase(),
                    asset.id.clone(),
                    val,
                ));
            }
            rows.sort_by(|a, b| {
                a.0.cmp(&b.0)
                    .then_with(|| a.1.cmp(&b.1))
                    .then_with(|| a.2.cmp(&b.2))
                    .then_with(|| a.3.cmp(&b.3))
            });
            if ids_only {
                let ids: Vec<String> = rows.into_iter().map(|r| r.3).collect();
                let count = ids.len();
                Ok(json!({ "ids": ids, "count": count, "issues": issues }))
            } else {
                let list: Vec<Value> = rows.into_iter().map(|r| r.4).collect();
                let count = list.len();
                Ok(json!({ "assets": list, "count": count, "issues": issues }))
            }
        }
        Commands::Show { asset_id } => {
            ops.dispatch("asset_detail", json!({ "asset_id": normalize_asset_id(&asset_id)? }))
        }
        Commands::Create {
            kind,
            slug,
            file,
            meta,
        } => {
            let content = read_input_text(&file)?;
            ops.dispatch(
                "asset_save",
                json!({
                    "kind": normalize_kind(&kind)?,
                    "slug": slug,
                    "content": content,
                    "category": meta.category,
                    "tags": meta.tags,
                    "summary": meta.summary,
                    "group": meta.group,
                }),
            )
        }
        Commands::Batch { file } => {
            let text = read_input_text(&file)?;
            let mut payload: Value =
                serde_json::from_str(&text).map_err(|e| format!("批量资源 JSON 无效：{e}"))?;
            if !payload.is_object() {
                return Err("批量资源 JSON 必须为对象".into());
            }
            if let Some(items) = payload.get_mut("items").and_then(Value::as_array_mut) {
                for item in items {
                    if let Some(obj) = item.as_object_mut() {
                        if obj.get("kind").and_then(Value::as_str) == Some("agent") {
                            obj.insert("kind".into(), Value::String("subagent".into()));
                        }
                    }
                }
            }
            ops.dispatch("asset_create_batch", payload)
        }
        Commands::Import {
            kind,
            path,
            slug,
            meta,
        } => {
            let k = normalize_kind(&kind)?;
            let ext_path = catalog::external_path(Path::new(&path))?;
            if k == "skill" {
                catalog::require_file(&ext_path.join("SKILL.md"))?;
            } else {
                catalog::require_file(&ext_path)?;
            }
            let resolved_slug = match slug {
                Some(s) => s,
                None => {
                    let scanned = ops.dispatch(
                        "scan",
                        json!({ "path": ext_path.to_string_lossy(), "kind": k }),
                    )?;
                    let first = scanned
                        .as_array()
                        .and_then(|a| a.first())
                        .ok_or_else(|| "未找到可导入的资源".to_string())?;
                    let err = first.get("error").and_then(Value::as_str).unwrap_or("");
                    if !err.is_empty() {
                        return Err(err.to_string());
                    }
                    first
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string()
                }
            };
            ops.dispatch(
                "import_asset",
                json!({
                    "path": ext_path.to_string_lossy(),
                    "kind": k,
                    "slug": resolved_slug,
                    "category": meta.category,
                    "tags": meta.tags,
                    "summary": meta.summary,
                    "group": meta.group,
                }),
            )
        }
        Commands::Update {
            asset_id,
            file,
            updated_at,
        } => {
            let norm_id = normalize_asset_id(&asset_id)?;
            let (kind, slug) = catalog::parse_asset_key(&norm_id)?;
            let content = read_input_text(&file)?;
            let _guard = ops.hub.lock.acquire()?;
            let det = catalog::detail(&ops.hub.root, &norm_id)?;
            if det.asset.upstream.is_some() {
                return Err("已关联资源请向上游提交修改，再拉取更新".into());
            }
            ops.dispatch(
                "asset_save",
                json!({
                    "kind": kind,
                    "slug": slug,
                    "content": content,
                    "updated_at": updated_at,
                    "category": det.asset.category,
                    "tags": det.asset.tags,
                    "group": det.asset.group.unwrap_or_default(),
                }),
            )
        }
        Commands::Group {
            name,
            asset_ids,
            detach,
        } => {
            let mut ids = Vec::with_capacity(asset_ids.len());
            for raw in &asset_ids {
                ids.push(normalize_asset_id(raw)?);
            }
            let _guard = ops.hub.lock.acquire()?;
            let mut versions = Vec::with_capacity(ids.len());
            let mut has_upstream = false;
            for id in &ids {
                let det = catalog::detail(&ops.hub.root, id)?;
                if det.asset.upstream.is_some() {
                    has_upstream = true;
                }
                versions.push(json!({ "id": det.asset.id, "updated_at": det.asset.updated_at }));
            }
            if has_upstream && !detach {
                return Err("所选资源包含上游关联，转为本地维护请明确指定 --detach".into());
            }
            ops.dispatch(
                "resource_group",
                json!({
                    "assets": versions,
                    "action": "local",
                    "group": name,
                }),
            )
        }
        Commands::Targets => {
            let _guard = ops.hub.lock.acquire()?;
            let (assets, _) = catalog::inventory(&ops.hub.root)?;
            let targets = ops.hub.config.targets(false, Some(&assets))?;
            Ok(json!({ "targets": targets }))
        }
        Commands::Plan => {
            let state = ops.dispatch("workspace", json!({}))?;
            Ok(json!({
                "issues": state["issues"],
                "revision": state["revision"],
                "plan": state["plan"],
            }))
        }
        Commands::Apply { revision, keys } => {
            ops.dispatch("apply", json!({ "revision": revision, "keys": keys }))
        }
        Commands::Snapshot { output, commit } => {
            let abs = catalog::absolute_path(&output);
            ops.hub.snapshot(&abs, &commit)?;
            Ok(json!({
                "output": abs.to_string_lossy(),
                "commit": commit,
            }))
        }
        Commands::Assign {
            ids,
            target,
            tool,
            group,
            subscribe,
            remove,
            dry_run,
        } => {
            if !is_valid_tool(&tool) {
                return Err(format!("未知工具：{tool}"));
            }
            if ids.is_empty() && group.is_none() {
                return Err("请指定资源 ID 或 --group 分组".into());
            }
            if subscribe && group.is_none() {
                return Err("--subscribe 需要配合 --group 指定要自动纳入的分组".into());
            }
            let _guard = ops.hub.lock.acquire()?;
            let (assets, issues) = catalog::inventory(&ops.hub.root)?;
            if !issues.is_empty() {
                return Err("资源库有校验错误，请先运行 list 检查".into());
            }
            let targets = ops.hub.config.targets(false, Some(&assets))?;
            let Some(tgt) = targets.iter().find(|t| t.id == target) else {
                return Err(format!("作用域不存在：{target}"));
            };

            if subscribe {
                let groups = compute_groups(&assets);
                let grp = resolve_group(&groups, group.as_deref().unwrap())?;
                let gkey = grp.key.clone();
                let prev_direct = tgt.direct_assignments.clone();
                let prev_groups = tgt.group_assignments.clone();
                let mut cur_set: BTreeSet<String> =
                    prev_groups.get(&tool).cloned().unwrap_or_default().into_iter().collect();
                if remove {
                    cur_set.remove(&gkey);
                } else {
                    cur_set.insert(gkey.clone());
                }
                let next_tool_groups: Vec<String> = cur_set.into_iter().collect();
                if !dry_run && prev_groups.get(&tool) != Some(&next_tool_groups) {
                    let mut next_ga = prev_groups.clone();
                    next_ga.insert(tool.clone(), next_tool_groups.clone());
                    let mut req_map = serde_json::Map::new();
                    req_map.insert("key".into(), json!(target));
                    req_map.insert("previous".into(), json!(prev_direct));
                    req_map.insert("previous_groups".into(), json!(prev_groups));
                    req_map.insert("group_assignments".into(), json!(next_ga));
                    for (tk, tv) in &prev_direct {
                        req_map.insert(tk.clone(), json!(tv));
                    }
                    ops.dispatch("assign", Value::Object(req_map))?;
                }
                let after_targets = ops.hub.config.targets(false, Some(&assets))?;
                let after = after_targets
                    .iter()
                    .find(|t| t.id == target)
                    .unwrap_or(tgt);
                let assigned_count = after
                    .assignments
                    .get(&tool)
                    .map(Vec::len)
                    .unwrap_or(0);
                return Ok(json!({
                    "target": target,
                    "tool": tool,
                    "dry_run": dry_run,
                    "subscribed_group": if remove { Value::Null } else { json!(gkey) },
                    "unsubscribed_group": if remove { json!(gkey) } else { Value::Null },
                    "group_assignments": next_tool_groups,
                    "assigned_count": assigned_count,
                }));
            }

            let members = match group {
                Some(ref g) => group_members(&assets, g)?,
                None => Vec::new(),
            };
            let mut wanted_ids: BTreeSet<String> = BTreeSet::new();
            for raw in &ids {
                wanted_ids.insert(normalize_asset_id(raw)?);
            }
            let skipped: Vec<String> = members
                .iter()
                .filter(|a| a.kind == "subagent" && tool != "codex")
                .map(|a| a.id.clone())
                .collect();
            let skipped_set: BTreeSet<&str> = skipped.iter().map(String::as_str).collect();
            for a in &members {
                if !skipped_set.contains(a.id.as_str()) {
                    wanted_ids.insert(a.id.clone());
                }
            }
            if wanted_ids.is_empty()
                || (tool != "codex" && wanted_ids.iter().any(|k| k.starts_with("subagent/")))
            {
                return Err("Subagent 仅支持 Codex，请选择兼容的资源".into());
            }
            let known: BTreeSet<String> = assets.iter().map(|a| a.id.clone()).collect();
            let unknown: Vec<String> = wanted_ids.difference(&known).cloned().collect();
            if !unknown.is_empty() && !remove {
                return Err(format!("资源不存在：{}", unknown.join("、")));
            }

            let previous = tgt.direct_assignments.clone();
            let current: BTreeSet<String> =
                previous.get(&tool).cloned().unwrap_or_default().into_iter().collect();
            let updated: BTreeSet<String> = if remove {
                current.difference(&wanted_ids).cloned().collect()
            } else {
                current.union(&wanted_ids).cloned().collect()
            };
            let added: Vec<String> = updated.difference(&current).cloned().collect();
            let removed: Vec<String> = current.difference(&updated).cloned().collect();

            if current != updated && !dry_run {
                let mut req_map = serde_json::Map::new();
                req_map.insert("key".into(), json!(target));
                req_map.insert("previous".into(), json!(previous));
                req_map.insert("previous_groups".into(), json!(tgt.group_assignments));
                for (tk, tv) in &previous {
                    req_map.insert(tk.clone(), json!(tv));
                }
                let updated_vec: Vec<String> = updated.iter().cloned().collect();
                req_map.insert(tool.clone(), json!(updated_vec));
                ops.dispatch("assign", Value::Object(req_map))?;
            }
            let eff_cur: BTreeSet<String> = tgt
                .assignments
                .get(&tool)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .collect();
            let removed_set: BTreeSet<String> = removed.iter().cloned().collect();
            let assigned_count = updated
                .union(&eff_cur)
                .filter(|id| !removed_set.contains(*id))
                .count();

            Ok(json!({
                "target": target,
                "tool": tool,
                "dry_run": dry_run,
                "added": added,
                "removed": removed,
                "skipped": skipped,
                "assigned_count": assigned_count,
            }))
        }
        Commands::Upstream {
            action,
            kind,
            group,
            yes,
        } => {
            let apply_changes = action == "pull";
            if apply_changes && !yes {
                return Err("拉取将覆盖本地差异。检查范围后使用 --yes 确认".into());
            }
            let norm_kind = normalize_kind(&kind)?;
            let scoped_assets = {
                let _guard = ops.hub.lock.acquire()?;
                let (assets, issues) = catalog::inventory(&ops.hub.root)?;
                if !issues.is_empty() {
                    return Err("资源库有校验错误，请先运行 list 检查".into());
                }
                match group {
                    Some(ref g) => group_members(&assets, g)?,
                    None => assets,
                }
            };

            let mut batches: BTreeMap<(String, String, String), (BTreeSet<String>, Vec<String>)> =
                BTreeMap::new();
            for asset in &scoped_assets {
                let Some(ref src) = asset.upstream else {
                    continue;
                };
                if asset.kind != norm_kind {
                    continue;
                }
                let entry = batches
                    .entry((src.provider.clone(), src.repo.clone(), src.git_ref.clone()))
                    .or_insert_with(|| (BTreeSet::new(), Vec::new()));
                entry.0.insert(src.channel.clone());
                entry.1.push(asset.id.clone());
            }
            if group.is_some() && batches.is_empty() {
                return Err("该分组没有选定类型的上游资源".into());
            }

            let mut results = Vec::new();
            let mut failed = 0usize;
            for ((provider, repo, git_ref), (channels, asset_ids)) in batches {
                let ch_vec: Vec<String> = channels.into_iter().collect();
                match ops.dispatch(
                    "upstream_batch",
                    json!({
                        "kind": norm_kind,
                        "provider": provider,
                        "repo": repo,
                        "ref": git_ref,
                        "apply": apply_changes,
                        "channels": ch_vec,
                        "asset_ids": asset_ids,
                    }),
                ) {
                    Ok(mut resp) => {
                        if let Some(grps) = resp.get("groups").and_then(Value::as_array) {
                            failed += grps
                                .iter()
                                .filter(|r| {
                                    r.get("error")
                                        .and_then(Value::as_str)
                                        .is_some_and(|s| !s.is_empty())
                                })
                                .count();
                        }
                        if let Some(obj) = resp.as_object_mut() {
                            obj.insert("kind".into(), json!(norm_kind));
                            obj.insert("provider".into(), json!(provider));
                            obj.insert("repo".into(), json!(repo));
                            obj.insert("ref".into(), json!(git_ref));
                        }
                        results.push(resp);
                    }
                    Err(err) => {
                        failed += 1;
                        results.push(json!({
                            "kind": norm_kind,
                            "provider": provider,
                            "repo": repo,
                            "ref": git_ref,
                            "error": err,
                        }));
                    }
                }
            }
            Ok(json!({
                "kind": norm_kind,
                "apply": apply_changes,
                "sources": results,
                "failed": failed,
            }))
        }
        Commands::Hook { action } => match action {
            HookAction::Record { .. } => unreachable!(),
            HookAction::Status => ops.dispatch("hooks_status", json!({})),
            HookAction::Bind { tool, yes } => {
                if !yes {
                    return Err("绑定 Hook 将修改对应工具配置。核对 status 后使用 --yes 确认".into());
                }
                ops.dispatch("hooks_bind", json!({ "tool": tool }))
            }
            HookAction::Unbind { tool, yes } => {
                if !yes {
                    return Err("解绑 Hook 将移除 LocalSkillHub 托管条目。请使用 --yes 确认".into());
                }
                ops.dispatch("hooks_unbind", json!({ "tool": tool }))
            }
            HookAction::UnbindAll { yes } => {
                if !yes {
                    return Err("全部解绑将移除所有由 LocalSkillHub 托管的 Hook。请使用 --yes 确认".into());
                }
                ops.dispatch("hooks_unbind_all", json!({}))
            }
        },
        Commands::Export {
            output,
            include_secrets,
            include_devices,
        } => {
            let abs = catalog::absolute_path(&output);
            ops.dispatch(
                "bundle_export",
                json!({
                    "path": abs.to_string_lossy(),
                    "include_secrets": include_secrets,
                    "include_devices": include_devices,
                }),
            )
        }
        Commands::ImportBundle {
            path,
            mode,
            overwrite,
            import_secrets,
            preview,
            yes,
        } => {
            let abs = catalog::absolute_path(&path);
            if preview {
                return ops.dispatch("bundle_preview", json!({ "path": abs.to_string_lossy() }));
            }
            if !yes {
                return Err("导入迁移包将更新资源库（可先用 --preview 查看变更）。确认后请添加 --yes".into());
            }
            ops.dispatch(
                "bundle_import",
                json!({
                    "path": abs.to_string_lossy(),
                    "mode": mode,
                    "overwrite_conflicts": overwrite,
                    "import_secrets": import_secrets,
                }),
            )
        }
        Commands::Prompt { action } => match action {
            PromptAction::Status { target } => {
                ops.dispatch("prompts_status", json!({ "target_id": target }))
            }
            PromptAction::Save {
                tool,
                file,
                target,
                no_sync,
            } => {
                let content = read_input_text(&file)?;
                ops.dispatch(
                    "prompt_save",
                    json!({
                        "target_id": target,
                        "tool": tool,
                        "content": content,
                        "sync_to_disk": !no_sync,
                    }),
                )
            }
            PromptAction::Import {
                tool,
                target,
                overwrite,
            } => ops.dispatch(
                "prompt_import",
                json!({
                    "target_id": target,
                    "tool": tool,
                    "overwrite": overwrite,
                }),
            ),
            PromptAction::Sync { tool, target, yes } => {
                if !yes {
                    return Err("同步默认提示词将写入工具配置文件。请使用 --yes 确认".into());
                }
                ops.dispatch(
                    "prompt_sync",
                    json!({
                        "target_id": target,
                        "tool": tool,
                    }),
                )
            }
            PromptAction::Remove {
                tool,
                target,
                remove_disk,
                yes,
            } => {
                if !yes {
                    return Err("移除提示词请使用 --yes 确认".into());
                }
                ops.dispatch(
                    "prompt_remove",
                    json!({
                        "target_id": target,
                        "tool": tool,
                        "remove_disk": remove_disk,
                    }),
                )
            }
        },
        Commands::Mcp { action } => match action {
            McpAction::Status { target } => {
                ops.dispatch("mcp_status", json!({ "target_id": target }))
            }
            McpAction::Scan { target } => {
                ops.dispatch("mcp_scan", json!({ "target_id": target }))
            }
            McpAction::Assign {
                slugs,
                tool,
                target,
            } => ops.dispatch(
                "mcp_assign",
                json!({
                    "target_id": target,
                    "tool": tool,
                    "slugs": slugs,
                }),
            ),
            McpAction::Sync { tool, target, yes } => {
                if !yes {
                    return Err("同步 MCP 将增量更新工具配置文件。请使用 --yes 确认".into());
                }
                ops.dispatch(
                    "mcp_sync",
                    json!({
                        "target_id": target,
                        "tool": tool,
                    }),
                )
            }
            McpAction::Remove { slug, yes } => {
                if !yes {
                    return Err("删除 MCP 服务请使用 --yes 确认".into());
                }
                ops.dispatch("mcp_remove", json!({ "slug": slug }))
            }
        },
        Commands::Plugin { action } => match action {
            PluginAction::Status { target } => {
                ops.dispatch("plugins_status", json!({ "target_id": target }))
            }
            PluginAction::Scan { target, path } => ops.dispatch(
                "plugin_scan",
                json!({
                    "target_id": target,
                    "path": path,
                }),
            ),
            PluginAction::Import {
                path,
                slug,
                description,
                tags,
                source_tool,
                assign_target,
            } => ops.dispatch(
                "plugin_import",
                json!({
                    "path": path,
                    "slug": slug,
                    "description": description,
                    "tags": tags,
                    "source_tool": source_tool,
                    "assign_target": assign_target,
                }),
            ),
            PluginAction::Create {
                slug,
                format,
                name,
                description,
                tags,
            } => ops.dispatch(
                "plugin_create",
                json!({
                    "slug": slug,
                    "format": format,
                    "name": name,
                    "description": description,
                    "tags": tags,
                }),
            ),
            PluginAction::Assign {
                slugs,
                tool,
                target,
            } => ops.dispatch(
                "plugin_assign",
                json!({
                    "target_id": target,
                    "tool": tool,
                    "slugs": slugs,
                }),
            ),
            PluginAction::Sync {
                tool,
                target,
                adopt,
                yes,
            } => {
                if !yes {
                    return Err("同步 Plugin 软链接请使用 --yes 确认".into());
                }
                ops.dispatch(
                    "plugin_sync",
                    json!({
                        "target_id": target,
                        "tool": tool,
                        "allow_adopt": adopt,
                    }),
                )
            }
            PluginAction::Remove { slug, yes } => {
                if !yes {
                    return Err("删除 Plugin 请使用 --yes 确认".into());
                }
                ops.dispatch("plugin_remove", json!({ "slug": slug }))
            }
        },
        Commands::Order { action } => match action {
            OrderAction::Status => ops.dispatch("order_status", json!({})),
            OrderAction::Tools { tools } => {
                for t in &tools {
                    if !is_valid_tool(t.trim()) {
                        return Err(format!("未知工具：{t}"));
                    }
                }
                ops.dispatch("order_save", json!({ "tools": tools }))
            }
            OrderAction::Hide { tools } => {
                for t in &tools {
                    if !is_valid_tool(t.trim()) {
                        return Err(format!("未知工具：{t}"));
                    }
                }
                let cur = ops.hub.config.order().unwrap_or_default();
                let mut set: BTreeSet<String> = cur.hidden_tools.into_iter().collect();
                for t in tools {
                    set.insert(t.trim().to_string());
                }
                let list: Vec<String> = set.into_iter().collect();
                ops.dispatch("order_save", json!({ "hidden_tools": list }))
            }
            OrderAction::Show { tools, all } => {
                if all {
                    return ops.dispatch("order_save", json!({ "reset": "hidden_tools" }));
                }
                if tools.is_empty() {
                    return Err("请指定要恢复显示的工具 ID，或添加 --all 显示全部工具".into());
                }
                for t in &tools {
                    if !is_valid_tool(t.trim()) {
                        return Err(format!("未知工具：{t}"));
                    }
                }
                let remove_set: BTreeSet<String> =
                    tools.into_iter().map(|t| t.trim().to_string()).collect();
                let cur = ops.hub.config.order().unwrap_or_default();
                let list: Vec<String> = cur
                    .hidden_tools
                    .into_iter()
                    .filter(|t| !remove_set.contains(t))
                    .collect();
                ops.dispatch("order_save", json!({ "hidden_tools": list }))
            }
            OrderAction::Assets { ids } => {
                let mut norm = Vec::with_capacity(ids.len());
                for raw in &ids {
                    norm.push(normalize_asset_id(raw)?);
                }
                ops.dispatch("order_save", json!({ "assets": norm }))
            }
            OrderAction::Groups { keys } => ops.dispatch("order_save", json!({ "groups": keys })),
            OrderAction::Mcp { slugs } => ops.dispatch("order_save", json!({ "mcp": slugs })),
            OrderAction::Plugins { slugs } => ops.dispatch("order_save", json!({ "plugins": slugs })),
            OrderAction::Reset { scope } => ops.dispatch("order_save", json!({ "reset": scope })),
        },
        Commands::Call {
            operation,
            file,
            yes,
        } => {
            if !ALL_OPERATIONS.contains(&operation.as_str()) {
                return Err("未知操作。使用 schema 列出所有操作".into());
            }
            if !READ_ONLY_OPERATIONS.contains(&operation.as_str()) && !yes {
                return Err(format!("{operation} 需要明确指定 --yes"));
            }
            let data = match file {
                Some(ref f) => {
                    let text = read_input_text(f)?;
                    serde_json::from_str::<Value>(&text)
                        .map_err(|e| format!("JSON 输入无效：{e}"))?
                }
                None => json!({}),
            };
            ops.dispatch(&operation, data)
        }
    }
}
