pub mod bundle;
pub mod catalog;
pub mod cli;
pub mod commands;
pub mod config;
pub mod distribution;
pub mod mcp;
pub mod ops;
pub mod plugins;
pub mod prompts;
pub mod sync;
pub mod upstream;
pub mod usage;
pub mod workspace;

use std::path::PathBuf;
use std::sync::Mutex;
use tauri::Manager;
use workspace::Workspace;

pub fn run() {
    let context = tauri::generate_context!();
    // Dispatch before single-instance handling. A CLI call must not focus or
    // start a desktop window, even when the same bundle is already running.
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "cli" || arg == "--cli")
    {
        let code = cli::run_from_env(&context.config().identifier);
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
            commands::hub,
            commands::pick_path,
            commands::choose_workspace,
            commands::create_local_workspace,
            commands::restore_workspace_bundle,
            commands::show_folder,
            commands::open_source,
            commands::copy_text
        ])
        .build(context)
        .expect("无法启动 LocalSkillHub");

    app.run(|_app, _event| {});
}
