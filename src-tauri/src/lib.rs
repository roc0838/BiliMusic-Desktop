#[cfg(target_os = "android")]
mod android_playback;
#[cfg(desktop)]
mod desktop_media;
mod domain;
#[cfg(desktop)]
mod floating_lyrics;
mod global_shortcuts;
mod infrastructure;
mod interface;
#[cfg(target_os = "ios")]
mod ios_playback;
#[cfg(desktop)]
mod mini_player;
#[cfg(any(target_os = "ios", target_os = "android", target_env = "ohos", test))]
mod native_playback;
#[cfg(target_env = "ohos")]
mod ohos_playback;
pub mod plugin_runtime;
mod sync;
#[cfg(desktop)]
mod tray_player;
mod window_lifecycle;
#[cfg(target_os = "windows")]
mod windows_taskbar;

use infrastructure::database::Database;
use infrastructure::media_proxy::MediaProxy;
use infrastructure::providers::bilibili::BilibiliProvider;
#[cfg(any(not(feature = "external-desktop-plugins"), test))]
use infrastructure::providers::hot_search::HotSearchProvider;
use infrastructure::providers::lrclib::LrclibProvider;
use infrastructure::providers::music_catalog::MusicCatalogProvider;
use infrastructure::repositories::auth::AuthRepository;
use tauri::Manager;

