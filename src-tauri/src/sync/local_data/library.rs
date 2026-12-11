use super::{ImportMode, files::Counts};
use crate::{
    infrastructure::repositories::{imported_entries, list_preferences, lyrics::LyricBiasSource},
    sync::{chapters, favorite_order, model, statistics, visibility},
};
use rusqlite::{Connection, params, params_from_iter, types::ValueRef};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

type Row = Vec<Value>;

// The SQL, columns and key widths are fixed by the format, never supplied by a
// backup. Column types: text, integer, real; uppercase allows NULL.
struct Table {
    name: &'static str,
    columns: &'static str,
    types: &'static str,
    keys: usize,
    filter: &'static str,
    order: &'static str,
}

const TRACKS: &str = "SELECT t.id FROM tracks t JOIN source_items s ON s.id=t.source_item_id
    WHERE s.provider='bilibili' AND NOT EXISTS(SELECT 1 FROM local_audio a WHERE a.track_id=t.id)
    AND (EXISTS(SELECT 1 FROM favorites f WHERE f.track_id=t.id)
      OR EXISTS(SELECT 1 FROM playlist_items p WHERE p.track_id=t.id)
      OR EXISTS(SELECT 1 FROM play_history h WHERE h.track_id=t.id)
      OR EXISTS(SELECT 1 FROM metadata_overrides m WHERE m.track_id=t.id)
      OR EXISTS(SELECT 1 FROM lyrics l WHERE l.track_id=t.id AND (l.selected_manually<>0 OR l.bias_source<>'none' OR l.bias_ms<>0)))";

const TABLES: &[Table] = &[
    Table {
        name: "source_items",
        columns: "id,provider,bvid,aid,cid,page,uploader_id,uploader_name,source_title",
        types: "tttIiiITt",
        keys: 1,
        filter: "WHERE id IN (SELECT source_item_id FROM tracks WHERE id IN backup_tracks)",
        order: "id",
    },
    Table {
        name: "tracks",
        columns: "id,source_item_id,title,artist,album,cover_url,duration_seconds",
        types: "tttTTTi",
        keys: 1,
        filter: "WHERE id IN backup_tracks",
        order: "id",
    },
    Table {
        name: "metadata_overrides",
        columns: "track_id,title,artist,album,cover_url,updated_at",
        types: "tTTTTt",
        keys: 1,
        filter: "WHERE track_id IN backup_tracks",
        order: "track_id",
    },
    Table {
        name: "favorites",
        columns: "track_id,created_at",
        types: "tt",
        keys: 1,
        filter: "WHERE track_id IN backup_tracks",
        order: "track_id",
    },
    Table {
        name: "playlists",
        columns: "id,name,description,cover_url,created_at,updated_at",
        types: "tttTtt",
        keys: 1,
        filter: "",
        order: "id",
    },
    Table {
        name: "playlist_items",
        columns: "playlist_id,track_id,position,created_at",
        types: "ttit",
        keys: 2,
        filter: "WHERE track_id IN backup_tracks",
        order: "playlist_id,position,created_at,track_id",
    },
    Table {
        name: "collection_folders",
        columns: "id,name,scope,created_at",
        types: "tttT",
        keys: 1,
        filter: "",
        order: "id",
    },
    Table {
        name: "collections",
        columns: "bvid,folder_id,title,cover_url,uploader_name,created_at",
        types: "tttttt",
        keys: 1,
        filter: "",
        order: "bvid",
    },
    Table {
        name: "creator_notes",
        columns: "bvid,note",
        types: "tt",
        keys: 1,
        filter: "",
        order: "bvid",
    },
    Table {
        name: "collection_progress",
        columns: "reference,bvid,cid,position_ms,observed_at",
        types: "ttiii",
        keys: 1,
        filter: "",
        order: "reference",
    },
    Table {
        name: "list_preferences",
        columns: "entity,display_rank,sort_rule",
        types: "tTT",
        keys: 1,
        filter: "",
        order: "entity",
    },
    Table {
        name: "play_history",
        columns: "track_id,played_at,progress_seconds",
        types: "ttr",
        keys: 2,
        filter: "WHERE track_id IN backup_tracks",
        order: "played_at,id",
    },
    Table {
        name: "lyrics",
        columns: "track_id,provider,provider_lyric_id,bias_ms,selected_manually,bias_source",
        types: "ttTiit",
        keys: 1,
        filter: "WHERE track_id IN backup_tracks AND (selected_manually<>0 OR bias_source<>'none' OR bias_ms<>0)",
        order: "track_id",
    },
    Table {
        name: "linked_bili_folders",
        columns: "folder_id,name",
        types: "it",
        keys: 1,
        filter: "",
        order: "folder_id",
    },
];

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Library {
    tables: BTreeMap<String, Vec<Row>>,
    local_sort: BTreeMap<String, String>,
    favorite_order: Vec<String>,
    chapters: Vec<chapters::BackupChapter>,
    visibility: Vec<visibility::Rule>,
    imported_entries: BTreeMap<String, imported_entries::Value>,
    listening: Vec<statistics::Bucket>,
}

