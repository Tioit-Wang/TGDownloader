#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

#[tauri::command]
fn desktop_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

mod shell;

fn main() {
    #[cfg(windows)]
    let instance = {
        let profile = tg_downloader::workspace::isolated_dir().expect("隔离目录初始化失败");
        if let Some(root) = &profile {
            // SAFETY: Windows-only entry point, before Tauri/WebView2 or worker threads start.
            unsafe { std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", root.join("WebView2")) };
        }
        let Some(instance) = shell::claim(&shell::instance_name(
            r"Local\app.tgdownloader.desktop.show",
            profile.as_deref(),
        ))
        .expect("无法建立单实例事件") else {
            return;
        };
        instance
    };
    tauri::Builder::default()
        .setup(move |app| {
            #[cfg(unix)]
            let Some(instance) = shell::claim(app.handle())? else {
                app.handle().exit(0);
                return Ok(());
            };
            tg_downloader::login::recover_logout(app.handle())?;
            shell::install(app, instance)?;
            tg_downloader::links::history::start_scheduler(app.handle().clone())?;
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("tgdvideo", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let main = shell::video_webview(ctx.webview_label());
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(tg_downloader::media::video::serve(&app, main, request));
            });
        })
        .plugin(tauri_plugin_dialog::init())
        .manage(tg_downloader::web::Service::default())
        .manage(tg_downloader::bot::Service::default())
        .manage(tg_downloader::links::Plans::default())
        .manage(tg_downloader::links::download::Queue::default())
        .manage(tg_downloader::workspace::Workspace::default())
        .manage(tg_downloader::login::Login::default())
        .invoke_handler(tauri::generate_handler![
            desktop_version,
            tg_downloader::web::web_control,
            tg_downloader::media::duration::index_duration,
            tg_downloader::media::repair::repair_index,
            tg_downloader::media::stats::download_stats,
            tg_downloader::media::media_page,
            tg_downloader::media::media_groups,
            tg_downloader::media::media_action,
            tg_downloader::bot::bot_control,
            tg_downloader::proxy::test_proxy,
            tg_downloader::links::history::scan_history,
            tg_downloader::links::history::subscriptions::subscription_action,
            tg_downloader::links::history::cancel_scan,
            tg_downloader::links::download::open_message,
            tg_downloader::links::preview_links,
            tg_downloader::links::browse::enqueue_group,
            tg_downloader::links::browse::preview_video,
            tg_downloader::links::browse::media_covers,
            tg_downloader::links::download::download_preview,
            tg_downloader::links::download::queue_action,
            tg_downloader::links::download::download_quota,
            tg_downloader::links::download::settings::quota_file,
            tg_downloader::links::download::remove::remove_completed,
            tg_downloader::links::download::run_queue,
            tg_downloader::login::logout::login_state,
            tg_downloader::login::logout::discard_login,
            tg_downloader::login::logout::save_proxy,
            tg_downloader::workspace::pick_root,
            tg_downloader::workspace::list_groups,
            tg_downloader::storage::favorites::favorite_group,
            tg_downloader::login::logout::logout_local,
            tg_downloader::login::begin_login,
            tg_downloader::login::answer_login
        ])
        .run(tauri::generate_context!())
        .expect("无法启动 TG Downloader 桌面应用");
}
