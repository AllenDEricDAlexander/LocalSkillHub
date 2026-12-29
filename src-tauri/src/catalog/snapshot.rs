use rusqlite::{params, Connection};
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

use crate::config::tool_profiles::TOOLS;
use crate::config::TargetInfo;

use super::*;

pub fn export_snapshot(
    root: &Path,
    targets: &[TargetInfo],
    destination: &Path,
    commit: &str,
) -> Result<(), String> {
    let (assets, issues) = inventory(root)?;
    if !issues.is_empty() {
        return Err(format!("资源库包含无效资源：{}", issues.join("; ")));
    }
    let destination = absolute_path(destination);
    assert_real_path(&destination, true)?;
    if destination.exists() {
        require_file(&destination)?;
    }
    let parent = destination
        .parent()
        .ok_or_else(|| "缺少快照输出父目录".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = tempfile::Builder::new()
        .prefix(".catalog-")
        .suffix(".sqlite")
        .tempfile_in(parent)
        .map_err(|e| e.to_string())?;
    let temp_path = tmp.into_temp_path();
    let res = (|| -> Result<(), String> {
        let mut conn = Connection::open(&temp_path).map_err(|e| e.to_string())?;
        let supported_tools = TOOLS
            .iter()
            .map(|t| format!("'{t}'"))
            .collect::<Vec<_>>()
            .join(", ");
        conn.execute_batch(&format!(
            "PRAGMA foreign_keys = ON;
             PRAGMA user_version = {SCHEMA_VERSION};
             CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE categories (name TEXT PRIMARY KEY);
             CREATE TABLE assets (
                 id TEXT PRIMARY KEY, kind TEXT NOT NULL, slug TEXT NOT NULL,
                 name TEXT NOT NULL, description TEXT NOT NULL,
                 category TEXT NOT NULL REFERENCES categories(name),
                 tags TEXT NOT NULL, origin TEXT NOT NULL, origin_tags TEXT NOT NULL,
                 imported_scope TEXT NOT NULL, summary TEXT NOT NULL, upstream TEXT NOT NULL,
                 source TEXT NOT NULL, updated_at TEXT NOT NULL,
                 files INTEGER NOT NULL
             );
             CREATE TABLE targets (id TEXT PRIMARY KEY, name TEXT NOT NULL);
             CREATE TABLE assignments (
                 target_id TEXT NOT NULL REFERENCES targets(id),
                 tool TEXT NOT NULL CHECK(tool IN ({supported_tools})),
                 asset_id TEXT NOT NULL REFERENCES assets(id),
                 PRIMARY KEY(target_id, tool, asset_id)
             );"
        ))
        .map_err(|e| format!("无法生成目录快照：{e}"))?;

        let tx = conn
            .transaction()
            .map_err(|e| format!("无法生成目录快照：{e}"))?;
        tx.execute(
            "INSERT INTO metadata VALUES (?1, ?2)",
            params!["schema_version", SCHEMA_VERSION.to_string()],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO metadata VALUES (?1, ?2)",
            params!["commit", commit],
        )
        .map_err(|e| e.to_string())?;

        let categories: BTreeSet<String> = assets.iter().map(|a| a.category.clone()).collect();
        for cat in categories {
            tx.execute("INSERT INTO categories VALUES (?1)", params![cat])
                .map_err(|e| e.to_string())?;
        }
        for asset in &assets {
            let tags_json = serde_json::to_string(&asset.tags).map_err(|e| e.to_string())?;
            let origin_tags_json =
                serde_json::to_string(&asset.origin_tags).map_err(|e| e.to_string())?;
            let upstream_json =
                serde_json::to_string(&asset.upstream).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO assets VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                params![
                    asset.id,
                    asset.kind,
                    asset.slug,
                    asset.name,
                    asset.description,
                    asset.category,
                    tags_json,
                    asset.origin,
                    origin_tags_json,
                    asset.imported_scope,
                    asset.summary,
                    upstream_json,
                    asset.source,
                    asset.updated_at,
                    asset.files as i64
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        for target in targets {
            tx.execute(
                "INSERT INTO targets VALUES (?1, ?2)",
                params![target.id, target.name],
            )
            .map_err(|e| e.to_string())?;
            for (tool, assigned) in &target.assignments {
                for aid in assigned {
                    tx.execute(
                        "INSERT INTO assignments VALUES (?1, ?2, ?3)",
                        params![target.id, tool, aid],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        drop(conn);
        fs::rename(&temp_path, &destination).map_err(|e| e.to_string())?;
        Ok(())
    })();
    if res.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    res
}

