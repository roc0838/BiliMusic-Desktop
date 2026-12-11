//! Resolve the native lyric timeline independently from audio startup.
use crate::domain::lyrics::{parse_timed_lrc, timed_lines};
use crate::infrastructure::providers::bilibili::{SubtitleLine, valid_bvid};
use crate::infrastructure::repositories::lyrics::{LyricsRepository, StoredLyrics};
use serde_json::{Value, json};

pub(super) fn saved_timeline(saved: &StoredLyrics) -> Option<Value> {
    if saved.provider == "bilibili" {
        return None; // Older builds cached subtitles in the song-lyric slot.
    }
    let lines = timed_lines(&saved.raw_text, &saved.parsed_json);
    (!lines.is_empty()).then(|| timeline(lines, saved.bias_ms, false))
}

fn timeline(lines: Vec<Value>, bias_ms: i64, subtitles: bool) -> Value {
    let raw_text = lines
        .iter()
        .filter_map(|line| {
            let ms = (line["timeMs"].as_f64()?.round() as i64)
                .saturating_add(bias_ms)
                .max(0);
            let text = line["text"].as_str()?.replace(['\r', '\n'], " ");
            Some(format!(
                "[{:02}:{:02}.{:03}]{text}",
                ms / 60_000,
                ms / 1000 % 60,
                ms % 1000
            ))
        })
        .collect::<Vec<_>>()
        .join("\n");
    json!({ "lines": lines, "biasMs": bias_ms, "subtitles": subtitles, "rawText": raw_text })
}

// iOS and Harmony already receive a local lyric seed with the audio response.
// Send a separate update when the shared resolver has to restore or fetch lines.
#[cfg(any(target_os = "ios", target_env = "ohos", test))]
fn follow_up_payload(payload: &Value, audio: &Value) -> Option<Value> {
    if !audio["url"].is_string() || !audio["lyrics"].is_null() {
        return None;
    }
    Some(json!({
        "id": audio["track"]["id"].as_str()?,
        "profile": payload["profile"], "accountSession": payload["accountSession"],
        "offlineOnly": payload["offlineOnly"], "subtitles": payload["subtitles"],
        "subtitleLanguage": payload["subtitleLanguage"],
    }))
}

#[cfg(any(target_os = "ios", target_env = "ohos"))]
pub(crate) async fn follow_up(
    app: &tauri::AppHandle,
    payload: &Value,
    audio: &Value,
) -> Option<Value> {
    let lookup = follow_up_payload(payload, audio)?;
    let timeline = tokio::time::timeout(std::time::Duration::from_secs(12), resolve(app, &lookup))
        .await
        .ok()??;
    Some(
        json!({"kind":"lyrics", "id":lookup["id"], "timeline":timeline,
        "accountSession":lookup["accountSession"], "subtitleRevision":payload["subtitleRevision"]}),
    )
}

fn source_identity(id: &str) -> Option<(&str, i64)> {
    let (bvid, cid) = id.strip_prefix("bilibili:")?.split_once(':')?;
    let cid: i64 = cid.parse().ok()?;
    (valid_bvid(bvid) && cid > 0).then_some((bvid, cid))
}

fn caption_timeline(lines: Vec<SubtitleLine>) -> Option<Value> {
    if lines.is_empty() {
        return None;
    }
    Some(timeline(
        serde_json::to_value(lines).ok()?.as_array()?.clone(),
        0,
        true,
    ))
}

fn read_selection(
    connection: &rusqlite::Connection,
    track_id: &str,
) -> Result<(String, Option<StoredLyrics>), String> {
    let session = crate::infrastructure::database::account_session(connection)
        .map_err(|error| error.to_string())?;
    let saved = LyricsRepository::get(connection, track_id).map_err(|error| error.to_string())?;
    Ok((session, saved))
}

