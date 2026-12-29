#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

pub mod hub;
mod workspace;

use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;
use workspace::Workspace;

type Session = Mutex<Workspace>;

struct InflightGuard(std::sync::Arc<std::sync::atomic::AtomicUsize>);
impl Drop for InflightGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[tauri::command]
async fn hub(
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
        "toml" => picker
            .set_title("选择 Codex Subagent")
            .add_filter("TOML", &["toml"])
            .pick_file(respond),
        _ => return Err("不支持的选择类型".into()),
    }
    receiver
        .await
        .map_err(|_| "未能打开系统选择窗口")?
        .map(|file| file.into_path().map_err(|err| err.to_string()))
        .transpose()
}

#[tauri::command]
async fn pick_path(window: WebviewWindow, kind: String) -> Result<Option<PathBuf>, String> {
    select(window, &kind).await
}

#[tauri::command]
async fn choose_workspace(
    window: WebviewWindow,
    state: State<'_, Session>,
) -> Result<Option<PathBuf>, String> {
    let Some(path) = select(window, "workspace").await? else {
        return Ok(None);
    };
    state.lock().unwrap().choose(&path).map(Some)
}

#[tauri::command]
async fn show_folder(
    app: AppHandle,
    state: State<'_, Session>,
    path: String,
) -> Result<(), String> {
    let folder = state.lock().unwrap().folder(Path::new(&path))?;
    app.opener()
        .open_path(folder.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string())
}

fn source_url(input: &str) -> Result<tauri::Url, String> {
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
async fn open_source(app: AppHandle, url: String) -> Result<(), String> {
    app.opener()
        .open_url(source_url(&url)?.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn copy_text(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard().write_text(text).map_err(|e| e.to_string())
}

fn main() {
    let context = tauri::generate_context!();
    // Dispatch before single-instance handling. A CLI call must not focus or
    // start a desktop window, even when the same bundle is already running.
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "cli" || arg == "--cli")
    {
        let code = hub::cli::run_from_env(&context.config().identifier);
        std::process::exit(code);
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .setup(|app| {
            let file = app.path().app_config_dir()?.join("workspace.json");
            let mut args = std::env::args_os().skip(1);
            let explicit = args
                .find(|a| a == "--workspace")
                .and_then(|_| args.next())
                .map(PathBuf::from);
            app.manage(Mutex::new(Workspace::load(file, explicit)));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            hub,
            pick_path,
            choose_workspace,
            show_folder,
            open_source,
            copy_text
        ])
        .build(context)
        .expect("无法启动 LocalSkillHub");

    app.run(|_app, _event| {});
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
