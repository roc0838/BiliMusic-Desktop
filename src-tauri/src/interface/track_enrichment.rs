//! Shared policy for applying verified external song data to a track.
use super::error::CommandError;
#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
use crate::infrastructure::database::Database;
use crate::infrastructure::repositories::{
    library::{LibraryRepository, MetadataOverrideSource, MetadataPatch, TrackInput, TrackRecord},
    lyrics::{LyricsRepository, SaveLyricsInput, StoredLyrics},
};
use serde::{Deserialize, Serialize};
#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
use tauri::State;

#[derive(Serialize)]
pub struct EnrichedTrack {
    pub(super) track: TrackRecord,
    pub(super) lyrics: Option<StoredLyrics>,
    pub(super) changed: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSongFields {
    #[serde(default = "default_song_provider")]
    pub(super) provider: String,
    pub(super) song_id: String,
    pub(super) title: String,
    pub(super) artists: Vec<String>,
    pub(super) album: Option<String>,
    pub(super) cover_url: Option<String>,
    pub(super) duration_seconds: Option<f64>,
}

fn default_song_provider() -> String {
    "netease".into()
}

#[cfg(any(desktop, target_os = "ios", target_os = "android", target_env = "ohos"))]
#[tauri::command]
pub fn extension_enrich_track(
    window: tauri::WebviewWindow,
    library: State<'_, Database>,
    expected_account_session: String,
    expected_version: String,
    track: TrackInput,
    song: ExternalSongFields,
    fields: Vec<String>,
) -> Result<EnrichedTrack, CommandError> {
    if window.label() != "main"
        || fields.is_empty()
        || fields
            .iter()
            .any(|field| !matches!(field.as_str(), "metadata" | "lyrics"))
    {
        return Err(CommandError::validation("插件补全操作无效"));
    }
    super::commands::validate_track(&track)?;
    let mut connection = library.0.lock().map_err(CommandError::database)?;
    super::account::check_account_session(&connection, &expected_account_session)?;
    let transaction = connection.transaction().map_err(CommandError::database)?;
    if super::batch_matching::pair_version(&transaction, &track.id)? != expected_version {
        return Err(CommandError::new("conflict", "曲目信息已更新", false));
    }
    let result = apply_song_fields(
        &transaction,
        &track,
        song,
        fields.iter().any(|field| field == "metadata"),
        fields.iter().any(|field| field == "lyrics"),
    )?;
    transaction.commit().map_err(CommandError::database)?;
    Ok(result)
}

pub(super) fn apply_song_fields(
    library: &rusqlite::Connection,
    input: &TrackInput,
    song: ExternalSongFields,
    apply_metadata: bool,
    apply_lyrics: bool,
) -> Result<EnrichedTrack, CommandError> {
    use super::batch_matching::{protected_lyrics, validate_metadata};

    let id = &input.id;
    let existing = LibraryRepository::get(library, id).map_err(CommandError::database)?;
    let selection = LyricsRepository::get(library, id).map_err(CommandError::database)?;
    let apply_metadata = apply_metadata
        && LibraryRepository::metadata_overrides(library, id)
            .map_err(CommandError::database)?
            .is_none();
    let apply_lyrics = apply_lyrics && !selection.as_ref().is_some_and(protected_lyrics);
    if existing.is_none() {
        LibraryRepository::upsert_source(library, input).map_err(CommandError::database)?;
    }
    let metadata = apply_metadata
        .then(|| {
            let artists = song
                .artists
                .iter()
                .map(|artist| artist.trim())
                .filter(|artist| !artist.is_empty())
                .collect::<Vec<_>>()
                .join(" / ");
            MetadataPatch {
                title: song.title,
                artist: (!artists.is_empty()).then_some(artists),
                album: song.album.filter(|album| !album.trim().is_empty()),
                cover_url: song.cover_url.filter(|cover| !cover.trim().is_empty()),
            }
        })
        .filter(|patch| validate_metadata(patch).is_ok());
    let track = if let Some(metadata) = &metadata {
        LibraryRepository::write_metadata(library, id, metadata, MetadataOverrideSource::Auto)
            .map_err(CommandError::database)?;
        LibraryRepository::get(library, id)
            .map_err(CommandError::database)?
            .ok_or_else(|| CommandError::validation("曲目未写入曲库"))?
    } else if let Some(track) = existing {
        track
    } else {
        LibraryRepository::get(library, id)
            .map_err(CommandError::database)?
            .ok_or_else(|| CommandError::validation("曲目未写入曲库"))?
    };
    let same_recording_length = song.duration_seconds.is_none_or(|length| {
        length <= 0.0
            || track.duration_seconds == 0
            || (length - track.duration_seconds as f64).abs() <= (length * 0.08).max(15.0)
    });
    let has_lyric_id = matches!(song.provider.as_str(), "netease" | "qq" | "lrclib")
        && song.song_id.parse::<i64>().is_ok_and(|id| id > 0);
    let lyrics = if apply_lyrics
        && same_recording_length
        && has_lyric_id
        && !selection.as_ref().is_some_and(|lyric| {
            lyric.provider == song.provider && lyric.provider_lyric_id == song.song_id
        }) {
        Some(
            LyricsRepository::save(
                library,
                id,
                &SaveLyricsInput {
                    provider: song.provider,
                    provider_lyric_id: song.song_id,
                    raw_text: String::new(),
                    parsed_json: "[]".into(),
                },
                false,
            )
            .map_err(CommandError::database)?,
        )
    } else {
        None
    };
    Ok(EnrichedTrack {
        track,
        changed: metadata.is_some() || lyrics.is_some(),
        lyrics,
    })
}
