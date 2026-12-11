use super::{
    batch_matching::pair_version,
    plugin_platform::{PluginHost, main_window},
    track_enrichment::{ExternalSongFields, apply_song_fields},
};
use crate::{
    infrastructure::{
        database::{Database, account_session},
        plugins::PluginRegistry,
        repositories::{
            collections::{self, Collection},
            library::{LibraryRepository, MetadataOverrideSource, TrackInput},
            lyrics::{LyricBiasSource, LyricsRepository, SaveLyricsInput, StoredLyrics},
            playlists::{FAVORITES_PLAYLIST_ID, PlaylistRepository},
            track_cleanup::collect_unreferenced,
        },
    },
    plugin_runtime::PluginFailure,
    sync::causal,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
};
use tauri::{Manager, WebviewWindow};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlaylistVersion {
    id: String,
    name: String,
    tracks: Vec<String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum PlaylistEdit {
    Rename {
        name: String,
    },
    Delete,
    Add {
        tracks: Vec<TrackInput>,
        position: Option<usize>,
    },
    Remove {
        tracks: Vec<String>,
    },
    Reorder {
        tracks: Vec<String>,
    },
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum LyricEdit {
    Save { lyrics: SaveLyricsInput },
    Offset { milliseconds: i64 },
    Clear,
}

#[derive(Clone, Copy, Deserialize, Eq, Ord, PartialEq, PartialOrd)]
#[serde(rename_all = "camelCase")]
enum MetadataField {
    Title,
    Artist,
    Album,
    Artwork,
}

impl MetadataField {
    fn index(self) -> usize {
        self as usize
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Action {
    Create {
        name: String,
        tracks: Vec<TrackInput>,
    },
    Playlist {
        expected: PlaylistVersion,
        edit: PlaylistEdit,
    },
    Favorite {
        track: Box<TrackInput>,
        enabled: bool,
    },
    Bookmark {
        item: Collection,
        enabled: bool,
    },
    History {
        id: String,
    },
    Metadata {
        id: String,
        expected: String,
        patch: BTreeMap<MetadataField, Option<String>>,
    },
    Lyrics {
        id: String,
        expected: String,
        edit: LyricEdit,
    },
    Enrich {
        track: Box<TrackInput>,
        expected: String,
        song: ExternalSongFields,
        fields: Vec<String>,
        #[serde(default)]
        skip_if_changed: bool,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Applied {
    Playlist { id: String },
    Track { id: String },
    Lyrics { id: String },
    Skipped,
    Changed,
}

fn database_error(_: impl std::fmt::Display) -> PluginFailure {
    PluginFailure::new("internal", "音乐库暂时不可用")
}

fn invalid(message: &str) -> PluginFailure {
    PluginFailure::new("invalid_argument", message)
}

fn conflict(message: &str) -> PluginFailure {
    PluginFailure::new("conflict", message)
}

fn missing() -> PluginFailure {
    PluginFailure::new("not_found", "曲目或歌单已移除")
}

fn playlist_name(name: &str) -> Result<(), PluginFailure> {
    if name.trim().is_empty() || name.chars().count() > 80 {
        return Err(invalid("歌单名称需为 1 到 80 个字符"));
    }
    Ok(())
}

fn ids(c: &Connection, playlist: &str) -> rusqlite::Result<Vec<String>> {
    Ok(PlaylistRepository::tracks(c, playlist)?
        .into_iter()
        .map(|track| track.id)
        .collect())
}

fn verify(c: &Connection, action: &Action) -> Result<(), PluginFailure> {
    match action {
        Action::Playlist { expected, edit } => {
            let playlist = PlaylistRepository::get(c, &expected.id)
                .optional()
                .map_err(database_error)?
                .ok_or_else(missing)?;
            if playlist.name != expected.name
                || ids(c, &expected.id).map_err(database_error)? != expected.tracks
            {
                return Err(conflict("歌单已更新，请重新读取"));
            }
            if expected.id == FAVORITES_PLAYLIST_ID
                && matches!(edit, PlaylistEdit::Rename { .. } | PlaylistEdit::Delete)
            {
                return Err(PluginFailure::new("read_only", "默认歌单不能重命名或删除"));
            }
        }
        Action::Metadata { id, expected, .. } | Action::Lyrics { id, expected, .. } => {
            verify_track_version(c, id, expected)?;
        }
        Action::Enrich {
            track, expected, ..
        } => verify_track_version(c, &track.id, expected)?,
        _ => {}
    }
    Ok(())
}

fn verify_track_version(c: &Connection, id: &str, expected: &str) -> Result<(), PluginFailure> {
    if pair_version(c, id).map_err(|error| database_error(error.message))? != expected {
        return Err(conflict("歌曲资料或歌词已更新，请重新读取"));
    }
    Ok(())
}

fn store_track(c: &Connection, track: &TrackInput) -> Result<(), PluginFailure> {
    super::commands::validate_track(track).map_err(|error| invalid(&error.message))?;
    if LibraryRepository::get(c, &track.id)
        .map_err(database_error)?
        .is_none()
    {
        LibraryRepository::upsert_source(c, track).map_err(database_error)?;
    }
    Ok(())
}

fn store_tracks(c: &Connection, tracks: Vec<TrackInput>) -> Result<Vec<String>, PluginFailure> {
    for track in &tracks {
        store_track(c, track)?;
    }
    Ok(tracks.into_iter().map(|track| track.id).collect())
}

fn modify_playlist(
    c: &Connection,
    root: &Path,
    id: &str,
    edit: PlaylistEdit,
    cleanup: &mut Vec<String>,
) -> Result<Applied, PluginFailure> {
    PlaylistRepository::get(c, id)
        .optional()
        .map_err(database_error)?
        .ok_or_else(missing)?;
    match edit {
        PlaylistEdit::Rename { name } => {
            playlist_name(&name)?;
            PlaylistRepository::rename(c, id, &name).map_err(database_error)?;
        }
        PlaylistEdit::Delete => {
            cleanup.extend(PlaylistRepository::unlink_playlist(c, id).map_err(database_error)?);
            return Ok(Applied::Changed);
        }
        PlaylistEdit::Add { tracks, position } => {
            let incoming = store_tracks(c, tracks)?;
            let old = ids(c, id).map_err(database_error)?;
            PlaylistRepository::add_tracks_in_transaction(c, id, &incoming, true)
                .map_err(database_error)?;
            if let Some(position) = position {
                let set: HashSet<_> = incoming.iter().cloned().collect();
                let mut seen = HashSet::new();
                let mut desired: Vec<_> = old
                    .into_iter()
                    .filter(|track| !set.contains(track))
                    .collect();
                let position = position.min(desired.len());
                desired.splice(
                    position..position,
                    incoming
                        .into_iter()
                        .filter(|track| seen.insert(track.clone())),
                );
                reorder(c, root, id, &desired)?;
            }
        }
        PlaylistEdit::Remove { tracks } => {
            for track in tracks {
                if PlaylistRepository::unlink_track(c, id, &track).map_err(database_error)? > 0 {
                    cleanup.push(track);
                }
            }
        }
        PlaylistEdit::Reorder { tracks } => reorder(c, root, id, &tracks)?,
    }
    Ok(Applied::Playlist { id: id.to_owned() })
}

fn reorder(c: &Connection, root: &Path, id: &str, tracks: &[String]) -> Result<(), PluginFailure> {
    let current = ids(c, id).map_err(database_error)?;
    if !PlaylistRepository::reorder_in_transaction(c, root, id, &current, tracks)
        .map_err(database_error)?
    {
        return Err(conflict("排序须包含歌单当前的全部曲目"));
    }
    Ok(())
}

fn update_metadata(
    c: &Connection,
    id: &str,
    patch: BTreeMap<MetadataField, Option<String>>,
) -> Result<(), PluginFailure> {
    LibraryRepository::get(c, id)
        .map_err(database_error)?
        .ok_or_else(missing)?;
    let mut values = LibraryRepository::metadata_overrides(c, id)
        .map_err(database_error)?
        .map(|row| row.values)
        .unwrap_or_default();
    for (field, value) in patch {
        if value.as_ref().is_some_and(|text| match field {
            MetadataField::Title => text.trim().is_empty() || text.chars().count() > 1000,
            MetadataField::Artist | MetadataField::Album => text.chars().count() > 1000,
            MetadataField::Artwork => {
                text.len() > 4000
                    || url::Url::parse(text).map_or(true, |url| {
                        url.scheme() != "https" || url.host_str().is_none()
                    })
            }
        }) {
            return Err(invalid("歌曲资料字段无效"));
        }
        values[field.index()] = value;
    }
    if values.iter().all(Option::is_none) {
        c.execute("DELETE FROM metadata_overrides WHERE track_id=?1", [id])
            .map_err(database_error)?;
    } else {
        LibraryRepository::save_metadata_overrides(
            c,
            id,
            values.each_ref().map(Option::as_deref),
            MetadataOverrideSource::Manual,
        )
        .map_err(database_error)?;
    }
    Ok(())
}

fn update_lyrics(
    c: &Connection,
    id: &str,
    edit: LyricEdit,
) -> Result<Option<StoredLyrics>, PluginFailure> {
    LibraryRepository::get(c, id)
        .map_err(database_error)?
        .ok_or_else(missing)?;
    let current = LyricsRepository::get(c, id).map_err(database_error)?;
    match edit {
        LyricEdit::Save { lyrics } => {
            if lyrics.raw_text.len() > 2_000_000
                || lyrics.parsed_json.len() > 2_000_000
                || !matches!(
                    lyrics.provider.as_str(),
                    "lrclib" | "netease" | "qq" | "local"
                )
                || !serde_json::from_str::<Value>(&lyrics.parsed_json)
                    .is_ok_and(|data| data.is_array())
            {
                return Err(invalid("歌词内容无效"));
            }
            LyricsRepository::save(c, id, &lyrics, true)
                .map(Some)
                .map_err(database_error)
        }
        LyricEdit::Clear => match current {
            Some(current) => {
                LyricsRepository::clear_if_current(c, &current).map_err(database_error)
            }
            None => Ok(None),
        },
        LyricEdit::Offset { milliseconds } => {
            let current = current.ok_or_else(missing)?;
            if milliseconds.unsigned_abs() > 86_400_000 {
                return Err(invalid("歌词偏移超出范围"));
            }
            LyricsRepository::set_bias_if_current(
                c,
                id,
                milliseconds,
                LyricBiasSource::Manual,
                &current,
            )
            .map_err(database_error)
        }
    }
}

fn apply(
    c: &Connection,
    root: &Path,
    action: Action,
    cleanup: &mut Vec<String>,
) -> Result<Applied, PluginFailure> {
    match action {
        Action::Create { name, tracks } => {
            playlist_name(&name)?;
            let tracks = store_tracks(c, tracks)?;
            let id = uuid::Uuid::new_v4().to_string();
            PlaylistRepository::create(c, &id, &name).map_err(database_error)?;
            PlaylistRepository::add_tracks_in_transaction(c, &id, &tracks, true)
                .map_err(database_error)?;
            Ok(Applied::Playlist { id })
        }
        Action::Playlist { expected, edit } => {
            modify_playlist(c, root, &expected.id, edit, cleanup)
        }
        Action::Favorite { track, enabled } => {
            if enabled {
                store_track(c, &track)?;
                LibraryRepository::set_favorite(c, &track.id, true).map_err(database_error)?;
            } else if PlaylistRepository::unlink_track(c, FAVORITES_PLAYLIST_ID, &track.id)
                .map_err(database_error)?
                > 0
            {
                cleanup.push(track.id.clone());
            }
            Ok(Applied::Track { id: track.id })
        }
        Action::Bookmark { item, enabled } => {
            let id = item.bvid.clone();
            if !enabled
                || !c
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM collections WHERE bvid=?1)",
                        [&id],
                        |row| row.get::<_, bool>(0),
                    )
                    .map_err(database_error)?
            {
                cleanup.extend(
                    collections::change_in_transaction(
                        c,
                        if enabled { "save" } else { "remove" },
                        &id,
                        "",
                        Some(item),
                    )
                    .map_err(|message| invalid(&message))?,
                );
            }
            Ok(Applied::Changed)
        }
        Action::History { id } => {
            let candidates = crate::sync::unlink_history_in_extension_transaction(c, &id)
                .map_err(database_error)?
                .ok_or_else(|| conflict("历史同步设置已变更，请重试"))?;
            cleanup.extend(candidates);
            Ok(Applied::Changed)
        }
        Action::Metadata { id, patch, .. } => {
            update_metadata(c, &id, patch)?;
            Ok(Applied::Track { id })
        }
        Action::Lyrics { id, edit, .. } => {
            update_lyrics(c, &id, edit)?;
            Ok(Applied::Lyrics { id })
        }
        Action::Enrich {
            track,
            song,
            fields,
            ..
        } => {
            super::commands::validate_track(&track).map_err(|error| invalid(&error.message))?;
            let result = apply_song_fields(
                c,
                &track,
                song,
                fields.iter().any(|field| field == "metadata"),
                fields.iter().any(|field| field == "lyrics"),
            )
            .map_err(|error| invalid(&error.message))?;
            Ok(if result.lyrics.is_some() {
                Applied::Lyrics { id: track.id }
            } else {
                Applied::Track { id: track.id }
            })
        }
    }
}

fn result(c: &Connection, applied: Applied) -> Result<Value, PluginFailure> {
    let with_lyrics = matches!(&applied, Applied::Lyrics { .. });
    Ok(match applied {
        Applied::Playlist { id } => match PlaylistRepository::get(c, &id)
            .optional()
            .map_err(database_error)?
        {
            Some(playlist) => {
                json!({"playlist": playlist, "ids": ids(c, &id).map_err(database_error)?})
            }
            None => json!({}),
        },
        Applied::Track { id } | Applied::Lyrics { id } => {
            let lyrics = if with_lyrics {
                LyricsRepository::get(c, &id).map_err(database_error)?
            } else {
                None
            };
            json!({"track": LibraryRepository::get(c, &id).map_err(database_error)?,
                "lyrics": lyrics, "revision": pair_version(c, &id).map_err(|error| database_error(error.message))?})
        }
        Applied::Skipped => json!({"skipped": true}),
        Applied::Changed => json!({}),
    })
}

fn commit(
    c: &mut Connection,
    root: &Path,
    plugin: &str,
    operation: &str,
    raw: Vec<Value>,
) -> Result<Value, PluginFailure> {
    if operation.is_empty() || operation.len() > 256 || raw.is_empty() || raw.len() > 200 {
        return Err(invalid("音乐库提交范围无效"));
    }
    let signature = causal::hash(&serde_json::to_vec(&raw).map_err(database_error)?);
    let tx = c.transaction().map_err(database_error)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS extension_library_receipts(
            plugin TEXT NOT NULL, operation TEXT NOT NULL, signature TEXT NOT NULL, outcome TEXT NOT NULL,
            PRIMARY KEY(plugin, operation))",
    ).map_err(database_error)?;
    let prior: Option<(String, String)> = tx.query_row(
        "SELECT signature,outcome FROM extension_library_receipts WHERE plugin=?1 AND operation=?2",
        params![plugin, operation],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional().map_err(database_error)?;
    let replayed = prior.is_some();
    let applied: Vec<Applied> = if let Some((stored, outcome)) = prior {
        if stored != signature {
            return Err(conflict("同一操作编号的内容已变更"));
        }
        serde_json::from_str(&outcome).map_err(database_error)?
    } else {
        let actions: Vec<Action> = raw
            .into_iter()
            .map(serde_json::from_value)
            .collect::<Result<_, _>>()
            .map_err(|_| invalid("音乐库操作参数无效"))?;
        let mut skipped = vec![false; actions.len()];
        for (index, action) in actions.iter().enumerate() {
            if let Err(error) = verify(&tx, action) {
                if error.code == "conflict"
                    && matches!(
                        action,
                        Action::Enrich {
                            skip_if_changed: true,
                            ..
                        }
                    )
                {
                    skipped[index] = true;
                    continue;
                }
                return Ok(json!({"failure": {"index": index, "code": error.code}}));
            }
        }
        let mut applied = Vec::with_capacity(actions.len());
        let mut cleanup = Vec::new();
        for (index, (action, skipped)) in actions.into_iter().zip(skipped).enumerate() {
            if skipped {
                applied.push(Applied::Skipped);
                continue;
            }
            match apply(&tx, root, action, &mut cleanup) {
                Ok(item) => applied.push(item),
                Err(error) => return Ok(json!({"failure": {"index": index, "code": error.code}})),
            }
        }
        collect_unreferenced(&tx, &cleanup).map_err(database_error)?;
        let outcome = serde_json::to_string(&applied).map_err(database_error)?;
        tx.execute(
            "INSERT INTO extension_library_receipts VALUES(?1,?2,?3,?4)",
            params![plugin, operation, signature, outcome],
        )
        .map_err(database_error)?;
        applied
    };
    let results = applied
        .into_iter()
        .map(|item| result(&tx, item))
        .collect::<Result<Vec<_>, _>>()?;
    tx.commit().map_err(database_error)?;
    Ok(json!({"applied": results, "replayed": replayed}))
}

#[tauri::command]
pub async fn extension_library_commit(
    window: WebviewWindow,
    request: String,
    operation: String,
    actions: Vec<Value>,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let app = window.app_handle().clone();
    let methods = [
        "library.commit",
        "library.choosePlaylist",
        "workspace.showActions",
    ];
    tauri::async_runtime::spawn_blocking(move || {
        tauri::async_runtime::block_on(async move {
            let host = app.state::<PluginHost>();
            let owner = host.prompted_owner(&request, &methods)?;
            let registry = app.state::<PluginRegistry>();
            let (digest, grants) = owner.storage_identity();
            let stale = || PluginFailure::new("stale_context", "插件、权限或账号已切换");
            let _authority = registry
                .lock_active_executable(&owner.id, digest, grants)
                .await
                .ok_or_else(stale)?;
            let database = app.state::<Database>();
            let mut c = database.0.lock().map_err(database_error)?;
            if host.prompted_owner(&request, &methods).is_err()
                || account_session(&c).map_err(database_error)? != owner.account()
            {
                return Err(stale());
            }
            commit(&mut c, &database.1, &owner.id, &operation, actions)
        })
    })
    .await
    .map_err(database_error)?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn library() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        crate::infrastructure::migrations::migrate(&c).unwrap();
        c
    }

    fn track(cid: i64) -> Value {
        json!({
            "id": format!("bilibili:BV1234567890:{cid}"), "bvid": "BV1234567890",
            "cid": cid, "page": 1, "sourceTitle": "Source video", "title": "Source title",
            "artist": "Source artist", "durationSeconds": 180,
        })
    }

    fn submit(
        c: &mut Connection,
        operation: &str,
        actions: Vec<Value>,
    ) -> Result<Value, PluginFailure> {
        commit(c, Path::new("."), "test.author", operation, actions)
    }

    #[test]
    fn a_failed_second_action_rolls_back_playlist_source_and_operation_receipt() {
        let mut c = library();
        let result = submit(
            &mut c,
            "create",
            vec![
                json!({"kind": "create", "name": "Will roll back", "tracks": [track(1)]}),
                json!({"kind": "create", "name": "", "tracks": []}),
            ],
        )
        .unwrap();
        assert_eq!(
            result["failure"],
            json!({"code":"invalid_argument","index":1})
        );
        assert_eq!(PlaylistRepository::list(&c).unwrap().len(), 1);
        assert!(
            LibraryRepository::get(&c, "bilibili:BV1234567890:1")
                .unwrap()
                .is_none()
        );
        let ok = submit(
            &mut c,
            "create",
            vec![json!({"kind": "create", "name": "Retry", "tracks": [track(1)]})],
        )
        .unwrap();
        assert_eq!(ok["applied"][0]["playlist"]["trackCount"], 1);
    }

    #[test]
    fn local_receipt_is_idempotent_even_after_the_original_playlist_revision_changes() {
        let mut c = library();
        let first = submit(
            &mut c,
            "base",
            vec![json!({"kind": "create", "name": "My list", "tracks": []})],
        )
        .unwrap();
        let id = first["applied"][0]["playlist"]["id"].as_str().unwrap();
        let add = json!({"kind":"playlist", "expected": {"id":id,"name":"My list","tracks":[]}, "edit":{"kind":"add","tracks":[track(2)]}});
        let applied = submit(&mut c, "add", vec![add.clone()]).unwrap();
        assert_eq!(
            applied["applied"][0]["ids"],
            json!(["bilibili:BV1234567890:2"])
        );
        let repeated = submit(&mut c, "add", vec![add.clone()]).unwrap();
        assert_eq!(repeated["replayed"], true);
        let mut different = add.clone();
        different["edit"]["tracks"] = json!([track(3)]);
        assert_eq!(
            submit(&mut c, "add", vec![different]).unwrap_err().code,
            "conflict"
        );
        assert_eq!(
            submit(&mut c, "other", vec![add]).unwrap()["failure"]["code"],
            "conflict"
        );
    }

    #[test]
    fn moving_the_last_reference_between_playlists_preserves_personalization() {
        let mut c = library();
        let id = "bilibili:BV1234567890:6";
        let list = submit(
            &mut c,
            "base",
            vec![
                json!({"kind":"create","name":"First","tracks":[track(6)]}),
                json!({"kind":"create","name":"Second","tracks":[]}),
            ],
        )
        .unwrap();
        let first = &list["applied"][0]["playlist"]["id"];
        let second = &list["applied"][1]["playlist"]["id"];
        let expected = pair_version(&c, id).unwrap();
        submit(&mut c, "title", vec![
            json!({"kind":"metadata","id":id,"expected":expected,"patch":{"title":"Personal title"}}),
        ]).unwrap();
        let moved = submit(&mut c, "move", vec![
            json!({"kind":"playlist","expected":{"id":first,"name":"First","tracks":[id]},"edit":{"kind":"remove","tracks":[id]}}),
            json!({"kind":"playlist","expected":{"id":second,"name":"Second","tracks":[]},"edit":{"kind":"add","tracks":[track(6)]}}),
        ]).unwrap();
        assert_eq!(moved["applied"][0]["ids"], json!([]));
        assert_eq!(moved["applied"][1]["ids"], json!([id]));
        assert_eq!(
            LibraryRepository::get(&c, id).unwrap().unwrap().title,
            "Personal title"
        );
    }

    #[test]
    fn stale_optional_enrichment_does_not_block_playlist_addition_or_replace_user_metadata() {
        let mut c = library();
        let id = "bilibili:BV1234567890:6";
        let base = submit(
            &mut c,
            "base",
            vec![
                json!({"kind":"create","name":"Daily","tracks":[]}),
                json!({"kind":"favorite","track":track(6),"enabled":true}),
            ],
        )
        .unwrap();
        let list = &base["applied"][0]["playlist"]["id"];
        let revision = pair_version(&c, id).unwrap();
        submit(&mut c, "edit", vec![
            json!({"kind":"metadata","id":id,"expected":revision,"patch":{"title":"User title"}}),
        ]).unwrap();
        let mut enrich = json!({"kind":"enrich","track":track(6),"expected":revision,"fields":["metadata","lyrics"],
            "song":{"songId":"42","title":"Provider title","artists":["Artist"]}});
        let add = json!({"kind":"playlist","expected":{"id":list,"name":"Daily","tracks":[]},"edit":{"kind":"add","tracks":[track(6)]}});
        let strict = submit(&mut c, "strict", vec![enrich.clone(), add.clone()]).unwrap();
        assert_eq!(strict["failure"], json!({"index":0,"code":"conflict"}));
        enrich["skipIfChanged"] = json!(true);
        let actions = vec![enrich, add];
        let applied = submit(&mut c, "optional", actions.clone()).unwrap();
        let replayed = submit(&mut c, "optional", actions).unwrap();
        assert_eq!(applied["applied"][0]["skipped"], true);
        assert_eq!(replayed["applied"][0]["skipped"], true);
        assert_eq!(applied["applied"][1]["ids"], json!([id]));
        assert_eq!(
            LibraryRepository::get(&c, id).unwrap().unwrap().title,
            "User title"
        );
        assert!(LyricsRepository::get(&c, id).unwrap().is_none());
    }

    #[test]
    fn metadata_and_lyrics_share_one_version_and_clear_restores_source_fields() {
        let mut c = library();
        let id = "bilibili:BV1234567890:6";
        submit(
            &mut c,
            "favorite",
            vec![json!({"kind":"favorite", "track": track(6), "enabled":true})],
        )
        .unwrap();
        let expected = pair_version(&c, id).unwrap();
        let result = submit(&mut c, "pair", vec![
            json!({"kind":"metadata","id":id,"expected":expected,"patch":{"title":"New title","artist":"New artist"}}),
            json!({"kind":"lyrics","id":id,"expected":expected,"edit":{"kind":"save","lyrics":{"provider":"local","providerLyricId":"0","rawText":"[00:01.000]word","parsedJson":"[{\"timeMs\":1000,\"text\":\"word\"}]"}}}),
        ]).unwrap();
        assert_eq!(result["applied"][0]["track"]["title"], "New title");
        assert_eq!(result["applied"][1]["lyrics"]["rawText"], "[00:01.000]word");
        let expected = pair_version(&c, id).unwrap();
        let result = submit(
            &mut c,
            "clear",
            vec![json!({"kind":"metadata","id":id,"expected":expected,"patch":{"title":null}})],
        )
        .unwrap();
        assert_eq!(result["applied"][0]["track"]["title"], "Source title");
        assert_eq!(result["applied"][0]["track"]["artist"], "New artist");
        assert_eq!(result["applied"][0]["track"]["titleOverridden"], false);
    }
}