#[cfg(any(test, target_os = "android", target_os = "ios", target_env = "ohos"))]
#[cfg_attr(test, allow(dead_code))]
pub(crate) async fn resolve(app: &tauri::AppHandle, payload: &Value) -> Option<Value> {
    use crate::infrastructure::{
        database::Database, media_proxy::MediaProxy, offline_subtitles::SubtitleRequest,
        providers::lrclib::LrclibProvider,
    };
    use tauri::Manager;

    let id = payload["id"].as_str()?;
    let fallback = super::current_profile(app).ok()?;
    let profile = payload["profile"].as_str().unwrap_or(&fallback);
    let database = app.state::<Database>();
    let current_selection = || {
        let connection = database.0.lock().ok()?;
        if super::current_profile(app).ok()?.as_str() != profile {
            return None;
        }
        read_selection(&connection, id).ok()
    };
    let (session, saved) = current_selection()?;
    if payload["accountSession"]
        .as_str()
        .is_some_and(|expected| expected != session)
    {
        return None;
    }
    if let Some(lyrics) = saved.as_ref().and_then(saved_timeline) {
        return Some(lyrics);
    }
    let offline_only = payload["offlineOnly"].as_bool() == Some(true);
    let mut restored = None;
    if !offline_only
        && let Some(saved) = saved.as_ref().filter(|saved| saved.raw_text.is_empty())
        && let Ok(provider_id) = saved.provider_lyric_id.parse::<i64>()
    {
        let provider = app.state::<LrclibProvider>();
        let selected = provider
            .selected(&saved.provider, provider_id)
            .await
            .ok()
            .flatten();
        if let Some(raw) = selected.and_then(|item| item.synced_lyrics) {
            let lines = parse_timed_lrc(&raw);
            if !lines.is_empty() {
                restored = Some(timeline(lines, saved.bias_ms, false));
            }
        }
    }
    let captions = if restored.is_none() && payload["subtitles"].as_bool() == Some(true) {
        let (bvid, cid) = source_identity(id)?;
        let language = payload["subtitleLanguage"]
            .as_str()
            .filter(|tag| !tag.is_empty());
        let proxy = app.state::<MediaProxy>();
        SubtitleRequest::new(
            &database,
            proxy.cache().ok().map(|cache| cache.as_ref()),
            bvid.to_owned(),
            cid,
            Some(&session),
        )
        .ok()?
        .preferred_subtitle_lines(app, language, offline_only)
        .await
        .ok()
        .and_then(caption_timeline)
    } else {
        None
    };
    let (current_session, current) = current_selection()?;
    if current_session != session {
        return None;
    }
    if let Some(lyrics) = current.as_ref().and_then(saved_timeline) {
        return Some(lyrics);
    }
    if current
        .as_ref()
        .map(|entry| (&entry.write_token, entry.bias_ms))
        != saved
            .as_ref()
            .map(|entry| (&entry.write_token, entry.bias_ms))
    {
        return None;
    }
    restored.or(captions)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_playback_offline_subtitles_keep_preference_and_cue_boundaries() {
        use crate::infrastructure::{
            providers::bilibili::SubtitleChoice,
            repositories::offline_subtitle::OfflineSubtitleRepository,
        };
        let c = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        let bvid = "BV1test12345";
        for (tag, key, ai, text) in [
            ("ai-en", "en", true, "example"),
            ("zh-CN", "zh", false, "中文字幕"),
            ("ai-zh", "zh", true, "AI 字幕"),
        ] {
            OfflineSubtitleRepository::save_lines(
                &c,
                bvid,
                42,
                &SubtitleChoice {
                    language: tag.into(),
                    language_key: key.into(),
                    label: tag.into(),
                    ai,
                },
                &[SubtitleLine {
                    time_ms: 1200,
                    end_time_ms: 2400,
                    text: text.into(),
                }],
            )
            .unwrap();
        }
        for (preference, text) in [
            (Some("en-US"), "example"),
            (Some("zh-CN"), "中文字幕"),
            (Some("ai-zh"), "AI 字幕"),
            (Some("ai-ja"), "中文字幕"),
            (None, "中文字幕"),
        ] {
            let frame = caption_timeline(
                OfflineSubtitleRepository::preferred_lines(&c, bvid, 42, preference).unwrap(),
            )
            .unwrap();
            assert_eq!(frame["biasMs"], 0);
            assert_eq!(frame["subtitles"], true);
            assert_eq!(
                frame["lines"][0],
                json!({"timeMs":1200,"endTimeMs":2400,"text":text})
            );
        }
    }

    #[test]
    fn saved_match_preserves_offset_and_words_and_ignores_old_subtitle_slot() {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&connection).unwrap();
        let mut saved = StoredLyrics {
            track_id: "bilibili:BV1VV4y157pr:24".into(),
            provider: "qq".into(),
            provider_lyric_id: "41".into(),
            raw_text: "[00:01]一句".into(),
            parsed_json: r#"[{"timeMs":1000,"text":"一句","words":[{"startTimeMs":1000,"endTimeMs":1200,"text":"一句"}]}]"#.into(),
            bias_ms: -200,
            bias_source: crate::infrastructure::repositories::lyrics::LyricBiasSource::Manual,
            selected_manually: true,
            write_token: "selection".into(),
            account_session: read_selection(&connection, "absent").unwrap().0,
        };
        let frame = saved_timeline(&saved).unwrap();
        assert_eq!(frame["biasMs"], -200);
        assert_eq!(frame["rawText"], "[00:00.800]一句");
        assert_eq!(frame["lines"][0]["words"][0]["text"], "一句");
        assert_eq!(frame["subtitles"], false);
        saved.provider = "bilibili".into();
        assert!(saved_timeline(&saved).is_none());
    }

    #[test]
    fn native_follow_up_uses_the_resolved_part_and_keeps_queue_preferences() {
        let payload = json!({"profile":"a", "accountSession":"S1", "subtitles":true,
            "subtitleLanguage":"ai-en", "track":{"id":"placeholder"}});
        let mut audio =
            json!({"url":"http://127.0.0.1:1/media", "track":{"id":"bilibili:BV1VV4y157pr:24"}});
        let lookup = follow_up_payload(&payload, &audio).unwrap();
        assert_eq!(lookup["id"], "bilibili:BV1VV4y157pr:24");
        assert_eq!(lookup["accountSession"], "S1");
        assert_eq!(lookup["subtitleLanguage"], "ai-en");
        audio["lyrics"] = json!({"lines":[{"timeMs":0,"text":"缓存歌词"}]});
        assert!(follow_up_payload(&payload, &audio).is_none());
        assert!(follow_up_payload(&payload, &json!({"error":"音频无法播放"})).is_none());
    }

    #[test]
    fn restored_sync_lyrics_use_provider_timestamps_and_only_accept_exact_bilibili_items() {
        let frames = parse_timed_lrc(
            "[ar:标题]\n[00:02.50][00:01:125]<00:01>一句<00:02>\n[0:3]文字<3>\nplain text",
        );
        assert_eq!(
            json!(frames),
            json!([
                {"timeMs": 1125, "text": "一句"},
                {"timeMs": 2500, "text": "一句"},
                {"timeMs": 3000, "text": "文字<3>"}
            ])
        );
        assert_eq!(
            source_identity("bilibili:BV1VV4y157pr:24"),
            Some(("BV1VV4y157pr", 24))
        );
        assert_eq!(source_identity("bilibili:BV1VV4y157pr:0"), None);
        assert_eq!(source_identity("bilibili:BV1VV4y157pr:24:1"), None);
        assert_eq!(source_identity("local:24"), None);
    }
}