fn db_error(_: rusqlite::Error) -> String {
    "无法读写本机资料数据库".into()
}
fn invalid() -> String {
    "备份包含无效的用户资料".into()
}

fn portable_cover(url: &str) -> bool {
    model::safe_cover(url)
        && url::Url::parse(url).is_ok_and(|u| {
            u.query().is_none()
                && u.fragment().is_none()
                && u.host_str()
                    .is_some_and(|host| host.parse::<std::net::IpAddr>().is_err())
        })
}

fn rows(c: &Connection, table: &Table) -> Result<Vec<Row>, String> {
    let sql = format!(
        "WITH backup_tracks AS ({TRACKS}) SELECT {} FROM {} {} ORDER BY {}",
        table.columns, table.name, table.filter, table.order
    );
    let mut query = c.prepare(&sql).map_err(db_error)?;
    query
        .query_map([], |r| {
            table
                .columns
                .split(',')
                .enumerate()
                .map(|(i, column)| {
                    Ok(match r.get_ref(i)? {
                        ValueRef::Null => Value::Null,
                        ValueRef::Integer(n) => n.into(),
                        ValueRef::Real(n) => n.into(),
                        ValueRef::Text(_) => {
                            let text: String = r.get(i)?;
                            if column == "cover_url" && !portable_cover(&text) {
                                if table.name == "collections" {
                                    String::new().into()
                                } else {
                                    Value::Null
                                }
                            } else {
                                text.into()
                            }
                        }
                        ValueRef::Blob(_) => return Err(rusqlite::Error::InvalidQuery),
                    })
                })
                .collect()
        })
        .map_err(db_error)?
        .collect::<Result<_, _>>()
        .map_err(db_error)
}

fn has_buckets(c: &Connection) -> Result<bool, String> {
    c.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='listening_buckets')",
        [],
        |r| r.get(0),
    )
    .map_err(db_error)
}