#[cfg(desktop)]
fn show_main_window(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.show();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .manage(infrastructure::update_install::UpdateState::default())
        .plugin(
            tauri::plugin::Builder::<_, ()>::new("song-recognition")
                .invoke_handler(tauri::generate_handler![
                    interface::song_recognition::recognition_cache_get,
                    interface::song_recognition::recognition_cache_put,
                    interface::song_recognition::recognition_user_artists,
                    interface::song_recognition::recognition_uploader_affinities,
                    interface::song_recognition::music_lexicon_recognize
                ])
                .build(),
        )
        .manage(infrastructure::music_lexicon::MusicLexiconState::default());
    #[cfg(all(desktop, not(target_env = "ohos")))]
    let builder = builder.plugin(
        tauri_plugin_updater::Builder::new()
            .pubkey(include_str!("../update-public-key.txt").trim())
            .build(),
    );
    #[cfg(desktop)]
    let builder = builder
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_denylist(&[
                    "floating-lyrics",
                    "floating-lyrics-unlock",
                    tray_player::LABEL,
                ])
                .with_filter(|label| !label.starts_with("plugin-page-"))
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        )
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }));
    #[cfg(target_os = "android")]
    let builder = builder
        .plugin(tauri_plugin_android_player::init())
        .plugin(plugin_runtime::init_android_pages());
    #[cfg(target_os = "ios")]
    let builder = builder.plugin(tauri_plugin_ios_player::init());
    #[cfg(target_env = "ohos")]
    let builder = builder
        .plugin(tauri_plugin_ohos_player::init())
        .plugin(plugin_runtime::init_ohos_pages());
    #[cfg(not(target_env = "ohos"))]
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        );
    let builder = builder.plugin(tauri_plugin_store::Builder::default().build());

    builder
        .setup(|app| {
            use infrastructure::diagnostics::{Diagnostics, Outcome, Step};
            let diagnostics = Diagnostics::open(app.path().app_data_dir()?.join("diagnostics-v1"));
            diagnostics.begin_startup();
            app.manage(diagnostics.clone());
            let database = Database::open(app.handle()).inspect_err(|_| {
                diagnostics.startup_step(Step::Database, Outcome::Failed);
            })?;
            diagnostics.startup_step(Step::Database, Outcome::Succeeded);
            diagnostics.startup_step(Step::MediaProxy, Outcome::Started);
            let media_proxy =
                tauri::async_runtime::block_on(MediaProxy::start_cached(app.handle().clone()))
                    .inspect_err(|_| diagnostics.startup_step(Step::MediaProxy, Outcome::Failed))?;
            diagnostics.startup_step(Step::MediaProxy, Outcome::Succeeded);
            diagnostics.startup_step(Step::NativeReady, Outcome::Started);
            infrastructure::providers::bilibili::initialize_requests(&app.path().app_data_dir()?);
            let bilibili = BilibiliProvider::new()?;
            let saved_cookie = database.0.lock().ok().and_then(|connection| {
                AuthRepository::get_cookie(&connection, "bilibili")
                    .ok()
                    .flatten()
            });
            tauri::async_runtime::block_on(bilibili.set_session_cookie(saved_cookie));
            app.manage(database);
            app.manage(interface::playback::LoudnessSession::default());
            app.manage(interface::downloads::ActiveDownloads::default());
            app.manage(interface::recommendation::RecommendationState::new(
                app.handle(),
            ));
            app.manage(sync::SyncState::default());
            app.manage(media_proxy);
            app.manage(bilibili);
            app.manage(LrclibProvider::new()?);
            app.manage(infrastructure::offline_media::OfflineMedia::default());
            infrastructure::offline_subtitles::prune_in_background(app.handle());
            app.manage(MusicCatalogProvider::new()?);
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            app.manage(HotSearchProvider::new(
                app.path()
                    .app_cache_dir()
                    .ok()
                    .map(|path| path.join("music-hot-search-v1")),
            )?);
            app.manage(infrastructure::plugins::PluginRegistry::new(
                app.path().app_data_dir()?.join("plugins-v1"),
                app.package_info().version.clone(),
                &app.config().identifier,
            ));
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            app.manage(interface::plugin_platform::PluginHost::default());
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            app.manage(interface::plugin_service::PluginServices::default());
            global_shortcuts::start(app.handle().clone());
            #[cfg(desktop)]
            app.manage(mini_player::MiniPlayerState::default());
            #[cfg(desktop)]
            app.manage(floating_lyrics::FloatingLyrics::default());
            #[cfg(desktop)]
            desktop_media::initialize(app.handle());
            #[cfg(target_os = "ios")]
            ios_playback::initialize(app.handle().clone());
            #[cfg(target_os = "android")]
            {
                interface::media::observe_android_listening(app.handle().clone());
                android_playback::initialize(app.handle().clone());
            }
            #[cfg(target_env = "ohos")]
            {
                ohos_playback::initialize(app.handle().clone());
                interface::media::observe_ohos_listening(app.handle().clone());
            }
            #[cfg(desktop)]
            tray_player::initialize(app.handle()).inspect_err(|_| {
                diagnostics.startup_step(Step::NativeReady, Outcome::Failed);
            })?;
            diagnostics.startup_step(Step::NativeReady, Outcome::Succeeded);
            diagnostics.startup_step(Step::WebviewReady, Outcome::Started);
            #[cfg(target_os = "windows")]
            if let Some(webview) = app.get_webview_window("main") {
                interface::diagnostics::observe_windows_webview(webview, diagnostics);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            interface::playback_cache::playback_cache_status,
            interface::playback_cache::offline_playable_tracks,
            interface::playback_cache::playback_cache_limit,
            interface::playback_cache::playback_cache_clear,
            #[cfg(desktop)]
            desktop_media::desktop_media_update,
            #[cfg(desktop)]
            tray_player::tray_player_snapshot,
            #[cfg(desktop)]
            tray_player::tray_player_action,
            #[cfg(desktop)]
            mini_player::desktop_mini_state,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_snapshot,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_update,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_enable,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_control,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_configure,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_unlock,
            #[cfg(desktop)]
            floating_lyrics::floating_lyrics_unlock_ready,
            #[cfg(desktop)]
            mini_player::desktop_mini_set,
            #[cfg(desktop)]
            mini_player::desktop_mini_panel,
            interface::playlist_import::external_playlist_read,
            #[cfg(all(desktop, not(target_env = "ohos")))]
            interface::local_playlist::local_playlist_pick,
            interface::playlist_import::playlist_import_scope,
            interface::playlist_import::playlist_import_archive,
            interface::playlist_import::playlist_import_commit,
            interface::imported_entries::playlist_import_entries,
            interface::imported_entries::playlist_import_contexts,
            interface::imported_entries::playlist_import_seed,
            interface::imported_entries::playlist_import_bind,
            interface::imported_entries::playlist_import_remove_missing,
            interface::batch_matching::batch_match_preflight,
            interface::batch_matching::batch_match_prepare,
            interface::batch_matching::batch_match_snapshot,
            interface::batch_matching::batch_match_commit_v2,
            interface::batch_matching::batch_match_commit,
            interface::batch_matching::lyric_match_version,
            interface::linked_batch_matching::linked_batch_match_job,
            interface::linked_batch_matching::linked_batch_match_start,
            interface::linked_batch_matching::linked_batch_match_update,
            global_shortcuts::global_shortcuts_apply,
            global_shortcuts::global_shortcuts_show,
            interface::media::bili_creator_catalog_v2,
            interface::media::bili_creator_catalog,
            interface::commands::collections_list,
            interface::commands::collection_snapshots,
            interface::commands::collection_snapshot_save,
            interface::commands::collections_change,
            interface::commands::collections_import_seasons,
            sync::sync_status,
            sync::repair::sync_archive_invalid_track_references,
            sync::devices::sync_devices,
            sync::devices::sync_retire_device,
            sync::background::sync_background,
            sync::background::sync_diagnostics,
            sync::sync_connect_v2,
            sync::sync_connect,
            sync::sync_pause,
            sync::sync_disconnect,
            sync::sync_now,
            sync::sync_conflict_options,
            sync::sync_import_guest,
            sync::sync_hydrate_sources,
            interface::visibility::content_visibility,
            interface::visibility::content_visibility_save,
            interface::chapters::get_saved_chapters,
            interface::chapters::save_chapters,
            interface::list_preferences::list_preferences,
            interface::list_preferences::list_preferences_save,
            sync::sync_current_track,
            sync::sync_export,
            sync::local_data::local_data_build_bundle,
            sync::local_data::local_data_export_to_directory,
            sync::local_data::local_data_preview_import_directory,
            sync::local_data::local_data_preview_import_payload,
            sync::local_data::local_data_import_directory,
            sync::local_data::local_data_import_payload,
            sync::sync_delete_cloud,
            interface::commands::app_health,
            interface::diagnostics::diagnostic_environment,
            interface::diagnostics::diagnostics_record,
            interface::diagnostics::diagnostics_recent,
            interface::diagnostics::diagnostics_clear,
            interface::diagnostics::diagnostics_ready,
            #[cfg(desktop)]
            interface::diagnostics::diagnostics_save_report,
            interface::commands::app_check_update,
            interface::commands::music_lexicon_load,
            interface::commands::music_lexicon_check_update,
            infrastructure::update_install::app_download_update,
            infrastructure::update_install::app_install_update,
            interface::commands::app_open_download_page,
            interface::commands::app_open_release_notes,
            interface::commands::bili_open_verification_page,
            interface::commands::feedback_open_link,
            interface::commands::library_summary,
            interface::commands::library_record_play,
            interface::commands::library_save_track,
            interface::playback::track_playback_url,
            interface::playback::track_playback_plan,
            interface::playback::playback_configure_loudness,
            interface::commands::playlist_rename,
            interface::commands::library_tracks,
            interface::commands::library_recent,
            interface::playback::playback_position,
            interface::playback::playback_checkpoint,
            interface::playback::collection_progress,
            interface::commands::library_toggle_favorite,
            interface::commands::library_update_metadata,
            interface::commands::library_history_presence,
            interface::commands::library_remove_history,
            interface::commands::bili_search,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::commands::bili_personalized_feed,
            interface::commands::bili_search_suggestions,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::hot_search::hot_search_chart,
            interface::plugins::plugin_snapshot,
            interface::plugins::plugin_market_refresh,
            interface::plugins::plugin_market_stats,
            interface::plugins::plugin_market_display,
            interface::plugins::plugin_reset_theme,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_select_icon_theme,
            interface::plugins::plugin_rate,
            interface::plugins::plugin_set_enabled,
            interface::plugins::plugin_uninstall,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_executable_install,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_install_plan,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_apply_install_plan,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_executable_grant,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_executable_revoke,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_executable_rollback,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugins::plugin_executable_rollback_preview,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_active,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_safe_mode,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_set_safe_mode,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_runtime_status,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_retry_runtime,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_theme,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_icon_theme,
            #[cfg(desktop)]
            interface::plugin_platform::extension_current_icon_theme,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_dispatch,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_task_scope,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_complete,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_focus_main,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_library::extension_library_commit,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_platform::extension_stop_all,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_pages::extension_open_view,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_pages::extension_layout_view,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_pages::extension_close_view,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_pages::extension_post_view,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_pages::extension_view_appearance,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_io::extension_http,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_io::extension_service,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_service::extension_account_info,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_service::extension_account_list,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_service::extension_account_connect,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_service::extension_account_disconnect,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_service::extension_account_request,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_storage::plugin_storage,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_settings::plugin_settings,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_io::extension_read_file,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_io::extension_write_file,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::plugin_io::extension_open_external,
            #[cfg(any(desktop, target_os = "ios"))]
            interface::plugin_io::clipboard::extension_clipboard,
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            interface::track_enrichment::extension_enrich_track,
            interface::commands::search_history_list,
            interface::commands::search_history_clear,
            interface::commands::playlists_list,
            interface::commands::playlist_create,
            interface::commands::playlist_tracks,
            interface::commands::playlist_reorder,
            interface::commands::playlist_replace_video,
            interface::commands::playlist_add_track,
            interface::commands::playlist_add_tracks,
            interface::commands::playlist_remove_track,
            interface::commands::playlist_remove_tracks,
            interface::commands::playlist_delete,
            interface::media::bili_season,
            interface::media::bili_season_cover,
            interface::media::bili_video_chapters,
            interface::media::media_set_subtitle_preference,
            interface::media::bili_subtitles,
            interface::media::bili_subtitle_lines,
            interface::media::bili_media_options,
            interface::media::media_preferences,
            interface::media::media_set_preferences,
            interface::media::listening_scope,
            interface::media::listening_record,
            interface::media::listening_statistics,
            interface::media::listening_hydrate_tags,
            sync::statistics::listening_sync,
            sync::statistics::listening_sync_configure,
            interface::commands::bili_video_parts,
            interface::commands::bili_video_description,
            interface::commands::bili_video_pagelist,
            interface::commands::bili_playback_source,
            interface::commands::bili_video_source_v2,
            interface::commands::bili_video_source,
            interface::commands::bili_warm_playback,
            interface::commands::bili_danmaku,
            interface::account::bili_qr_login_generate,
            interface::account::bili_qr_login_poll,
            interface::account::bili_account_profile,
            interface::feedback::get_feedback_policy,
            interface::feedback::feedback_account,
            interface::feedback::preview_feedback_diagnostic,
            interface::feedback::submit_app_feedback,
            interface::feedback::list_tracked_feedback,
            interface::feedback::get_tracked_feedback_status,
            interface::feedback::get_tracked_feedback_updates,
            interface::feedback::confirm_tracked_feedback,
            interface::feedback::submit_tracked_feedback_follow_up,
            interface::recommendation::netease_qr_login_generate,
            interface::recommendation::netease_qr_login_poll,
            interface::recommendation::netease_qr_login_cancel,
            interface::recommendation::netease_web_login,
            interface::recommendation::netease_web_login_cancel,
            interface::recommendation::recommendation_sources,
            interface::recommendation::recommendation_daily,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_refresh,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_bind,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_bind_manual,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_prepare_tracks,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_match_fail_v2,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_match_fail,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_match_reset,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_source_rename,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_source_remove,
            #[cfg(any(not(feature = "external-desktop-plugins"), test))]
            interface::recommendation::recommendation_clear_all,
            interface::account::bili_favorite_folders,
            interface::account::bili_subscribed_seasons,
            interface::account::bili_favorite_videos,
            interface::linked_folders::bili_linked_folder,
            interface::linked_folders::bili_linked_matched_covers,
            interface::linked_folders::bili_linked_create,
            interface::linked_folders::bili_linked_refresh,
            interface::linked_folders::bili_linked_change,
            interface::linked_folders::bili_linked_remove_selected,
            interface::linked_folders::bili_linked_unlink,
            interface::account::bili_logout,
            interface::commands::bili_comments,
            interface::commands::bili_comment_emotes,
            interface::commands::bili_comment_replies,
            interface::commands::bili_comment_reply_page,
            interface::commands::bili_comment_like,
            interface::commands::bili_comment_reply,
            interface::commands::lyrics_search,
            interface::commands::metadata_catalog_search,
            interface::account::account_session,
            interface::commands::lyrics_get,
            interface::commands::lyrics_complete_selected,
            interface::commands::lyrics_restore_selected,
            interface::commands::lyrics_save,
            interface::commands::lyrics_clear,
            interface::commands::lyrics_save_with_metadata,
            interface::commands::lyrics_set_bias,
            interface::downloads::mobile_download_directory,
            #[cfg(target_os = "android")]
            interface::downloads::android_download_destination,
            #[cfg(any(target_os = "android", target_os = "ios"))]
            interface::downloads::mobile_export_download,
            window_lifecycle::window_close_to_tray,
            interface::downloads::downloads_list,
            interface::downloads::download_remove_many,
            interface::downloads::download_track_v2,
            interface::downloads::download_run,
            interface::downloads::download_pause,
            interface::downloads::download_cancel,
            interface::downloads::download_track,
        ])
        .on_window_event(|window, event| {
            #[cfg(desktop)]
            if window.label() == "main"
                && matches!(event, tauri::WindowEvent::Focused(true))
                && let Some(registry) =
                    window.try_state::<infrastructure::plugins::PluginRegistry>()
            {
                registry.recheck_desktop_authority();
            }
            #[cfg(desktop)]
            if window.label() == "main"
                && let tauri::WindowEvent::CloseRequested { api, .. } = event
            {
                // Keep the main WebView alive when hiding; otherwise exit the
                // whole application, including lyrics and the tray icon.
                api.prevent_close();
                let window = window.clone();
                tauri::async_runtime::spawn(async move {
                    window_lifecycle::close_main(&window);
                });
            }
            #[cfg(mobile)]
            let _ = (window, event);
        })
        .build(tauri::generate_context!())
        .expect("failed to build BiliMusic")
        .run(|app, event| {
            #[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
            if matches!(event, tauri::RunEvent::Resumed)
                && let Some(registry) = app.try_state::<infrastructure::plugins::PluginRegistry>()
            {
                registry.recheck_desktop_authority();
            }
            if matches!(event, tauri::RunEvent::Exit)
                && let Some(diagnostics) =
                    app.try_state::<infrastructure::diagnostics::Diagnostics>()
            {
                diagnostics.flush_on_exit();
            }
            #[cfg(desktop)]
            if let tauri::RunEvent::ExitRequested { code, ref api, .. } = event {
                floating_lyrics::remember_placement(app);
                if let Some(host) = app.try_state::<interface::plugin_platform::PluginHost>() {
                    host.defer_exit(app, code, api);
                }
            }
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::RunEvent::Reopen { .. }) {
                show_main_window(app);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        });
}
