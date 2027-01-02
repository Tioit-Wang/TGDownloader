#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

#[tauri::command]
fn desktop_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

mod mpv;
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
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                mpv::unload(window.label());
            }
        })
        .on_page_load(|view, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                mpv::unload(view.label());
            }
        })
        .manage(tg_downloader::media::video::LocalPlayback::default())
        .setup(move |app| {
            #[cfg(unix)]
            let Some(instance) = shell::claim(app.handle())? else {
                app.handle().exit(0);
                return Ok(());
            };
            tg_downloader::journal::init(app.handle());
            tg_downloader::login::recover_logout(app.handle())?;
            shell::install(app, instance)?;
            tg_downloader::links::cadence::start(app.handle().clone())?;
            tg_downloader::links::download::start_dispatch(app.handle().clone());
            // Legacy schedules are not an authorization to run v1.1 subscriptions.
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
            mpv::mpv_open,
            mpv::mpv_frame,
            mpv::mpv_control,
            mpv::mpv_stop,
            tg_downloader::network::network_totals,
            tg_downloader::web::web_control,
            tg_downloader::media::duration::index_duration,
            tg_downloader::media::repair::repair_index,
            tg_downloader::media::stats::download_stats,
            tg_downloader::media::media_page,
            tg_downloader::media::media_groups,
            tg_downloader::media::media_action,
            tg_downloader::bot::bot_control,
            tg_downloader::proxy::test_proxy,
            tg_downloader::links::download::open_message,
            tg_downloader::links::preview_links,
            tg_downloader::links::browse::enqueue_group,
            tg_downloader::links::browse::preview_video,
            tg_downloader::links::browse::coverage::playback_coverage,
            tg_downloader::links::browse::frames::preview_frame,
            tg_downloader::links::browse::media_covers,
            tg_downloader::links::browse::cancel_covers,
            tg_downloader::links::browse::comparison_wait,
            tg_downloader::links::download::download_preview,
            tg_downloader::links::download::queue_action,
            tg_downloader::links::download::download_quota,
            tg_downloader::links::download::volume_settings,
            tg_downloader::links::download::settings::quota_file,
            tg_downloader::links::download::remove::remove_completed,
            tg_downloader::links::download::run_queue,
            tg_downloader::login::logout::login_state,
            tg_downloader::login::logout::discard_login,
            tg_downloader::login::logout::save_proxy,
            tg_downloader::workspace::pick_root,
            tg_downloader::workspace::list_groups,
            tg_downloader::storage::tracking::tracking_list,
            tg_downloader::storage::tracking::tracking_add,
            tg_downloader::storage::catalog::feed::catalog_feed,
            tg_downloader::storage::catalog::search::catalog_search,
            tg_downloader::storage::catalog::search::catalog_preferences,
            tg_downloader::storage::preview_cache::preview_cache,
            tg_downloader::storage::preview_cache::preview_usage,
            tg_downloader::storage::preview_cache::preview_migrate,
            tg_downloader::storage::preview_cache::preview_cleanup,
            tg_downloader::storage::dispatch::idle_dispatch,
            tg_downloader::storage::playback::report_playback,
            tg_downloader::storage::playback::idle_limit,
            tg_downloader::storage::playback::set_idle_limit,
            tg_downloader::media::duplicates::media_duplicates,
            tg_downloader::media::duplicates::media_copy_folder,
            tg_downloader::media::save_copy::save_media_copy,
            tg_downloader::storage::sync_center::sync_center,
            tg_downloader::storage::sync_center::background_activity,
            tg_downloader::links::download::automatic::transfer_policy,
            tg_downloader::links::cadence::cadence_head,
            tg_downloader::storage::sharing::sharing_policy,
            tg_downloader::storage::routing::review::subscription_review,
            tg_downloader::links::access::tracking_check,
            tg_downloader::links::nearby::catalog_nearby,
            tg_downloader::storage::catalog::anchor::catalog_anchor,
            tg_downloader::links::cadence::cadence_focus,
            tg_downloader::links::cadence::cadence_settings,
            tg_downloader::storage::discovery::activity::discovery_activity,
            tg_downloader::media::cleanup::media_duplicate_scan,
            tg_downloader::media::cleanup::media_cleanup_preview,
            tg_downloader::media::cleanup::media_cleanup_confirm,
            tg_downloader::links::discovery::discovery_state,
            tg_downloader::links::discovery::discovery_control,
            tg_downloader::links::discovery::discovery_tick,
            tg_downloader::links::discovery::watch::discovery_hints,
            tg_downloader::storage::tracking::visit::tracking_visit,
            tg_downloader::links::sync_all::sync_all,
            tg_downloader::storage::catalog::feed::catalog_local,
            tg_downloader::storage::catalog::feed::catalog_image,
            tg_downloader::storage::catalog::feed::catalog_folder,
            tg_downloader::storage::catalog::feed::catalog_latest,
            tg_downloader::media::video::catalog_release,
            tg_downloader::storage::tracking::tracking_prepare,
            tg_downloader::storage::tracking::manage::tracking_manage,
            tg_downloader::storage::tracking::grant::tracking_grant,
            tg_downloader::storage::favorites::favorite_group,
            tg_downloader::login::logout::logout_local,
            tg_downloader::login::begin_login,
            tg_downloader::login::answer_login
        ])
        .run(tauri::generate_context!())
        .expect("无法启动 TG Downloader 桌面应用");
}
