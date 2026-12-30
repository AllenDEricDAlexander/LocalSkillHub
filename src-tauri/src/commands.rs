use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use tauri::{AppHandle, State, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;

use crate::workspace::Workspace;

pub type Session = Mutex<Workspace>;

struct InflightGuard(std::sync::Arc<std::sync::atomic::AtomicUsize>);
impl Drop for InflightGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[tauri::command]
pub async fn hub(
    state: State<'_, Session>,
    operation: String,
    data: Value,
) -> Result<Value, String> {
    let (ops, inflight) = state.lock().unwrap().prepare()?;
    tokio::task::spawn_blocking(move || {
        let _guard = InflightGuard(inflight);
        ops.dispatch(&operation, data)
    })
    .await
    .map_err(|_| "本地操作未能完成，请刷新资源库".to_string())?
}

async fn select(window: WebviewWindow, kind: &str) -> Result<Option<PathBuf>, String> {
    let picker = window.dialog().file().set_parent(&window);
    let (sender, receiver) = oneshot::channel();
    let respond = move |file: Option<FilePath>| {
        let _ = sender.send(file);
    };
    match kind {
        "workspace" => picker
            .set_title("选择 LocalSkillHub 资源库根目录")
            .pick_folder(respond),
        "folder" => picker.set_title("选择目录").pick_folder(respond),
        "toml" | "agent_file" => picker
            .set_title("选择 Subagent 定义文件 (.toml / .md)")
            .add_filter("Agent Definition (.toml, .md)", &["toml", "md"])
            .pick_file(respond),
        "plugin_file" => picker
            .set_title("选择单文件脚本插件")
            .add_filter("Script Plugin", &["js", "ts", "mjs"])
            .pick_file(respond),
        "zip" => picker
            .set_title("选择 LocalSkillHub 迁移包 (.zip)")
            .add_filter("ZIP 迁移包", &["zip"])
            .pick_file(respond),
        "save_zip" => {
            let today = chrono::Utc::now().format("%Y%m%d");
            picker
                .set_title("导出 LocalSkillHub 迁移包")
                .set_file_name(format!("localskillhub-backup-{today}.zip"))
                .add_filter("ZIP 迁移包", &["zip"])
                .save_file(respond);
        }
        "new_workspace" => picker
            .set_title("选择用于新建本地资源库的目录")
            .pick_folder(respond),
        _ => return Err("不支持的选择类型".into()),
    }
    receiver
        .await
        .map_err(|_| "未能打开系统选择窗口")?
        .map(|file| file.into_path().map_err(|err| err.to_string()))
        .transpose()
}

#[tauri::command]
pub async fn pick_path(window: WebviewWindow, kind: String) -> Result<Option<PathBuf>, String> {
    select(window, &kind).await
}

#[tauri::command]
pub async fn choose_workspace(
    window: WebviewWindow,
    state: State<'_, Session>,
) -> Result<Option<PathBuf>, String> {
    let Some(path) = select(window, "workspace").await? else {
        return Ok(None);
    };
    state.lock().unwrap().choose(&path).map(Some)
}

#[tauri::command]
pub async fn create_local_workspace(
    window: WebviewWindow,
    state: State<'_, Session>,
) -> Result<Option<PathBuf>, String> {
    let Some(path) = select(window, "new_workspace").await? else {
        return Ok(None);
    };
    let initialized = tokio::task::spawn_blocking(move || crate::bundle::init_local_workspace(&path))
        .await
        .map_err(|_| "初始化本地资源库失败".to_string())??;
    state.lock().unwrap().choose(&initialized).map(Some)
}

#[tauri::command]
pub async fn restore_workspace_bundle(
    window: WebviewWindow,
    state: State<'_, Session>,
) -> Result<Option<PathBuf>, String> {
    let Some(zip_path) = select(window.clone(), "zip").await? else {
        return Ok(None);
    };
    let Some(folder_path) = select(window, "new_workspace").await? else {
        return Ok(None);
    };
    let restored = tokio::task::spawn_blocking(move || {
        crate::bundle::init_workspace_from_bundle(&folder_path, &zip_path, true)
    })
    .await
    .map_err(|_| "从迁移包恢复资源库失败".to_string())??;
    state.lock().unwrap().choose(&restored).map(Some)
}

#[tauri::command]
pub async fn show_folder(
    app: AppHandle,
    state: State<'_, Session>,
    path: String,
) -> Result<(), String> {
    let folder = state.lock().unwrap().folder(Path::new(&path))?;
    app.opener()
        .open_path(folder.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string())
}

pub fn source_url(input: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(input).map_err(|_| "来源地址无效")?;
    if url.scheme() != "https"
        || !matches!(url.host_str(), Some("github.com" | "skillhub.cn"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err("只能打开 GitHub 或 SkillHub 的 HTTPS 来源地址".into());
    }
    Ok(url)
}

#[tauri::command]
pub async fn open_source(app: AppHandle, url: String) -> Result<(), String> {
    app.opener()
        .open_url(source_url(&url)?.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn copy_text(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard().write_text(text).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_open_supported_upstreams() {
        for url in [
            "https://github.com/owner/repo",
            "https://skillhub.cn/skills/@org/name",
        ] {
            assert!(source_url(url).is_ok());
        }
        for url in [
            "file:///tmp/test",
            "http://github.com",
            "https://github.com@other.com",
            "https://other.com@github.com",
            "https://github.com:8080",
            "https://github.com.example.org",
        ] {
            assert!(source_url(url).is_err());
        }
    }
}
