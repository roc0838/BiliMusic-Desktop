use super::*;
use crate::infrastructure::{migrations, repositories::auth::AuthRepository};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{fs, path::PathBuf, sync::Mutex};

const TRACK: &str = "bilibili:BV1xx411c7mD:1";

struct TempDirectory(PathBuf);

impl TempDirectory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("bilimusic-backup-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path.canonicalize().unwrap())
    }
}

impl Drop for TempDirectory {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn database(root: &TempDirectory, uid: &str) -> (Database, String) {
    let c = Connection::open_in_memory().unwrap();
    migrations::migrate(&c).unwrap();
    super::super::storage::init(&c).unwrap();
    if !uid.is_empty() {
        fs::write(root.0.join("active-profile"), uid).unwrap();
    }
    let session = account_session(&c).unwrap();
    (Database(Mutex::new(c), root.0.clone()), session)
}

fn seed_user(db: &Database, name: &str) {
    let c = db.0.lock().unwrap();
    c.execute_batch(
        "INSERT INTO source_items(id,provider,bvid,cid)
            VALUES('bilibili:BV1xx411c7mD:1','bilibili','BV1xx411c7mD',1);
         INSERT INTO tracks(id,source_item_id,title) VALUES('bilibili:BV1xx411c7mD:1','bilibili:BV1xx411c7mD:1','Song');
         INSERT INTO favorites(track_id) VALUES('bilibili:BV1xx411c7mD:1');
         INSERT INTO play_history(track_id,played_at,progress_seconds)
            VALUES('bilibili:BV1xx411c7mD:1','2026-12-01 00:00:01',12);
         INSERT INTO lyrics(track_id,provider,provider_lyric_id,raw_text,parsed_json,bias_ms,selected_manually,bias_source)
            VALUES('bilibili:BV1xx411c7mD:1','netease','123','DEVICE-LYRIC-TEXT','[]',42,1,'manual');
         INSERT INTO collections(bvid) VALUES('BV1xx411c7mD');
         INSERT INTO collection_progress(reference,bvid,cid,position_ms,observed_at)
            VALUES('BV1xx411c7mD','BV1xx411c7mD',1,123,456);
         INSERT INTO listening_totals VALUES('bilibili:BV1xx411c7mD:1',35);",
    ).unwrap();
    c.execute("INSERT INTO playlists(id,name) VALUES('shared',?1)", [name])
        .unwrap();
    c.execute(
        "INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('shared',?1,0)",
        [TRACK],
    )
    .unwrap();
}

fn seed_device(db: &Database) {
    let c = db.0.lock().unwrap();
    AuthRepository::save_cookie(&c, "bilibili", "SESSDATA=COOKIE-SENTINEL").unwrap();
    c.execute(
        "INSERT INTO collection_snapshots(reference,snapshot) VALUES('season:1:2','COLLECTION-SNAPSHOT-SENTINEL')",
        [],
    ).unwrap();
    c.execute(
        "INSERT INTO sync_settings VALUES(1,?1)",
        [r#"{"password":"WEBDAV-SENTINEL"}"#],
    )
    .unwrap();
    c.execute(
        "INSERT INTO downloads(id,track_id,target_path,status) VALUES('download',?1,'DOWNLOAD-PATH','completed')",
        [TRACK],
    ).unwrap();
    c.execute(
        "INSERT INTO download_options VALUES('download','DOWNLOAD-OPTIONS-SENTINEL',30280,'original',0)",
        [],
    )
    .unwrap();
    c.execute(
        "INSERT INTO offline_subtitles(bvid,cid,language,language_key,label,ai,lines_json)
         VALUES('BV1xx411c7mD',1,'ai-zh','zh','中文',1,'SUBTITLE-SENTINEL')",
        [],
    )
    .unwrap();
    c.execute_batch(
        "INSERT INTO source_items(id,provider,bvid,cid) VALUES('local-source','local','',0);
         INSERT INTO tracks(id,source_item_id,title) VALUES('local-track','local-source','LOCAL-TRACK-SENTINEL');
         INSERT INTO local_audio VALUES('local-track','LOCAL-AUDIO-PATH');
         INSERT INTO playlist_items(playlist_id,track_id,position) VALUES('shared','local-track',1);",
    ).unwrap();
    fs::write(db.1.join("sync-password"), "WEBDAV-FILE-SENTINEL").unwrap();
    fs::create_dir(db.1.join("playback-cache")).unwrap();
    fs::write(db.1.join("playback-cache/chunk"), "CACHE-SENTINEL").unwrap();
}

fn payload(bundle: &files::Bundle) -> library::Library {
    files::parse(&bundle.manifest_json, &bundle.backup_json)
        .unwrap()
        .1
}

fn read_value(db: &Database, sql: &str) -> String {
    db.0.lock()
        .unwrap()
        .query_row(sql, [], |row| row.get(0))
        .unwrap()
}

#[test]
fn backups_preserve_zero_bias_sources_and_infer_missing_legacy_sources() {
    let root = TempDirectory::new();
    let (db, session) = database(&root, "");
    seed_user(&db, "Playlist");
    for (bias, source, legacy) in [
        (0, "auto", "none"),
        (0, "manual", "none"),
        (-250, "manual", "manual"),
    ] {
        db.0.lock()
            .unwrap()
            .execute(
                "UPDATE lyrics SET bias_ms=?1,bias_source=?2,selected_manually=0",
                rusqlite::params![bias, source],
            )
            .unwrap();
        let bundle = build(&db, &session).unwrap();
        let mut data: Value = serde_json::from_str(&bundle.backup_json).unwrap();
        assert_eq!(data["tables"]["lyrics"][0][5], source);
        data["tables"]["lyrics"][0].as_array_mut().unwrap().pop();
        let legacy_backup = serde_json::to_string(&data).unwrap();
        let mut manifest: Value = serde_json::from_str(&bundle.manifest_json).unwrap();
        manifest["backupSize"] = json!(legacy_backup.len());
        manifest["backupSha256"] = json!(super::super::causal::hash(legacy_backup.as_bytes()));
        let (_, legacy_payload) = files::parse(&manifest.to_string(), &legacy_backup).unwrap();
        for (data, expected) in [(payload(&bundle), source), (legacy_payload, legacy)] {
            let target = TempDirectory::new();
            let (dest, dest_session) = database(&target, "");
            restore(&dest, data, ImportMode::Merge, &dest_session).unwrap();
            assert_eq!(
                read_value(&dest, "SELECT bias_source FROM lyrics"),
                expected
            );
        }
    }
}

#[test]
fn exports_two_files_with_sha256_and_rejects_tampering() {
    let root = TempDirectory::new();
    let (db, session) = database(&root, "");
    seed_user(&db, "原始歌单");
    let bundle = build(&db, &session).unwrap();
    let first = files::write_bundle(&root.0, &bundle).unwrap();
    let second = files::write_bundle(&root.0, &bundle).unwrap();
    assert_ne!(first, second);
    assert_eq!(first.file_name().unwrap(), bundle.folder_name.as_str());
    let mut entries: Vec<_> = fs::read_dir(&first)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    entries.sort();
    assert_eq!(entries, ["library-backup.json", "manifest.json"]);
    let (manifest, backup) = files::read_directory(&first).unwrap();
    let info: Value = serde_json::from_str(&manifest).unwrap();
    let digest: String = ring::digest::digest(&ring::digest::SHA256, backup.as_bytes())
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    assert_eq!(info["backupSha256"], digest);
    assert_eq!(info["backupSize"], backup.len());
    assert!(files::parse(&manifest, &backup).is_ok());

    fs::write(
        first.join("library-backup.json"),
        backup.replace("原始歌单", "篡改歌单"),
    )
    .unwrap();
    let (manifest, modified) = files::read_directory(&first).unwrap();
    let error = files::parse(&manifest, &modified).err().unwrap();
    assert!(error.contains("校验失败"));
    let bad_manifest = manifest.replace("library-backup.json", "../library-backup.json");
    assert!(files::parse(&bad_manifest, &backup).is_err());
}

#[test]
fn guest_and_account_exports_include_only_active_portable_data() {
    let root = TempDirectory::new();
    let (db, guest) = database(&root, "");
    seed_user(&db, "Guest playlist");
    seed_device(&db);
    let guest_bundle = build(&db, &guest).unwrap();

    db.switch(Some(9672314), Some("SESSDATA=ACCOUNT-COOKIE"))
        .unwrap();
    let account = account_session(&db.0.lock().unwrap()).unwrap();
    seed_user(&db, "Account playlist");
    let account_bundle = build(&db, &account).unwrap();
    assert!(!account_bundle.backup_json.contains("Guest playlist"));
    assert!(!guest_bundle.backup_json.contains("Account playlist"));
    assert!(build(&db, &guest).is_err());

    for (scope, bundle) in [("guest", guest_bundle), ("account", account_bundle)] {
        let preview = serde_json::to_value(
            local_data_preview_import_payload(
                bundle.manifest_json.clone(),
                bundle.backup_json.clone(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(preview["accountScope"], scope);
        assert_eq!(preview["counts"]["tracks"], 1);
        assert_eq!(preview["counts"]["lyrics"], 1);
        assert_eq!(preview["counts"]["collections"], 1);
        let library: Value = serde_json::from_str(&bundle.backup_json).unwrap();
        assert_eq!(library["listening"][0]["uid"], "");
        assert_eq!(
            library["tables"]["lyrics"][0],
            json!([TRACK, "netease", "123", 42, 1, "manual"])
        );
        for forbidden in [
            "COOKIE",
            "WEBDAV",
            "DOWNLOAD-PATH",
            "DOWNLOAD-OPTIONS-SENTINEL",
            "download_options",
            "SUBTITLE-SENTINEL",
            "COLLECTION-SNAPSHOT-SENTINEL",
            "collection_snapshots",
            "CACHE-SENTINEL",
            "DEVICE-LYRIC-TEXT",
            "LOCAL-AUDIO-PATH",
            "LOCAL-TRACK-SENTINEL",
            "9672314",
            "auth_session",
            "sync_settings",
            "offline_subtitles",
            "downloads",
            "playback-cache",
        ] {
            assert!(
                !bundle.backup_json.contains(forbidden),
                "export contains {forbidden}"
            );
        }
    }
}

#[test]
fn merge_keeps_local_edits_and_is_idempotent() {
    let source = TempDirectory::new();
    let (from, from_session) = database(&source, "41");
    seed_user(&from, "Backup name");
    from.0
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO playlists(id,name) VALUES('new','New playlist')",
            [],
        )
        .unwrap();
    let bundle = build(&from, &from_session).unwrap();

    let dest = TempDirectory::new();
    let (into, session) = database(&dest, "42");
    seed_user(&into, "Local name");
    let mut first = None;
    for _ in 0..2 {
        restore(&into, payload(&bundle), ImportMode::Merge, &session).unwrap();
        let result: Value =
            serde_json::from_str(&build(&into, &session).unwrap().backup_json).unwrap();
        assert_eq!(result["tables"]["playlists"].as_array().unwrap().len(), 2);
        assert_eq!(
            result["tables"]["play_history"].as_array().unwrap().len(),
            1
        );
        assert_eq!(result["listening"].as_array().unwrap().len(), 2);
        assert_eq!(
            read_value(&into, "SELECT name FROM playlists WHERE id='shared'"),
            "Local name"
        );
        if let Some(previous) = &first {
            assert_eq!(&result, previous);
        }
        first = Some(result);
    }
}

#[test]
fn overwrite_restores_portable_data_without_touching_device_data_and_keeps_snapshot() {
    let source = TempDirectory::new();
    let (from, from_session) = database(&source, "");
    seed_user(&from, "Backup name");
    let bundle = build(&from, &from_session).unwrap();

    let dest = TempDirectory::new();
    let (into, session) = database(&dest, "42");
    seed_user(&into, "Before overwrite");
    seed_device(&into);
    into.0
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO playlists(id,name) VALUES('old','Old playlist')",
            [],
        )
        .unwrap();

    let result = restore(&into, payload(&bundle), ImportMode::Overwrite, &session).unwrap();
    let snapshot = PathBuf::from(result.safety_snapshot_path);
    assert_eq!(snapshot.parent(), Some(dest.0.as_path()));
    let (manifest, backup) = files::read_directory(&snapshot).unwrap();
    assert!(files::parse(&manifest, &backup).is_ok());
    assert!(backup.contains("Before overwrite"));
    assert!(backup.contains("Old playlist"));
    assert!(!backup.contains("COOKIE-SENTINEL"));

    for (sql, expected) in [
        ("SELECT group_concat(name) FROM playlists", "Backup name"),
        ("SELECT cover_url FROM collections", ""),
        ("SELECT CAST(bias_ms AS TEXT) FROM lyrics", "42"),
        ("SELECT bias_source FROM lyrics", "manual"),
        ("SELECT target_path FROM downloads", "DOWNLOAD-PATH"),
        (
            "SELECT lines_json FROM offline_subtitles",
            "SUBTITLE-SENTINEL",
        ),
        (
            "SELECT snapshot FROM collection_snapshots",
            "COLLECTION-SNAPSHOT-SENTINEL",
        ),
        (
            "SELECT cookie_header FROM auth_session",
            "SESSDATA=COOKIE-SENTINEL",
        ),
        (
            "SELECT json_extract(json,'$.password') FROM sync_settings",
            "WEBDAV-SENTINEL",
        ),
        ("SELECT path FROM local_audio", "LOCAL-AUDIO-PATH"),
    ] {
        assert_eq!(read_value(&into, sql), expected);
    }
    assert_eq!(
        fs::read_to_string(dest.0.join("playback-cache/chunk")).unwrap(),
        "CACHE-SENTINEL"
    );
    assert_eq!(
        fs::read_to_string(dest.0.join("sync-password")).unwrap(),
        "WEBDAV-FILE-SENTINEL"
    );
}

#[test]
fn failed_overwrite_rolls_back_all_database_changes_and_keeps_snapshot() {
    let source = TempDirectory::new();
    let (from, from_session) = database(&source, "");
    seed_user(&from, "Backup name");
    let bundle = build(&from, &from_session).unwrap();

    let dest = TempDirectory::new();
    let (into, session) = database(&dest, "");
    seed_user(&into, "Keep this");
    let before = build(&into, &session).unwrap().backup_json;
    into.0
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER abort_restore BEFORE INSERT ON collection_progress BEGIN
            SELECT RAISE(ABORT,'injected restore failure');
         END;",
        )
        .unwrap();
    assert!(
        restore(
            &into,
            payload(&bundle),
            ImportMode::Overwrite,
            "stale-session"
        )
        .is_err()
    );
    assert_eq!(
        fs::read_dir(&dest.0)
            .unwrap()
            .filter(|entry| entry
                .as_ref()
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with("BiliMusic-Backup-"))
            .count(),
        0
    );
    let error = restore(&into, payload(&bundle), ImportMode::Overwrite, &session)
        .err()
        .unwrap();
    assert!(error.contains("已回滚"));
    let snapshot = Path::new(error.split_once("安全快照位于 ").unwrap().1);
    let (manifest, backup) = files::read_directory(snapshot).unwrap();
    assert!(files::parse(&manifest, &backup).is_ok());
    assert_eq!(backup, before);
    assert_eq!(build(&into, &session).unwrap().backup_json, before);
}