pub fn capture(c: &Connection, root: &Path, uid: &str) -> Result<Library, String> {
    list_preferences::init(c).map_err(db_error)?;
    let mut tables = BTreeMap::new();
    for table in TABLES {
        let mut entries = rows(c, table)?;
        if table.name == "play_history" {
            let mut seen = BTreeSet::new();
            entries.retain(|row| seen.insert((row[0].to_string(), row[1].to_string())));
        }
        tables.insert(table.name.to_owned(), entries);
    }
    let mut query = c
        .prepare("SELECT substr(key,12),value FROM sync_info WHERE key LIKE 'local-sort:%'")
        .map_err(db_error)?;
    let local_sort = query
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(db_error)?
        .collect::<Result<_, _>>()
        .map_err(db_error)?;
    let favorite_order = serde_json::from_str(&favorite_order::positions(c).map_err(db_error)?)
        .map_err(|_| invalid())?;
    let imported_entries = imported_entries::registers(c, false)?
        .into_iter()
        .filter_map(|(id, register)| {
            let mut entry = imported_entries::selected(&register)?;
            if !tables["playlists"]
                .iter()
                .any(|row| row[0] == entry.playlist_id)
            {
                return None;
            }
            entry.song.cover_url = entry.song.cover_url.filter(|url| portable_cover(url));
            if let Some(track) = &mut entry.track {
                track.source_title_context = None;
                track.cover_url = track.cover_url.take().filter(|url| portable_cover(url));
            }
            Some((id, entry))
        })
        .collect();
    let legacy: bool = c
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM listening_totals) OR EXISTS(SELECT 1 FROM listening_days)",
            [],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if legacy {
        statistics::init(c, root, uid)?;
    }
    let listening = if has_buckets(c)? {
        statistics::buckets(c)?
    } else {
        Vec::new()
    };
    let mut data = Library {
        tables,
        local_sort,
        favorite_order,
        chapters: chapters::backup(c)?,
        visibility: visibility::rules(c)?,
        imported_entries,
        listening,
    };
    // Scope is carried in the manifest. Bucket IDs remain stable to deduplicate
    // a backup across devices. The account ID never crosses the backup boundary.
    for bucket in &mut data.listening {
        bucket.uid.clear();
    }
    data.validate()?;
    Ok(data)
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn valid_row(table: &Table, row: &Row) -> bool {
    row.len() == table.types.len()
        && row.iter().zip(table.types.bytes()).all(|(value, kind)| {
            (value.is_null() && kind.is_ascii_uppercase())
                || match kind.to_ascii_lowercase() {
                    b't' => value
                        .as_str()
                        .is_some_and(|s| s.len() <= 256 * 1024 && !s.contains('\0')),
                    b'i' => value.as_i64().is_some(),
                    b'r' => value.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0),
                    _ => false,
                }
        })
        && table.columns.split(',').zip(row).all(|(column, value)| {
            column != "cover_url"
                || value.is_null()
                || (table.name == "collections" && text(value).is_empty())
                || portable_cover(text(value))
        })
        && match table.name {
            "source_items" => {
                text(&row[1]) == "bilibili"
                    && model::track_identity(text(&row[0]))
                        .is_some_and(|(bvid, cid)| row[2] == bvid && row[4] == cid)
            }
            "tracks" => row[0] == row[1] && model::track_identity(text(&row[0])).is_some(),
            "lyrics" => {
                matches!(
                    text(&row[1]),
                    "lrclib" | "netease" | "qq" | "local" | "bilibili"
                ) && row[4].as_i64().is_some_and(|n| n == 0 || n == 1)
                    && LyricBiasSource::parse(text(&row[5])).is_some()
            }
            "list_preferences" => {
                (row[1].is_null() || list_preferences::valid_rank(text(&row[1])))
                    && (row[2].is_null() || list_preferences::valid_rule(text(&row[2])))
            }
            _ => true,
        }
}

impl Library {
    pub fn infer_legacy_lyric_bias_sources(&mut self) {
        for row in self.tables.get_mut("lyrics").into_iter().flatten() {
            if row.len() == 5
                && let Some(bias_ms) = row[3].as_i64()
            {
                row.push(LyricBiasSource::from_legacy(bias_ms).as_str().into());
            }
        }
    }

