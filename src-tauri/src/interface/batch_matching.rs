//! One automatic catalogue choice commits its metadata and lyrics together.
//! The protected state and lyric version are rechecked under the database lock;
//! asynchronous searches cannot overwrite a later manual edit or another login.
use crate::{
    infrastructure::{
        database::{Database, account_session},
        repositories::{
            downloads::DownloadRepository,
            library::{
                LibraryRepository, MetadataOverride, MetadataOverrideSource, MetadataPatch,
                TrackInput, TrackRecord,
            },
            lyrics::{LyricBiasSource, LyricsRepository, SaveLyricsInput, StoredLyrics},
        },
    },
    interface::error::CommandError,
    sync::causal,
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tauri::State;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchSnapshot {
    session: String,
    lyric_token: Option<String>,
    pair_version: String,
    protected: bool,
    track_exists: bool,
}

/// Includes the explicit override values and the full local lyric selection.
/// A network enrichment cannot trample an edit made while it was loading.
pub(super) fn pair_version(c: &Connection, track_id: &str) -> Result<String, CommandError> {
    let metadata =
        LibraryRepository::metadata_overrides(c, track_id).map_err(CommandError::database)?;
    let lyrics = LyricsRepository::get(c, track_id).map_err(CommandError::database)?;
    Ok(version(
        metadata.as_ref(),
        lyrics.as_ref().map(token).as_deref(),
    ))
}

fn version(metadata: Option<&MetadataOverride>, lyric_token: Option<&str>) -> String {
    causal::hash(&serde_json::to_vec(&(metadata, lyric_token)).expect("pair snapshot serializes"))
}

#[derive(Default)]
pub(super) struct MatchGuard<'a> {
    pub lyric_token: Option<&'a str>,
    pub pair_version: Option<&'a str>,
    pub overwrite_legacy: bool,
    pub force_overwrite: bool,
}

#[tauri::command]
pub fn lyric_match_version(
    database: State<'_, Database>,
    expected_account_session: String,
    track_id: String,
) -> Result<String, CommandError> {
    let c = database.0.lock().map_err(CommandError::database)?;
    super::account::check_account_session(&c, &expected_account_session)?;
    pair_version(&c, &track_id)
}

/// This is an opaque operation token, not the provider ID. Include the local
/// alignment/content state too: bias edits intentionally keep write_token.
fn token(lyrics: &StoredLyrics) -> String {
    causal::hash(
        &serde_json::to_vec(&(
            &lyrics.write_token,
            &lyrics.provider,
            &lyrics.provider_lyric_id,
            &lyrics.raw_text,
            &lyrics.parsed_json,
            lyrics.bias_ms,
            lyrics.bias_source,
            lyrics.selected_manually,
        ))
        .expect("lyric snapshot serializes"),
    )
}
pub(super) fn protected_lyrics(lyrics: &StoredLyrics) -> bool {
    lyrics.selected_manually
        || lyrics.bias_source == LyricBiasSource::Manual
        || lyrics.provider == "local"
}
fn protected_metadata(metadata: Option<&MetadataOverride>, overwrite_legacy: bool) -> bool {
    match metadata.map(|row| row.source) {
        Some(MetadataOverrideSource::Manual) => true,
        Some(MetadataOverrideSource::Legacy) => !overwrite_legacy,
        Some(MetadataOverrideSource::Auto) | None => false,
    }
}

fn protected(
    metadata: Option<&MetadataOverride>,
    lyrics: Option<&StoredLyrics>,
    overwrite_legacy: bool,
    force_overwrite: bool,
) -> bool {
    !force_overwrite
        && (protected_metadata(metadata, overwrite_legacy) || lyrics.is_some_and(protected_lyrics))
}

fn snapshot(
    c: &Connection,
    track_id: &str,
    allow_missing: bool,
    overwrite_legacy: bool,
    force_overwrite: bool,
) -> Result<MatchSnapshot, CommandError> {
    let track_exists = LibraryRepository::get(c, track_id)
        .map_err(CommandError::database)?
        .is_some();
    if !track_exists && !allow_missing {
        return Err(CommandError::validation("歌曲尚未加入资料库"));
    }
    let lyrics = LyricsRepository::get(c, track_id).map_err(CommandError::database)?;
    let metadata =
        LibraryRepository::metadata_overrides(c, track_id).map_err(CommandError::database)?;
    let lyric_token = lyrics.as_ref().map(token);
    Ok(MatchSnapshot {
        session: account_session(c).map_err(CommandError::database)?,
        pair_version: version(metadata.as_ref(), lyric_token.as_deref()),
        lyric_token,
        protected: protected(
            metadata.as_ref(),
            lyrics.as_ref(),
            overwrite_legacy,
            force_overwrite,
        ),
        track_exists,
    })
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct BatchMatchPreflight {
    total: usize,
    legacy: usize,
    protected: usize,
}

fn preflight(c: &Connection, track_ids: &[String]) -> Result<BatchMatchPreflight, CommandError> {
    let ids = serde_json::to_string(track_ids).expect("track IDs serialize");
    c.query_row(
        "WITH classified AS (
             SELECT m.source,
                    COALESCE(m.source='manual', 0) OR COALESCE(
                        l.selected_manually<>0 OR l.bias_source='manual' OR l.provider='local', 0
                    ) AS protected
             FROM (SELECT DISTINCT value FROM json_each(?1)) ids
             LEFT JOIN metadata_overrides m ON m.track_id=ids.value
             LEFT JOIN lyrics l ON l.track_id=ids.value
         )
         SELECT COUNT(*),
                COUNT(CASE WHEN source='legacy' AND NOT protected THEN 1 END),
                COUNT(CASE WHEN protected THEN 1 END)
         FROM classified",
        [ids],
        |row| {
            Ok(BatchMatchPreflight {
                total: row.get(0)?,
                legacy: row.get(1)?,
                protected: row.get(2)?,
            })
        },
    )
    .map_err(CommandError::database)
}

