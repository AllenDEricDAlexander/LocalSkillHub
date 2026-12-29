use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

use super::*;

fn read_defined_tags(root: &Path) -> Result<Vec<String>, String> {
    let path = repo_path(root, &["library", "tags.toml"])?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    require_file(&path)?;
    let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let val: toml::Value = toml::from_str(&raw).map_err(|e| e.to_string())?;
    let Some(tbl) = val.as_table() else {
        return Ok(Vec::new());
    };
    let Some(tags_val) = tbl.get("tags") else {
        return Ok(Vec::new());
    };
    let arr = tags_val
        .as_array()
        .ok_or_else(|| "library/tags.toml 中的 tags 必须为列表".to_string())?;
    let mut out = Vec::new();
    for item in arr {
        let s = item
            .as_str()
            .ok_or_else(|| "标签名称必须为字符串".to_string())?;
        let cleaned = clean_tag(s)?;
        if !out.contains(&cleaned) {
            out.push(cleaned);
        }
    }
    Ok(out)
}

pub fn list_tags(root: &Path, assets_opt: Option<&[Asset]>) -> Result<Vec<String>, String> {
    let root = check_root(root)?;
    let defined = read_defined_tags(&root)?;
    let owned_assets;
    let assets = match assets_opt {
        Some(a) => a,
        None => {
            owned_assets = inventory(&root)?.0;
            &owned_assets
        }
    };
    let mut combined: BTreeSet<String> = defined.into_iter().collect();
    for asset in assets {
        for tag in &asset.tags {
            let t = tag.trim();
            if !t.is_empty() {
                combined.insert(t.to_string());
            }
        }
    }
    let mut list: Vec<String> = combined.into_iter().collect();
    list.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| a.cmp(b)));
    Ok(list)
}

fn apply_tag_mutations(
    root: &Path,
    asset_updates: Vec<(Asset, Vec<String>)>,
    defined_tags: Option<Vec<String>>,
) -> Result<usize, String> {
    let mut planned: Vec<(PathBuf, Vec<u8>, Vec<u8>, String)> = Vec::new();
    for (asset, new_tags) in asset_updates {
        let meta_path = repo_path(root, &["library", &asset.kind, &asset.slug, "meta.toml"])?;
        require_file(&meta_path)?;
        let original = fs::read(&meta_path).map_err(|e| e.to_string())?;
        if let Some(replacement) =
            updated_meta_bytes(&meta_path, &asset.kind, &asset.category, &new_tags, None)?
        {
            planned.push((meta_path, original, replacement, asset.updated_at));
        }
    }
    let tags_path = repo_path(root, &["library", "tags.toml"])?;
    let had_tags_file = tags_path.exists();
    let old_tags_bytes = if had_tags_file {
        require_file(&tags_path)?;
        fs::read(&tags_path).map_err(|e| e.to_string())?
    } else {
        Vec::new()
    };

    let count = planned.len();
    let mut written: Vec<(PathBuf, Vec<u8>)> = Vec::new();
    let res = (|| -> Result<(), String> {
        for (meta_path, original, replacement, updated_at) in planned {
            atomic_write(&meta_path, &replacement, Some(&updated_at))?;
            written.push((meta_path, original));
        }
        if let Some(tags) = defined_tags {
            let mut cleaned = Vec::new();
            for t in tags {
                let c = clean_tag(&t)?;
                if !cleaned.contains(&c) {
                    cleaned.push(c);
                }
            }
            let mut tbl = toml::map::Map::new();
            tbl.insert(
                "tags".into(),
                toml::Value::Array(cleaned.into_iter().map(toml::Value::String).collect()),
            );
            let new_bytes = toml::to_string(&toml::Value::Table(tbl))
                .map_err(|e| e.to_string())?
                .into_bytes();
            if !had_tags_file || old_tags_bytes != new_bytes {
                if let Some(parent) = tags_path.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                atomic_write(&tags_path, &new_bytes, None)?;
            }
        }
        Ok(())
    })();

    if let Err(e) = res {
        for (meta_path, original) in written.into_iter().rev() {
            let _ = atomic_write(&meta_path, &original, None);
        }
        return Err(e);
    }
    Ok(count)
}