    pub fn counts(&self) -> Counts {
        Counts {
            playlists: self.tables["playlists"].len(),
            tracks: self.tables["tracks"].len(),
            favorites: self.tables["favorites"].len(),
            collections: self.tables["collections"].len()
                + self.tables["linked_bili_folders"].len(),
            chapters: self.chapters.iter().map(|entry| entry.chapters.len()).sum(),
            lyrics: self.tables["lyrics"].len(),
            listening_records: self
                .listening
                .iter()
                .map(|b| b.daily.values().map(BTreeMap::len).sum::<usize>())
                .sum::<usize>()
                + self.tables["play_history"].len(),
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.tables.len() != TABLES.len() {
            return Err(invalid());
        }
        for table in TABLES {
            let rows = self.tables.get(table.name).ok_or_else(invalid)?;
            let mut seen = BTreeSet::new();
            if !rows.iter().all(|row| {
                valid_row(table, row)
                    && seen.insert(serde_json::to_string(&row[..table.keys]).unwrap_or_default())
            }) {
                return Err(invalid());
            }
        }
        let keys = |table: &str| {
            self.tables[table]
                .iter()
                .map(|row| text(&row[0]))
                .collect::<BTreeSet<_>>()
        };
        let sources = keys("source_items");
        let tracks = keys("tracks");
        let playlists = keys("playlists");
        if sources != tracks
            || ["metadata_overrides", "favorites", "lyrics", "play_history"]
                .iter()
                .any(|name| {
                    self.tables[*name]
                        .iter()
                        .any(|row| !tracks.contains(text(&row[0])))
                })
            || self.tables["playlist_items"]
                .iter()
                .any(|row| !playlists.contains(text(&row[0])) || !tracks.contains(text(&row[1])))
            || self.local_sort.iter().any(|(key, rule)| {
                !key.starts_with("collection:") || !list_preferences::valid_rule(rule)
            })
        {
            return Err(invalid());
        }
        favorite_order::validate(&serde_json::json!(self.favorite_order))?;
        chapters::validate_backup(&self.chapters)?;
        visibility::validate_backup(&self.visibility)?;
        for (key, entry) in &self.imported_entries {
            if !playlists.contains(entry.playlist_id.as_str())
                || entry
                    .song
                    .cover_url
                    .as_deref()
                    .is_some_and(|s| !portable_cover(s))
                || entry
                    .track
                    .as_ref()
                    .and_then(|t| t.cover_url.as_deref())
                    .is_some_and(|s| !portable_cover(s))
            {
                return Err(invalid());
            }
            imported_entries::validate_backup_entry(key, entry)?;
        }
        let mut buckets = BTreeSet::new();
        if !self.listening.iter().all(|bucket| {
            statistics::valid(bucket, "") && buckets.insert((&bucket.source, &bucket.month))
        }) {
            return Err("备份的听歌统计无效".into());
        }
        Ok(())
    }
}

fn sql_value(value: &Value) -> rusqlite::types::Value {
    match value {
        Value::String(text) => text.clone().into(),
        Value::Number(n) => n
            .as_i64()
            .map_or_else(|| n.as_f64().unwrap_or_default().into(), Into::into),
        _ => rusqlite::types::Value::Null,
    }
}

fn apply_rows(
    c: &Connection,
    table: &Table,
    rows: Vec<Row>,
    mode: ImportMode,
    uid: &str,
) -> Result<(), String> {
    let params = vec!["?"; table.types.len()].join(",");
    let sql = match table.name {
        "play_history" => "INSERT INTO play_history(track_id,played_at,progress_seconds)
            SELECT ?1,?2,?3 WHERE NOT EXISTS(SELECT 1 FROM play_history WHERE track_id=?1 AND played_at=?2)".into(),
        "lyrics" => format!("INSERT INTO lyrics({},raw_text,parsed_json) VALUES({params},'','[]')
            ON CONFLICT(track_id) DO UPDATE SET
            raw_text=CASE WHEN lyrics.provider=excluded.provider AND lyrics.provider_lyric_id IS excluded.provider_lyric_id THEN lyrics.raw_text ELSE '' END,
            parsed_json=CASE WHEN lyrics.provider=excluded.provider AND lyrics.provider_lyric_id IS excluded.provider_lyric_id THEN lyrics.parsed_json ELSE '[]' END,
            provider=excluded.provider,provider_lyric_id=excluded.provider_lyric_id,
            bias_ms=excluded.bias_ms,selected_manually=excluded.selected_manually,bias_source=excluded.bias_source
            WHERE {}", table.columns, if mode==ImportMode::Merge { "lyrics.selected_manually=0 AND lyrics.bias_source='none' AND lyrics.bias_ms=0" } else { "1" }),
        "linked_bili_folders" => "INSERT INTO linked_bili_folders(folder_id,name,owner_uid,videos_json,refreshed_at)
            VALUES(?1,?2,?3,'[]',0) ON CONFLICT(folder_id) DO NOTHING".into(),
        "playlist_items" if mode == ImportMode::Merge => "INSERT INTO playlist_items(playlist_id,track_id,position,created_at)
            VALUES(?1,?2,MAX(?3,COALESCE((SELECT MAX(position)+1 FROM playlist_items WHERE playlist_id=?1),0)),?4)
            ON CONFLICT(playlist_id,track_id) DO NOTHING".into(),
        _ => format!("INSERT INTO {}({}) VALUES({params}) ON CONFLICT DO NOTHING", table.name, table.columns),
    };
    let mut statement = c.prepare(&sql).map_err(db_error)?;
    for row in rows {
        let mut values: Vec<_> = row.iter().map(sql_value).collect();
        if table.name == "linked_bili_folders" {
            if uid.is_empty() {
                continue;
            }
            values.push(uid.to_owned().into());
        }
        statement
            .execute(params_from_iter(values))
            .map_err(db_error)?;
    }
    Ok(())
}

pub fn apply(
    c: &Connection,
    root: &Path,
    uid: &str,
    mut data: Library,
    mode: ImportMode,
) -> Result<(), String> {
    list_preferences::init(c).map_err(db_error)?;
    if mode == ImportMode::Overwrite {
        // Tracks and their source identities can still be used by downloads,
        // playback, or local audio. Replace only user-owned relations and edits.
        c.execute_batch(
            "DELETE FROM imported_entry_owned; DELETE FROM imported_entry_mirror_intents;
            DELETE FROM playlist_items; DELETE FROM playlists; DELETE FROM favorites;
            DELETE FROM metadata_overrides; DELETE FROM play_history;
            DELETE FROM lyrics WHERE selected_manually<>0 OR bias_source<>'none' OR bias_ms<>0;
            DELETE FROM collections; DELETE FROM collection_folders; DELETE FROM creator_notes;
            DELETE FROM collection_progress; DELETE FROM list_preferences;
            DELETE FROM sync_info WHERE key LIKE 'local-sort:%';",
        )
        .map_err(db_error)?;
        // Keep refreshed Bili folder data for links that survive the overwrite.
        let mut query = c
            .prepare("SELECT folder_id FROM linked_bili_folders")
            .map_err(db_error)?;
        let current = query
            .query_map([], |r| r.get::<_, i64>(0))
            .map_err(db_error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_error)?;
        for id in current {
            if !data.tables["linked_bili_folders"]
                .iter()
                .any(|r| r[0] == id)
            {
                c.execute("DELETE FROM linked_bili_folders WHERE folder_id=?1", [id])
                    .map_err(db_error)?;
            }
        }
    }
    for table in TABLES {
        let entries = data.tables.remove(table.name).ok_or_else(invalid)?;
        if mode == ImportMode::Overwrite && table.name == "linked_bili_folders" {
            for row in &entries {
                c.execute(
                    "UPDATE linked_bili_folders SET name=?2 WHERE folder_id=?1",
                    params![row[0].as_i64(), text(&row[1])],
                )
                .map_err(db_error)?;
            }
        }
        apply_rows(c, table, entries, mode, uid)?;
    }
    for (key, rule) in data.local_sort {
        c.execute(
            "INSERT INTO sync_info VALUES(?1,?2) ON CONFLICT(key) DO NOTHING",
            params![format!("local-sort:{key}"), rule],
        )
        .map_err(db_error)?;
    }
    let has_order: bool = c
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_info WHERE key='favorite-order')",
            [],
            |r| r.get(0),
        )
        .map_err(db_error)?;
    if mode == ImportMode::Overwrite || (!has_order && !data.favorite_order.is_empty()) {
        favorite_order::save(c, root, &data.favorite_order).map_err(db_error)?;
    }
    chapters::restore_backup(c, root, data.chapters, mode == ImportMode::Overwrite)?;
    visibility::restore_backup(c, root, data.visibility, mode == ImportMode::Overwrite)?;
    imported_entries::restore_backup(c, data.imported_entries, mode == ImportMode::Overwrite)?;
    restore_listening(c, root, uid, data.listening, mode)
}

fn restore_listening(
    c: &Connection,
    root: &Path,
    uid: &str,
    buckets: Vec<statistics::Bucket>,
    mode: ImportMode,
) -> Result<(), String> {
    statistics::init(c, root, uid)?;
    if mode == ImportMode::Overwrite {
        c.execute_batch(
            "DELETE FROM listening_buckets; DELETE FROM listening_source_totals;
            DELETE FROM listening_daily; DELETE FROM listening_totals; DELETE FROM listening_days;",
        )
        .map_err(db_error)?;
        // Start a new writer after replacing counters. An older backup must
        // never rewind a source that has already published higher counters.
        statistics::put_meta(c, "source", &uuid::Uuid::new_v4().to_string())?;
    }
    for mut bucket in buckets {
        if statistics::load(c, &bucket.source, &bucket.month)?.is_none() {
            bucket.uid = uid.into();
            statistics::save(c, &bucket, false, false)?;
        }
    }
    Ok(())
}