#[tauri::command]
pub fn batch_match_preflight(
    database: State<'_, Database>,
    track_ids: Vec<String>,
) -> Result<BatchMatchPreflight, CommandError> {
    let c = database.0.lock().map_err(CommandError::database)?;
    preflight(&c, &track_ids)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LyricWord {
    text: String,
    start_time_ms: f64,
    end_time_ms: f64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LyricLine {
    time_ms: f64,
    text: String,
    end_time_ms: Option<f64>,
    words: Option<Vec<LyricWord>>,
    translation: Option<String>,
    romanization: Option<String>,
}
fn time_valid(t: f64) -> bool {
    t.is_finite() && (0.0..=604_800_000.0).contains(&t)
}
pub(super) fn validate_metadata(metadata: &MetadataPatch) -> Result<(), CommandError> {
    if metadata.title.trim().is_empty()
        || metadata.title.chars().count() > 1000
        || metadata
            .artist
            .as_ref()
            .is_some_and(|s| s.chars().count() > 1000)
        || metadata
            .album
            .as_ref()
            .is_some_and(|s| s.chars().count() > 1000)
        || metadata.cover_url.as_ref().is_some_and(|s| {
            s.len() > 4000
                || !s.trim().is_empty()
                    && url::Url::parse(s.trim())
                        .map(|url| !matches!(url.scheme(), "http" | "https"))
                        .unwrap_or(true)
        })
    {
        return Err(CommandError::validation("匹配的歌曲信息无效"));
    }
    Ok(())
}

pub(super) fn validate(
    metadata: &MetadataPatch,
    lyrics: &SaveLyricsInput,
) -> Result<(), CommandError> {
    validate_metadata(metadata)?;
    if !["qq", "netease", "lrclib"].contains(&lyrics.provider.as_str()) {
        return Err(CommandError::validation("不支持的自动歌词来源"));
    }
    if lyrics.provider_lyric_id.len() > 128
        || lyrics
            .provider_lyric_id
            .parse::<i64>()
            .map_or(true, |id| id <= 0)
        || lyrics.raw_text.trim().is_empty()
        || lyrics.raw_text.len() > 2_000_000
        || lyrics.parsed_json.len() > 2_000_000
    {
        return Err(CommandError::validation("匹配的歌词内容无效或过大"));
    }
    let parsed: Vec<LyricLine> = serde_json::from_str(&lyrics.parsed_json)
        .map_err(|_| CommandError::validation("歌词解析数据无效"))?;
    if parsed.is_empty()
        || parsed.len() > 100_000
        || parsed.iter().any(|line| {
            !time_valid(line.time_ms)
                || line.text.len() > 16_000
                || line
                    .end_time_ms
                    .is_some_and(|t| !time_valid(t) || t < line.time_ms)
                || line.translation.as_ref().is_some_and(|s| s.len() > 16_000)
                || line.romanization.as_ref().is_some_and(|s| s.len() > 16_000)
                || line.words.as_ref().is_some_and(|words| {
                    words.len() > 10_000
                        || words.iter().any(|w| {
                            w.text.len() > 16_000
                                || !time_valid(w.start_time_ms)
                                || !time_valid(w.end_time_ms)
                                || w.end_time_ms < w.start_time_ms
                        })
                })
        })
    {
        return Err(CommandError::validation("歌词时间轴无效"));
    }
    Ok(())
}
fn commit(
    c: &Connection,
    track_id: &str,
    expected_session: &str,
    guard: MatchGuard<'_>,
    metadata: &MetadataPatch,
    lyrics: &SaveLyricsInput,
    new_track: Option<&TrackInput>,
) -> Result<bool, CommandError> {
    validate(metadata, lyrics)?;
    if let Some(track) = new_track {
        super::commands::validate_track(track)?;
        if track.id != track_id {
            return Err(CommandError::validation("歌曲来源标识不一致"));
        }
    }
    let tx = c.unchecked_transaction().map_err(CommandError::database)?;
    if account_session(&tx).map_err(CommandError::database)? != expected_session {
        return Ok(false);
    }
    let saved = apply_pair(&tx, track_id, guard, metadata, lyrics, new_track)?;
    tx.commit().map_err(CommandError::database)?;
    Ok(saved)
}

/// Apply a validated catalogue/lyrics pair under the caller's checked session
/// and transaction so a linked job can commit the checkpoint with its result.
pub(super) fn apply_pair(
    c: &Connection,
    track_id: &str,
    guard: MatchGuard<'_>,
    metadata: &MetadataPatch,
    lyrics: &SaveLyricsInput,
    new_track: Option<&TrackInput>,
) -> Result<bool, CommandError> {
    let previous =
        LibraryRepository::metadata_overrides(c, track_id).map_err(CommandError::database)?;
    let existing = LyricsRepository::get(c, track_id).map_err(CommandError::database)?;
    let lyric_token = existing.as_ref().map(token);
    if protected(
        previous.as_ref(),
        existing.as_ref(),
        guard.overwrite_legacy,
        guard.force_overwrite,
    ) || (guard.force_overwrite && guard.pair_version.is_none())
        || lyric_token.as_deref() != guard.lyric_token
        || guard
            .pair_version
            .is_some_and(|expected| version(previous.as_ref(), lyric_token.as_deref()) != expected)
    {
        return Ok(false);
    }
    if LibraryRepository::get(c, track_id)
        .map_err(CommandError::database)?
        .is_none()
    {
        let Some(track) = new_track else {
            return Ok(false);
        };
        LibraryRepository::upsert_source(c, track).map_err(CommandError::database)?;
    }
    LibraryRepository::write_metadata(c, track_id, metadata, MetadataOverrideSource::Auto)
        .map_err(CommandError::database)?;
    LyricsRepository::save(c, track_id, lyrics, false).map_err(CommandError::database)?;
    Ok(true)
}

pub(super) fn save_manual_pair(
    c: &Connection,
    track_id: &str,
    mut metadata: MetadataPatch,
    lyrics: &SaveLyricsInput,
) -> Result<(StoredLyrics, TrackRecord), CommandError> {
    validate(&metadata, lyrics)?;
    let tx = c.unchecked_transaction().map_err(CommandError::database)?;
    // Preserve existing overrides for fields the selected provider didn't supply.
    if let Some(previous) =
        LibraryRepository::metadata_overrides(c, track_id).map_err(CommandError::database)?
    {
        let [_, artist, album, cover] = previous.values;
        metadata.artist = metadata.artist.or(artist);
        metadata.album = metadata.album.or(album);
        metadata.cover_url = metadata.cover_url.or(cover);
    }
    let track = LibraryRepository::update_metadata(c, track_id, &metadata)
        .map_err(CommandError::database)?;
    let lyrics =
        LyricsRepository::save(c, track_id, lyrics, true).map_err(CommandError::database)?;
    tx.commit().map_err(CommandError::database)?;
    Ok((lyrics, track))
}

#[tauri::command]
pub fn batch_match_prepare(
    database: State<'_, Database>,
    track_id: String,
    allow_missing: Option<bool>,
    overwrite_legacy: Option<bool>,
    force_overwrite: Option<bool>,
) -> Result<MatchSnapshot, CommandError> {
    let c = database.0.lock().map_err(CommandError::database)?;
    snapshot(
        &c,
        &track_id,
        allow_missing.unwrap_or(false),
        overwrite_legacy.unwrap_or(false),
        force_overwrite.unwrap_or(false),
    )
}

// Compatibility entry point for older frontends.
#[tauri::command]
pub fn batch_match_snapshot(
    database: State<'_, Database>,
    track_id: String,
    allow_missing: Option<bool>,
    overwrite_legacy: Option<bool>,
) -> Result<MatchSnapshot, CommandError> {
    batch_match_prepare(database, track_id, allow_missing, overwrite_legacy, None)
}
/// Arguments for [`batch_match_commit_v2`].
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchMatchCommitRequest {
    pub track_id: String,
    pub expected_session: String,
    pub expected_lyric_token: Option<String>,
    pub expected_pair_version: Option<String>,
    #[serde(default)]
    pub overwrite_legacy: bool,
    pub force_overwrite: Option<bool>,
    pub metadata: MetadataPatch,
    pub lyrics: SaveLyricsInput,
    pub new_track: Option<TrackInput>,
    pub job: Option<super::linked_batch_matching::MatchLease>,
}

#[tauri::command]
pub fn batch_match_commit_v2(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    request: BatchMatchCommitRequest,
) -> Result<bool, CommandError> {
    let BatchMatchCommitRequest {
        track_id,
        expected_session,
        expected_lyric_token,
        expected_pair_version,
        overwrite_legacy,
        force_overwrite,
        metadata,
        lyrics,
        new_track,
        job,
    } = request;
    let c = database.0.lock().map_err(CommandError::database)?;
    let guard = MatchGuard {
        lyric_token: expected_lyric_token.as_deref(),
        pair_version: expected_pair_version.as_deref(),
        overwrite_legacy,
        force_overwrite: force_overwrite.unwrap_or(false),
    };
    let saved = if let Some(job) = job {
        super::linked_batch_matching::commit(
            &c,
            &job,
            &expected_session,
            &track_id,
            guard,
            &metadata,
            &lyrics,
        )?
    } else {
        commit(
            &c,
            &track_id,
            &expected_session,
            guard,
            &metadata,
            &lyrics,
            new_track.as_ref(),
        )?
    };
    // The committed match may carry new lyrics; refresh the ".lrc" beside an
    // already finished download once the transaction is done and the lock is free.
    let downloaded = saved
        && DownloadRepository::existing_file(&c, &track_id).is_ok_and(|audio| audio.is_some());
    drop(c);
    if downloaded {
        crate::infrastructure::lyric_sidecar::schedule(&app, &track_id);
    }
    Ok(saved)
}

/// Deprecated flat-argument form of [`batch_match_commit_v2`], kept for plugin
/// and older frontend builds. New callers must use the `_v2` command.
#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "deprecated flat IPC shim; use batch_match_commit_v2"
)]
pub fn batch_match_commit(
    app: tauri::AppHandle,
    database: State<'_, Database>,
    track_id: String,
    expected_session: String,
    expected_lyric_token: Option<String>,
    metadata: MetadataPatch,
    lyrics: SaveLyricsInput,
    new_track: Option<TrackInput>,
    job: Option<super::linked_batch_matching::MatchLease>,
    overwrite_legacy: Option<bool>,
) -> Result<bool, CommandError> {
    eprintln!(
        "[deprecated] batch_match_commit is deprecated; use batch_match_commit_v2 with a request object"
    );
    batch_match_commit_v2(
        app,
        database,
        BatchMatchCommitRequest {
            track_id,
            expected_session,
            expected_lyric_token,
            expected_pair_version: None,
            overwrite_legacy: overwrite_legacy.unwrap_or(false),
            force_overwrite: None,
            metadata,
            lyrics,
            new_track,
            job,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    const TRACK: &str = "bilibili:BV1GJ411x7h7:1";
    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        c.execute(
            "INSERT INTO source_items(id,provider,bvid,cid) VALUES(?1,'bilibili','BV1GJ411x7h7',1)",
            [TRACK],
        )
        .unwrap();
        c.execute(
            "INSERT INTO tracks(id,source_item_id,title) VALUES(?1,?1,'原始视频标题')",
            [TRACK],
        )
        .unwrap();
        c
    }
    fn metadata() -> MetadataPatch {
        MetadataPatch {
            title: "红豆".into(),
            artist: Some("王菲".into()),
            album: Some("唱游".into()),
            cover_url: Some("https://example.com/cover.jpg".into()),
        }
    }
    fn lyrics(id: &str) -> SaveLyricsInput {
        SaveLyricsInput {
            provider: "qq".into(),
            provider_lyric_id: id.into(),
            raw_text: "[00:01]还没好好的感受".into(),
            parsed_json: r#"[{"timeMs":1000,"text":"还没好好的感受"}]"#.into(),
        }
    }
    fn match_guard(s: &MatchSnapshot, overwrite_legacy: bool) -> MatchGuard<'_> {
        MatchGuard {
            lyric_token: s.lyric_token.as_deref(),
            pair_version: Some(&s.pair_version),
            overwrite_legacy,
            ..Default::default()
        }
    }
    fn apply(c: &Connection, s: &MatchSnapshot) -> Result<bool, CommandError> {
        apply_with_legacy(c, s, false)
    }
    fn apply_with_legacy(
        c: &Connection,
        s: &MatchSnapshot,
        overwrite_legacy: bool,
    ) -> Result<bool, CommandError> {
        commit(
            c,
            TRACK,
            &s.session,
            match_guard(s, overwrite_legacy),
            &metadata(),
            &lyrics("42"),
            None,
        )
    }
    #[test]
    fn source_controls_protection_and_legacy_confirmation() {
        for (source, protected_by_default, protected_with_consent) in [
            (MetadataOverrideSource::Manual, true, true),
            (MetadataOverrideSource::Auto, false, false),
            (MetadataOverrideSource::Legacy, true, false),
        ] {
            let c = db();
            let old = MetadataPatch {
                title: "已有标题".into(),
                ..metadata()
            };
            LibraryRepository::write_metadata(&c, TRACK, &old, source).unwrap();
            let ids = [TRACK.into(), TRACK.into(), "missing".into()];
            assert_eq!(
                preflight(&c, &ids).unwrap().legacy,
                usize::from(source == MetadataOverrideSource::Legacy)
            );
            assert_eq!(
                snapshot(&c, TRACK, false, false, false).unwrap().protected,
                protected_by_default
            );
            for (overwrite_legacy, protected) in [
                (false, protected_by_default),
                (true, protected_with_consent),
            ] {
                let prepared = snapshot(&c, TRACK, false, overwrite_legacy, false).unwrap();
                assert_eq!(prepared.protected, protected);
                assert_eq!(
                    apply_with_legacy(&c, &prepared, overwrite_legacy).unwrap(),
                    !protected
                );
                let updated = LibraryRepository::metadata_overrides(&c, TRACK)
                    .unwrap()
                    .unwrap();
                assert_eq!(
                    updated.source,
                    if protected {
                        source
                    } else {
                        MetadataOverrideSource::Auto
                    }
                );
                assert_eq!(
                    updated.values[0].as_deref(),
                    Some(if protected { "已有标题" } else { "红豆" })
                );
            }
            assert_eq!(preflight(&c, &ids).unwrap().legacy, 0);
        }
    }

    #[test]
    fn lyric_protection_takes_priority_over_rematchable_metadata() {
        for source in [MetadataOverrideSource::Legacy, MetadataOverrideSource::Auto] {
            for (manual, bias, bias_source, provider) in [
                (true, 0, "none", "qq"),
                (false, 0, "manual", "qq"),
                (false, -250, "manual", "qq"),
                (false, 0, "none", "local"),
            ] {
                let c = db();
                LibraryRepository::write_metadata(&c, TRACK, &metadata(), source).unwrap();
                c.execute(
                    "INSERT INTO lyrics(track_id,provider,raw_text,parsed_json,bias_ms,selected_manually,bias_source)
                     VALUES(?1,?2,'lyrics','[]',?3,?4,?5)",
                    params![TRACK, provider, bias, manual, bias_source],
                ).unwrap();
                assert_eq!(preflight(&c, &[TRACK.into()]).unwrap().legacy, 0);
                assert_eq!(preflight(&c, &[TRACK.into()]).unwrap().protected, 1);
                for overwrite_legacy in [false, true] {
                    let prepared = snapshot(&c, TRACK, false, overwrite_legacy, false).unwrap();
                    assert!(prepared.protected);
                    assert!(!apply_with_legacy(&c, &prepared, overwrite_legacy).unwrap());
                }
                assert_eq!(
                    LibraryRepository::metadata_overrides(&c, TRACK)
                        .unwrap()
                        .unwrap()
                        .source,
                    source
                );
            }
        }
    }

    #[test]
    fn preflight_counts_distinct_tracks_and_disjoint_protection() {
        let c = db();
        LibraryRepository::write_metadata(&c, TRACK, &metadata(), MetadataOverrideSource::Legacy)
            .unwrap();
        let mut ids = vec![TRACK.into(), TRACK.into(), "unseen".into()];
        for (cid, source) in [
            (2, MetadataOverrideSource::Manual),
            (3, MetadataOverrideSource::Legacy),
            (4, MetadataOverrideSource::Auto),
        ] {
            let input = TrackInput {
                cid,
                id: format!("bilibili:BV1GJ411x7h7:{cid}"),
                ..unseen_track()
            };
            LibraryRepository::upsert_source(&c, &input).unwrap();
            LibraryRepository::write_metadata(&c, &input.id, &metadata(), source).unwrap();
            if cid == 3 {
                let mut local = lyrics("1");
                local.provider = "local".into();
                LyricsRepository::save(&c, &input.id, &local, true).unwrap();
                LyricsRepository::set_bias(&c, &input.id, -200).unwrap();
            }
            ids.push(input.id);
        }
        assert_eq!(
            preflight(&c, &ids).unwrap(),
            BatchMatchPreflight {
                total: 5,
                legacy: 1,
                protected: 2
            }
        );
        assert_eq!(
            preflight(&c, &[]).unwrap(),
            BatchMatchPreflight {
                total: 0,
                legacy: 0,
                protected: 0
            }
        );
    }

    #[test]
    fn force_overwrite_replaces_manual_metadata_and_lyrics_and_resets_bias() {
        let c = db();
        let manual = MetadataPatch {
            title: "手动标题".into(),
            ..metadata()
        };
        LibraryRepository::write_metadata(&c, TRACK, &manual, MetadataOverrideSource::Manual)
            .unwrap();
        let local = SaveLyricsInput {
            provider: "local".into(),
            ..lyrics("77")
        };
        LyricsRepository::save(&c, TRACK, &local, true).unwrap();
        LyricsRepository::set_bias(&c, TRACK, 1200).unwrap();

        assert!(snapshot(&c, TRACK, false, true, false).unwrap().protected);
        let prepared = snapshot(&c, TRACK, false, false, true).unwrap();
        assert!(!prepared.protected);
        let guard = MatchGuard {
            force_overwrite: true,
            ..match_guard(&prepared, false)
        };
        assert!(
            commit(
                &c,
                TRACK,
                &prepared.session,
                guard,
                &metadata(),
                &lyrics("42"),
                None
            )
            .unwrap()
        );
        let saved = LibraryRepository::metadata_overrides(&c, TRACK)
            .unwrap()
            .unwrap();
        assert_eq!(saved.source, MetadataOverrideSource::Auto);
        assert_eq!(saved.values[0].as_deref(), Some("红豆"));
        let lyric = LyricsRepository::get(&c, TRACK).unwrap().unwrap();
        assert_eq!(lyric.provider, "qq");
        assert_eq!(lyric.provider_lyric_id, "42");
        assert!(!lyric.selected_manually);
        assert_eq!(lyric.bias_ms, 0);
    }

    #[test]
    fn force_overwrite_still_requires_current_session_and_pair() {
        let c = db();
        LyricsRepository::save(&c, TRACK, &lyrics("77"), true).unwrap();
        let prepared = snapshot(&c, TRACK, false, false, true).unwrap();
        let force = |snapshot, session: &str, pair_version, lyric_token| {
            let guard = MatchGuard {
                force_overwrite: true,
                pair_version,
                lyric_token,
                ..match_guard(snapshot, false)
            };
            commit(&c, TRACK, session, guard, &metadata(), &lyrics("42"), None).unwrap()
        };
        assert!(!force(
            &prepared,
            &prepared.session,
            None,
            prepared.lyric_token.as_deref()
        ));
        assert!(!force(
            &prepared,
            "old session",
            Some(&prepared.pair_version),
            prepared.lyric_token.as_deref()
        ));
        assert!(!force(
            &prepared,
            &prepared.session,
            Some(&prepared.pair_version),
            Some("stale token")
        ));
        LibraryRepository::update_metadata(&c, TRACK, &metadata()).unwrap();
        assert!(!force(
            &prepared,
            &prepared.session,
            Some(&prepared.pair_version),
            prepared.lyric_token.as_deref()
        ));
        assert_eq!(
            LyricsRepository::get(&c, TRACK)
                .unwrap()
                .unwrap()
                .provider_lyric_id,
            "77"
        );
    }

    #[test]
    fn metadata_replaced_after_preparation_invalidates_the_pair() {
        let c = db();
        LibraryRepository::write_metadata(&c, TRACK, &metadata(), MetadataOverrideSource::Legacy)
            .unwrap();
        let prepared = snapshot(&c, TRACK, false, true, false).unwrap();
        c.execute(
            "UPDATE metadata_overrides SET artist='同步更新' WHERE track_id=?1",
            [TRACK],
        )
        .unwrap();
        assert!(!apply_with_legacy(&c, &prepared, true).unwrap());
        assert!(LyricsRepository::get(&c, TRACK).unwrap().is_none());
    }
    fn unseen_track() -> TrackInput {
        TrackInput {
            id: "bilibili:BV1GJ411x7h7:2".into(),
            bvid: "BV1GJ411x7h7".into(),
            aid: None,
            cid: 2,
            page: 2,
            source_title: "第二首原视频".into(),
            source_title_context: None,
            title: "第二首原视频".into(),
            artist: None,
            album: None,
            cover_url: Some("https://example.com/source.jpg".into()),
            duration_seconds: 300,
            uploader_id: None,
            uploader_name: None,
        }
    }
    fn apply_unseen(
        c: &Connection,
        s: &MatchSnapshot,
        track: &TrackInput,
    ) -> Result<bool, CommandError> {
        commit(
            c,
            &track.id,
            &s.session,
            match_guard(s, false),
            &metadata(),
            &lyrics("42"),
            Some(track),
        )
    }
    #[test]
    fn matching_an_unseen_part_atomically_creates_its_track_without_history_or_likes() {
        let c = db();
        let input = unseen_track();
        assert!(snapshot(&c, &input.id, false, false, false).is_err());
        let s = snapshot(&c, &input.id, true, false, false).unwrap();
        assert!(!s.track_exists);
        assert!(!s.protected);
        assert!(LibraryRepository::get(&c, &input.id).unwrap().is_none());
        assert!(apply_unseen(&c, &s, &input).unwrap());

        let track = LibraryRepository::get(&c, &input.id).unwrap().unwrap();
        let chosen = LyricsRepository::get(&c, &input.id).unwrap().unwrap();
        assert_eq!(track.cid, input.cid);
        assert_eq!(track.page, input.page);
        assert_eq!(track.title, metadata().title);
        assert_eq!(track.cover_url, metadata().cover_url);
        assert_eq!(track.source_video_title, input.source_title);
        assert_eq!(chosen.provider_lyric_id, "42");
        assert!(!chosen.selected_manually);
        assert!(
            snapshot(&c, &input.id, true, false, false)
                .unwrap()
                .track_exists
        );
        assert!(!apply_unseen(&c, &s, &input).unwrap());
        let history_and_likes: i64 = c
            .query_row(
                "SELECT (SELECT COUNT(*) FROM play_history) + (SELECT COUNT(*) FROM favorites)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(history_and_likes, 0);
    }
    #[test]
    fn failing_to_save_lyrics_rolls_back_the_unseen_track_and_its_metadata() {
        let c = db();
        let input = unseen_track();
        let s = snapshot(&c, &input.id, true, false, false).unwrap();
        c.execute_batch("CREATE TRIGGER fail_batch BEFORE INSERT ON lyrics BEGIN SELECT RAISE(ABORT,'disk full'); END;")
            .unwrap();
        assert!(apply_unseen(&c, &s, &input).is_err());
        assert!(LibraryRepository::get(&c, &input.id).unwrap().is_none());
        assert!(
            LibraryRepository::metadata_overrides(&c, &input.id)
                .unwrap()
                .is_none()
        );
        let source_exists: bool = c
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM source_items WHERE id=?1)",
                [&input.id],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!source_exists);
    }
    #[test]
    fn stale_unseen_snapshots_cannot_cross_accounts_or_override_manual_lyrics() {
        let mut c = db();
        let input = unseen_track();
        let s = snapshot(&c, &input.id, true, false, false).unwrap();
        c.execute(
            "UPDATE account_session SET token=lower(hex(randomblob(16)))",
            [],
        )
        .unwrap();
        assert!(!apply_unseen(&c, &s, &input).unwrap());
        assert!(LibraryRepository::get(&c, &input.id).unwrap().is_none());

        let s = snapshot(&c, &input.id, true, false, false).unwrap();
        LibraryRepository::upsert(&mut c, &input).unwrap();
        LyricsRepository::save(&c, &input.id, &lyrics("77"), true).unwrap();
        assert!(!apply_unseen(&c, &s, &input).unwrap());
        assert!(
            LibraryRepository::metadata_overrides(&c, &input.id)
                .unwrap()
                .is_none()
        );
        assert_eq!(
            LyricsRepository::get(&c, &input.id)
                .unwrap()
                .unwrap()
                .provider_lyric_id,
            "77"
        );
    }
    #[test]
    fn unseen_source_must_match_the_requested_track_id() {
        let c = db();
        let input = unseen_track();
        let s = snapshot(&c, &input.id, true, false, false).unwrap();
        let id = "bilibili:BV1GJ411x7h7:3";
        assert!(
            commit(
                &c,
                id,
                &s.session,
                MatchGuard::default(),
                &metadata(),
                &lyrics("42"),
                Some(&input)
            )
            .is_err()
        );
        assert!(LibraryRepository::get(&c, &input.id).unwrap().is_none());
        let mut invalid = input;
        invalid.cid = 3;
        assert!(apply_unseen(&c, &s, &invalid).is_err());
    }
    #[test]
    fn commits_matching_metadata_and_lyrics_atomically_without_changing_track_identity() {
        let c = db();
        let s = snapshot(&c, TRACK, false, false, false).unwrap();
        assert!(!s.protected);
        assert!(s.lyric_token.is_none());
        assert!(apply(&c, &s).unwrap());
        let track = LibraryRepository::get(&c, TRACK).unwrap().unwrap();
        let chosen = LyricsRepository::get(&c, TRACK).unwrap().unwrap();
        assert_eq!(track.title, "红豆");
        assert_eq!(track.id, TRACK);
        assert_eq!(track.cid, 1);
        assert_eq!(chosen.provider, "qq");
        assert_eq!(chosen.provider_lyric_id, "42");
        assert!(!chosen.selected_manually);
        assert!(!snapshot(&c, TRACK, false, false, false).unwrap().protected);
        assert!(!apply(&c, &s).unwrap());
    }
    #[test]
    fn manual_pair_preserves_unavailable_fields_and_rejects_invalid_lyrics_without_changing_metadata()
     {
        let c = db();
        LibraryRepository::update_metadata(&c, TRACK, &metadata()).unwrap();
        let patch = MetadataPatch {
            title: "新曲名".into(),
            artist: None,
            album: None,
            cover_url: None,
        };
        let (saved, track) = save_manual_pair(&c, TRACK, patch.clone(), &lyrics("41")).unwrap();
        assert!(saved.selected_manually);
        assert_eq!(track.id, TRACK);
        assert_eq!(track.title, "新曲名");
        assert_eq!(track.cover_url, metadata().cover_url);
        let invalid = SaveLyricsInput {
            parsed_json: "[]".into(),
            ..lyrics("99")
        };
        assert!(
            save_manual_pair(
                &c,
                TRACK,
                MetadataPatch {
                    title: "不能写入".into(),
                    ..patch
                },
                &invalid
            )
            .is_err()
        );
        assert_eq!(
            LibraryRepository::get(&c, TRACK).unwrap().unwrap().title,
            "新曲名"
        );
        assert_eq!(
            LyricsRepository::get(&c, TRACK)
                .unwrap()
                .unwrap()
                .provider_lyric_id,
            "41"
        );
    }
    #[test]
    fn manual_metadata_or_lyrics_wins_a_late_automatic_result() {
        for manual_lyrics in [false, true] {
            let c = db();
            let s = snapshot(&c, TRACK, false, false, false).unwrap();
            if manual_lyrics {
                LyricsRepository::save(&c, TRACK, &lyrics("77"), true).unwrap();
            } else {
                LibraryRepository::update_metadata(
                    &c,
                    TRACK,
                    &MetadataPatch {
                        title: "用户修改".into(),
                        artist: None,
                        album: None,
                        cover_url: None,
                    },
                )
                .unwrap();
            }
            assert!(snapshot(&c, TRACK, false, false, false).unwrap().protected);
            assert!(!apply(&c, &s).unwrap());
            if manual_lyrics {
                assert_eq!(
                    LyricsRepository::get(&c, TRACK)
                        .unwrap()
                        .unwrap()
                        .provider_lyric_id,
                    "77"
                );
                assert!(
                    LibraryRepository::metadata_overrides(&c, TRACK)
                        .unwrap()
                        .is_none()
                );
            } else {
                assert_eq!(
                    LibraryRepository::get(&c, TRACK).unwrap().unwrap().title,
                    "用户修改"
                );
                assert!(LyricsRepository::get(&c, TRACK).unwrap().is_none());
            }
        }
    }
    #[test]
    fn automatic_bias_allows_a_rematch_but_invalidates_an_older_prepare() {
        for bias_ms in [0, -250] {
            let c = db();
            LibraryRepository::write_metadata(
                &c,
                TRACK,
                &metadata(),
                MetadataOverrideSource::Legacy,
            )
            .unwrap();
            let lyrics_before = LyricsRepository::save(&c, TRACK, &lyrics("77"), false).unwrap();
            let before = snapshot(&c, TRACK, false, true, false).unwrap();
            LyricsRepository::set_bias_if_current(
                &c,
                TRACK,
                bias_ms,
                LyricBiasSource::Auto,
                &lyrics_before,
            )
            .unwrap()
            .unwrap();
            assert_eq!(
                preflight(&c, &[TRACK.into()]).unwrap(),
                BatchMatchPreflight {
                    total: 1,
                    protected: 0,
                    legacy: 1
                }
            );
            let prepared = snapshot(&c, TRACK, false, true, false).unwrap();
            assert!(!prepared.protected);
            assert_ne!(before.lyric_token, prepared.lyric_token);
            assert_ne!(before.pair_version, prepared.pair_version);
            assert!(!apply_with_legacy(&c, &before, true).unwrap());
            assert!(apply_with_legacy(&c, &prepared, true).unwrap());
            let saved = LyricsRepository::get(&c, TRACK).unwrap().unwrap();
            assert_eq!(saved.bias_ms, 0);
            assert_eq!(saved.bias_source, LyricBiasSource::None);
        }
    }

    #[test]
    fn existing_bias_and_a_concurrent_bias_adjustment_are_preserved() {
        let c = db();
        LyricsRepository::save(&c, TRACK, &lyrics("77"), false).unwrap();
        let s = snapshot(&c, TRACK, false, false, false).unwrap();
        LyricsRepository::set_bias(&c, TRACK, 1200).unwrap();
        assert!(snapshot(&c, TRACK, false, false, false).unwrap().protected);
        assert!(!apply(&c, &s).unwrap());
        assert_eq!(
            LyricsRepository::get(&c, TRACK).unwrap().unwrap().bias_ms,
            1200
        );
        assert!(
            LibraryRepository::metadata_overrides(&c, TRACK)
                .unwrap()
                .is_none()
        );
    }
    #[test]
    fn selection_aba_and_account_aba_are_rejected() {
        let c = db();
        LyricsRepository::save(&c, TRACK, &lyrics("42"), false).unwrap();
        let s = snapshot(&c, TRACK, false, false, false).unwrap();
        LyricsRepository::save(&c, TRACK, &lyrics("77"), false).unwrap();
        LyricsRepository::save(&c, TRACK, &lyrics("42"), false).unwrap();
        assert!(!apply(&c, &s).unwrap());
        let current = snapshot(&c, TRACK, false, false, false).unwrap();
        c.execute(
            "UPDATE account_session SET token=lower(hex(randomblob(16)))",
            [],
        )
        .unwrap();
        c.execute(
            "UPDATE account_session SET token=lower(hex(randomblob(16)))",
            [],
        )
        .unwrap();
        assert!(!apply(&c, &current).unwrap());
        assert!(
            LibraryRepository::metadata_overrides(&c, TRACK)
                .unwrap()
                .is_none()
        );
    }
    #[test]
    fn sql_failure_after_metadata_insert_rolls_back_both_halves() {
        let c = db();
        LyricsRepository::save(&c, TRACK, &lyrics("77"), false).unwrap();
        let s = snapshot(&c, TRACK, false, false, false).unwrap();
        let before = LyricsRepository::get(&c, TRACK).unwrap().unwrap();
        c.execute_batch("CREATE TRIGGER fail_batch BEFORE UPDATE ON lyrics BEGIN SELECT RAISE(ABORT,'disk full'); END;").unwrap();
        assert!(apply(&c, &s).is_err());
        assert!(
            LibraryRepository::metadata_overrides(&c, TRACK)
                .unwrap()
                .is_none()
        );
        let after = LyricsRepository::get(&c, TRACK).unwrap().unwrap();
        assert_eq!(before.write_token, after.write_token);
        assert_eq!(after.provider_lyric_id, "77");
    }
    #[test]
    fn rejects_deleted_tracks_invalid_sources_and_malformed_or_oversized_payloads() {
        let c = db();
        let s = snapshot(&c, TRACK, false, false, false).unwrap();
        for provider in ["local", "bilibili", "unknown"] {
            let mut input = lyrics("42");
            input.provider = provider.into();
            assert!(
                commit(
                    &c,
                    TRACK,
                    &s.session,
                    MatchGuard::default(),
                    &metadata(),
                    &input,
                    None
                )
                .is_err()
            );
        }
        let mut input = lyrics("42");
        input.raw_text = "x".repeat(2_000_001);
        assert!(
            commit(
                &c,
                TRACK,
                &s.session,
                MatchGuard::default(),
                &metadata(),
                &input,
                None
            )
            .is_err()
        );
        input = lyrics("42");
        input.parsed_json = "{}".into();
        assert!(
            commit(
                &c,
                TRACK,
                &s.session,
                MatchGuard::default(),
                &metadata(),
                &input,
                None
            )
            .is_err()
        );
        input.parsed_json = r#"[{"timeMs":-1,"text":"bad"}]"#.into();
        assert!(
            commit(
                &c,
                TRACK,
                &s.session,
                MatchGuard::default(),
                &metadata(),
                &input,
                None
            )
            .is_err()
        );
        let mut patch = metadata();
        patch.cover_url = Some("javascript:alert(1)".into());
        assert!(
            commit(
                &c,
                TRACK,
                &s.session,
                MatchGuard::default(),
                &patch,
                &lyrics("42"),
                None
            )
            .is_err()
        );
        c.execute("DELETE FROM tracks WHERE id=?1", [TRACK])
            .unwrap();
        assert!(!apply(&c, &s).unwrap());
        assert!(
            LibraryRepository::metadata_overrides(&c, TRACK)
                .unwrap()
                .is_none()
        );
        assert!(snapshot(&c, TRACK, false, false, false).is_err());
    }
}