pub fn tag_create(root: &Path, name: &str, asset_ids: &[String]) -> Result<serde_json::Value, String> {
    let root = check_root(root)?;
    let clean_name = clean_tag(name)?;
    let mut targets = Vec::new();
    for aid in asset_ids {
        parse_asset_key(aid)?;
        if !targets.contains(aid) {
            targets.push(aid.clone());
        }
    }
    let defined = read_defined_tags(&root)?;
    let (assets, _) = inventory(&root)?;
    let by_id: HashMap<String, Asset> = assets.into_iter().map(|a| (a.id.clone(), a)).collect();
    let unknown: Vec<String> = targets
        .iter()
        .filter(|id| !by_id.contains_key(*id))
        .cloned()
        .collect();
    if !unknown.is_empty() {
        return Err(format!("未知资源：{}", unknown.join("、")));
    }
    let mut updates = Vec::new();
    for aid in &targets {
        let a = by_id.get(aid).unwrap();
        if !a.tags.contains(&clean_name) {
            let mut next = a.tags.clone();
            next.push(clean_name.clone());
            updates.push((a.clone(), next));
        }
    }
    let mut next_defined = defined;
    if !next_defined.contains(&clean_name) {
        next_defined.push(clean_name.clone());
    }
    let updated = apply_tag_mutations(&root, updates, Some(next_defined))?;
    Ok(serde_json::json!({
        "name": clean_name,
        "updated": updated,
        "tags": list_tags(&root, None)?,
    }))
}

pub fn tag_rename(root: &Path, old_name: &str, new_name: &str) -> Result<serde_json::Value, String> {
    let root = check_root(root)?;
    let clean_old = clean_tag(old_name)?;
    let clean_new = clean_tag(new_name)?;
    let defined = read_defined_tags(&root)?;
    let (assets, _) = inventory(&root)?;
    let mut updates = Vec::new();
    if clean_old != clean_new {
        for asset in assets {
            if asset.tags.contains(&clean_old) {
                let mut replaced = Vec::new();
                for t in &asset.tags {
                    let v = if t == &clean_old { &clean_new } else { t };
                    if !replaced.contains(v) {
                        replaced.push(v.clone());
                    }
                }
                updates.push((asset, replaced));
            }
        }
    }
    let next_defined = if defined.contains(&clean_old) {
        let mut list = Vec::new();
        for t in defined {
            let v = if t == clean_old {
                clean_new.clone()
            } else {
                t
            };
            if !list.contains(&v) {
                list.push(v);
            }
        }
        Some(list)
    } else {
        None
    };
    let updated = apply_tag_mutations(&root, updates, next_defined)?;
    Ok(serde_json::json!({
        "name": clean_new,
        "updated": updated,
        "tags": list_tags(&root, None)?,
    }))
}

pub fn tag_delete(root: &Path, name: &str) -> Result<serde_json::Value, String> {
    let root = check_root(root)?;
    let clean_name = clean_tag(name)?;
    let defined = read_defined_tags(&root)?;
    let (assets, _) = inventory(&root)?;
    let mut updates = Vec::new();
    for asset in assets {
        if asset.tags.contains(&clean_name) {
            let next: Vec<String> = asset
                .tags
                .iter()
                .filter(|t| *t != &clean_name)
                .cloned()
                .collect();
            updates.push((asset, next));
        }
    }
    let next_defined = if defined.contains(&clean_name) {
        Some(defined.into_iter().filter(|t| t != &clean_name).collect())
    } else {
        None
    };
    let updated = apply_tag_mutations(&root, updates, next_defined)?;
    Ok(serde_json::json!({
        "deleted": clean_name,
        "updated": updated,
        "tags": list_tags(&root, None)?,
    }))
}

pub fn tag_set_assets(
    root: &Path,
    name: &str,
    asset_ids: &[String],
) -> Result<serde_json::Value, String> {
    let root = check_root(root)?;
    let clean_name = clean_tag(name)?;
    let mut wanted = BTreeSet::new();
    for aid in asset_ids {
        parse_asset_key(aid)?;
        wanted.insert(aid.clone());
    }
    let defined = read_defined_tags(&root)?;
    let (assets, _) = inventory(&root)?;
    let known: BTreeSet<String> = assets.iter().map(|a| a.id.clone()).collect();
    let unknown: Vec<String> = wanted.difference(&known).cloned().collect();
    if !unknown.is_empty() {
        return Err(format!("未知资源：{}", unknown.join("、")));
    }
    let mut updates = Vec::new();
    for asset in assets {
        let has_tag = asset.tags.contains(&clean_name);
        let should_have = wanted.contains(&asset.id);
        if should_have && !has_tag {
            let mut next = asset.tags.clone();
            next.push(clean_name.clone());
            updates.push((asset, next));
        } else if !should_have && has_tag {
            let next = asset
                .tags
                .iter()
                .filter(|t| *t != &clean_name)
                .cloned()
                .collect();
            updates.push((asset, next));
        }
    }
    let mut next_defined = defined;
    if !next_defined.contains(&clean_name) {
        next_defined.push(clean_name.clone());
    }
    let updated = apply_tag_mutations(&root, updates, Some(next_defined))?;
    Ok(serde_json::json!({
        "name": clean_name,
        "updated": updated,
        "tags": list_tags(&root, None)?,
    }))
}

