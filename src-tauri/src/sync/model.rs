use crate::infrastructure::repositories::lyrics::LyricBiasSource;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

pub const MAX_BYTES: usize = 3 * 1024 * 1024;
pub const HISTORY_LIMIT: usize = 200;
pub(super) const COLLECTION_PROGRESS_LIMIT: usize = 2000;
pub const MISSING_TRACK: &str = "同步记录缺少歌曲";

fn has_progress_parent(reference: &str, contains: impl Fn(&str) -> bool) -> bool {
    contains(reference)
        || crate::infrastructure::repositories::collections::season_creator_reference(reference)
            .is_some_and(|creator| contains(&creator))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Record {
    pub kind: String,
    pub fields: BTreeMap<String, Value>,
}

impl Record {
    pub(super) fn lyric_bias(&self) -> Option<[Value; 2]> {
        Some([
            self.fields.get("biasMs")?.clone(),
            self.fields
                .get("biasSource")
                .cloned()
                .unwrap_or(Value::Null),
        ])
    }

    pub(super) fn set_lyric_bias(&mut self, bias: Option<[Value; 2]>) {
        for (field, value) in ["biasMs", "biasSource"]
            .into_iter()
            .zip(bias.unwrap_or_default())
        {
            if value.is_null() {
                self.fields.remove(field);
            } else {
                self.fields.insert(field.into(), value);
            }
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub schema: u32,
    pub uid: String,
    pub records: BTreeMap<String, Record>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub key: String,
    pub field: String,
    pub local: Value,
    pub remote: Value,
}
impl Snapshot {
    pub fn empty(uid: &str) -> Self {
        Self {
            schema: 1,
            uid: uid.into(),
            records: BTreeMap::new(),
        }
    }
    pub fn omit_linked_folders(&mut self) {
        self.records.retain(|_, r| r.kind != "linkedFolder");
    }
    pub fn linked_folders(&self) -> Self {
        let mut snapshot = Self::empty(&self.uid);
        snapshot.records = self
            .records
            .iter()
            .filter(|(_, r)| r.kind == "linkedFolder")
            .map(|(k, r)| (k.clone(), r.clone()))
            .collect();
        snapshot
    }
    pub fn omit_folder_scopes(&mut self) {
        for r in self
            .records
            .values_mut()
            .filter(|r| r.kind == "collectionFolder")
        {
            r.fields.remove("scope");
        }
    }
    pub fn omit_creators(&mut self) {
        self.records.retain(|_, r| {
            !((r.kind == "collection" && text(r, "bvid").starts_with("up:"))
                || (r.kind == "collectionProgress" && text(r, "reference").starts_with("up:")))
        });
    }
    pub fn omit_track_positions(&mut self) {
        for record in self
            .records
            .values_mut()
            .filter(|record| record.kind == "history")
        {
            record.fields.remove("resume");
        }
    }
    pub(super) fn omit_followed_season_progress(&mut self) {
        let direct = self.collection_references();
        self.records
            .retain(|_, r| r.kind != "collectionProgress" || direct.contains(text(r, "reference")));
    }
    fn collection_references(&self) -> BTreeSet<String> {
        self.records
            .values()
            .filter(|r| r.kind == "collection")
            .map(|r| text(r, "bvid").to_owned())
            .collect()
    }
    pub fn use_legacy_cloud_format(&mut self) {
        self.records
            .retain(|_, record| record.kind != "collectionProgress");
        for record in self
            .records
            .values_mut()
            .filter(|record| record.kind == "history")
        {
            if let Some(Value::String(time)) = record.fields.get_mut("playedAt")
                && time.as_bytes().get(19) == Some(&b'.')
            {
                time.truncate(19);
            }
        }
    }
    pub fn normalize(&mut self) {
        for r in self.records.values_mut() {
            if r.kind == "collectionFolder"
                && r.fields
                    .get("scope")
                    .is_some_and(|v| v.is_null() || v == "collections")
            {
                r.fields.remove("scope");
            }
            if r.kind == "history" && r.fields.get("resume").is_some_and(Value::is_null) {
                r.fields.remove("resume");
            }
        }
    }
    pub fn compact(&mut self, history: bool) {
        self.normalize();
        if !history {
            self.records
                .retain(|_, r| !matches!(r.kind.as_str(), "history" | "collectionProgress"));
        }
        let mut recent: Vec<_> = self
            .records
            .iter()
            .filter(|(_, r)| r.kind == "history")
            .map(|(k, r)| (k.clone(), text(r, "playedAt").to_owned()))
            .collect();
        recent.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        for (key, _) in recent.into_iter().skip(HISTORY_LIMIT) {
            self.records.remove(&key);
        }
        let lists: BTreeSet<_> = self
            .records
            .iter()
            .filter(|(_, r)| r.kind == "playlist")
            .map(|(k, _)| k.clone())
            .collect();
        let folders: BTreeSet<_> = self
            .records
            .iter()
            .filter(|(_, r)| r.kind == "collectionFolder")
            .map(|(k, _)| k.clone())
            .collect();
        for r in self.records.values_mut().filter(|r| r.kind == "collection") {
            if !text(r, "folderId").is_empty()
                && !folders.contains(&format!("collectionFolder:{}", text(r, "folderId")))
            {
                r.fields
                    .insert("folderId".into(), Value::String(String::new()));
            }
        }
        self.records.retain(|_, r| {
            r.kind != "item" || lists.contains(&format!("playlist:{}", text(r, "playlistId")))
        });
        let collections = self.collection_references();
        self.records.retain(|_, r| {
            r.kind != "collectionProgress"
                || has_progress_parent(text(r, "reference"), |key| collections.contains(key))
        });
        // Keep the established snapshot budget. Direct collection checkpoints
        // retain priority, and followed-only checkpoints use the remainder.
        let mut checkpoints: Vec<_> = self
            .records
            .iter()
            .filter(|(_, r)| r.kind == "collectionProgress")
            .map(|(key, r)| {
                (
                    key,
                    collections.contains(text(r, "reference")),
                    parse_checkpoint(text(r, "checkpoint")).map_or(0, |checkpoint| checkpoint.0),
                )
            })
            .collect();
        if checkpoints.len() > COLLECTION_PROGRESS_LIMIT {
            checkpoints.sort_unstable_by(|a, b| (b.1, b.2).cmp(&(a.1, a.2)).then(a.0.cmp(b.0)));
            let excess: Vec<_> = checkpoints
                .into_iter()
                .skip(COLLECTION_PROGRESS_LIMIT)
                .map(|(key, _, _)| key.clone())
                .collect();
            for key in excess {
                self.records.remove(&key);
            }
        }
        let referenced: BTreeSet<_> = self
            .records
            .values()
            .filter(|r| matches!(r.kind.as_str(), "favorite" | "item" | "history"))
            .map(|r| text(r, "trackId").to_owned())
            .collect();
        self.records.retain(|_, r| {
            !matches!(r.kind.as_str(), "track" | "lyric") || referenced.contains(text(r, "id"))
        });
    }
    /// Song identity is encoded in every live membership or history reference.
    /// Restore only identity. No title, user edits or existence of a membership
    /// can be inferred from a song ID.
    pub fn restore_missing_tracks(&mut self) -> BTreeSet<String> {
        let missing: BTreeSet<_> = self
            .records
            .values()
            .filter(|r| matches!(r.kind.as_str(), "favorite" | "item" | "history"))
            .map(|r| text(r, "trackId").to_owned())
            .filter(|id| !self.records.contains_key(&format!("track:{id}")))
            .collect();
        let mut restored = BTreeSet::new();
        for id in missing {
            let Some((bvid, cid)) = track_identity(&id) else {
                continue;
            };
            let key = format!("track:{id}");
            self.records.insert(
                key.clone(),
                Record {
                    kind: "track".into(),
                    fields: [
                        ("id".into(), Value::from(id.as_str())),
                        ("bvid".into(), Value::from(bvid)),
                        ("cid".into(), Value::from(cid)),
                    ]
                    .into(),
                },
            );
            restored.insert(key);
        }
        restored
    }
    pub fn validate(&self, uid: &str) -> Result<(), String> {
        if self.schema != 1
            || self.uid != uid
            || uid.is_empty()
            || !uid.bytes().all(|b| b.is_ascii_digit())
        {
            return Err("同步资料库账号或版本不匹配".into());
        }
        if self.records.len() > 22_000
            || serde_json::to_vec(self)
                .map_err(|_| "同步数据编码失败")?
                .len()
                > MAX_BYTES
        {
            return Err("同步数据超过3MB或记录数上限".into());
        }
        let mut counts = BTreeMap::<&str, usize>::new();
        for (key, r) in &self.records {
            let allowed: &[&str] = match r.kind.as_str() {
                "track" => &[
                    "id",
                    "bvid",
                    "cid",
                    "overrideTitle",
                    "overrideArtist",
                    "overrideAlbum",
                    "overrideCover",
                ],
                "view" => &["id", "displayRank", "sortRule"],
                "playlist" => &[
                    "id",
                    "name",
                    "description",
                    "coverUrl",
                    "displayRank",
                    "sortRule",
                ],
                "collectionFolder" => &["id", "name", "scope", "displayRank", "sortRule"],
                "linkedFolder" => &["folderId", "name", "displayRank", "sortRule"],
                "collection" => &["bvid", "folderId", "displayRank", "sortRule"],
                "item" => &["playlistId", "trackId", "position"],
                "collectionProgress" => &["reference", "checkpoint"],
                "favorite" => &["trackId"],
                "history" => &["trackId", "playedAt", "resume"],
                "lyric" => &[
                    "id",
                    "provider",
                    "providerLyricId",
                    "biasMs",
                    "manual",
                    "biasSource",
                ],
                _ => return Err("不支持的同步记录".into()),
            };
            if r.fields.keys().any(|k| !allowed.contains(&k.as_str())) {
                return Err("同步包包含不应上传的原始信息".into());
            }
            *counts.entry(&r.kind).or_default() += 1;
            if key.len() > 240
                || r.fields.len() > 24
                || r.fields.values().any(|v| {
                    !matches!(
                        v,
                        Value::String(_) | Value::Number(_) | Value::Bool(_) | Value::Null
                    ) || v.as_str().is_some_and(|s| s.len() > 4096)
                })
            {
                return Err("同步记录格式或字段长度无效".into());
            }
            if r.fields.get("displayRank").is_some_and(|v| {
                !v.as_str()
                    .is_some_and(crate::domain::list_preferences::valid_rank)
            }) || r.fields.get("sortRule").is_some_and(|v| {
                !v.as_str()
                    .is_some_and(crate::domain::list_preferences::valid_rule)
            }) {
                return Err("同步排序设置无效".into());
            }
            let id = text(r, "id");
            let track = text(r, "trackId");
            let valid = match r.kind.as_str() {
                "view" => key == &format!("view:{id}") && matches!(id, "favorites" | "saved"),
                "track" => {
                    key == &format!("track:{id}")
                        && track_identity(id) == Some((text(r, "bvid"), number(r, "cid")))
                }
                "linkedFolder" => {
                    let folder_id = number(r, "folderId");
                    key == &format!("linkedFolder:{folder_id}")
                        && folder_id > 0
                        && folder_id <= 9_007_199_254_740_991
                        && !text(r, "name").trim().is_empty()
                        && text(r, "name").chars().count() <= 160
                }
                "collectionFolder" => {
                    key == &format!("collectionFolder:{id}")
                        && uuid::Uuid::parse_str(id).is_ok()
                        && !text(r, "name").trim().is_empty()
                        && text(r, "name").chars().count() <= 80
                        && matches!(text(r, "scope"), "" | "collections" | "creators")
                }
                "collection" => {
                    key == &format!("collection:{}", text(r, "bvid"))
                        && crate::infrastructure::repositories::collections::valid_reference(text(
                            r, "bvid",
                        ))
                        && (text(r, "folderId").is_empty()
                            || self
                                .records
                                .get(&format!("collectionFolder:{}", text(r, "folderId")))
                                .is_some_and(|folder| {
                                    folder.kind == "collectionFolder"
                                        && (text(folder, "scope").is_empty()
                                            || text(folder, "scope")
                                                == if text(r, "bvid").starts_with("up:") {
                                                    "creators"
                                                } else {
                                                    "collections"
                                                })
                                }))
                }
                "collectionProgress" => {
                    let reference = text(r, "reference");
                    key == &format!("collectionProgress:{reference}")
                        && has_progress_parent(reference, |parent| {
                            self.records
                                .get(&format!("collection:{parent}"))
                                .is_some_and(|r| r.kind == "collection")
                        })
                        && parse_checkpoint(text(r, "checkpoint")).is_some_and(|(_, bvid, _, _)| {
                            reference.starts_with("season:")
                                || reference.starts_with("up:")
                                || reference == bvid
                        })
                }
                "playlist" => {
                    key == &format!("playlist:{id}")
                        && valid_playlist_id(id)
                        && !text(r, "name").trim().is_empty()
                }
                "favorite" => key == &format!("favorite:{track}"),
                "history" => {
                    key == &format!("history:{track}")
                        && valid_history_time(text(r, "playedAt"))
                        && r.fields
                            .get("resume")
                            .is_none_or(|v| v.as_str().and_then(parse_track_position).is_some())
                }
                "item" => {
                    key == &format!("item:{}|{track}", text(r, "playlistId"))
                        && valid_playlist_id(text(r, "playlistId"))
                        && number(r, "position") >= 0
                }
                "lyric" => {
                    key == &format!("lyric:{id}")
                        && matches!(text(r, "provider"), "lrclib" | "netease" | "qq" | "local")
                        && r.fields.get("biasSource").is_none_or(|value| {
                            value.as_str().and_then(LyricBiasSource::parse).is_some()
                        })
                        && r.fields
                            .get("biasMs")
                            .and_then(Value::as_i64)
                            .is_some_and(|bias| {
                                bias.unsigned_abs()
                                    <= crate::infrastructure::repositories::lyrics::MAX_SAFE_BIAS_MS
                            })
                }
                _ => false,
            };
            if !valid {
                return Err(format!("同步记录身份无效（{}）", r.kind));
            }
            if matches!(r.kind.as_str(), "favorite" | "history" | "item")
                && !self
                    .records
                    .get(&format!("track:{track}"))
                    .is_some_and(|r| r.kind == "track")
            {
                return Err(MISSING_TRACK.into());
            }
            for name in ["coverUrl", "overrideCover"] {
                if let Some(value) = r.fields.get(name).and_then(Value::as_str)
                    && !value.is_empty()
                    && !safe_cover(value)
                {
                    return Err("封面必须是可跨设备访问的 HTTPS 地址".into());
                }
            }
        }
        for (kind, limit) in [
            ("collectionFolder", 100),
            ("linkedFolder", 500),
            ("collection", 2000),
            ("collectionProgress", COLLECTION_PROGRESS_LIMIT),
            ("view", 2),
            ("playlist", 500),
            ("track", 5000),
            ("item", 10000),
            ("history", HISTORY_LIMIT),
        ] {
            if counts.get(kind).copied().unwrap_or(0) > limit {
                return Err(format!("{kind}超过同步数量上限{limit}"));
            }
        }
        Ok(())
    }
}
pub fn track_identity(id: &str) -> Option<(&str, i64)> {
    let (bvid, cid) = id.strip_prefix("bilibili:")?.split_once(':')?;
    let value: i64 = cid.parse().ok()?;
    (bvid.starts_with("BV")
        && bvid.bytes().all(|c| c.is_ascii_alphanumeric())
        && value > 0
        && value.to_string() == cid)
        .then_some((bvid, value))
}
fn valid_playlist_id(id: &str) -> bool {
    // Imported playlists retain this identity when matching is resumed or reviewed.
    uuid::Uuid::parse_str(id.strip_prefix("import:").unwrap_or(id)).is_ok()
}
pub(super) fn valid_history_time(time: &str) -> bool {
    matches!(time.len(), 19 | 23)
        && time.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            10 => b == b' ',
            13 | 16 => b == b':',
            19 => b == b'.',
            _ => b.is_ascii_digit(),
        })
}
pub fn parse_checkpoint(value: &str) -> Option<(i64, &str, i64, i64)> {
    let mut fields = value.split(':');
    let time = fields.next()?.parse::<i64>().ok()?;
    let bvid = fields.next()?;
    let cid = fields.next()?.parse::<i64>().ok()?;
    let position = fields.next()?.parse::<i64>().ok()?;
    (fields.next().is_none()
        && time > 0
        && time <= 9_007_199_254_740_991
        && cid > 0
        && (0..=604_800_000).contains(&position)
        && bvid.len() > 2
        && bvid.starts_with("BV")
        && crate::infrastructure::repositories::collections::valid_reference(bvid))
    .then_some((time, bvid, cid, position))
}
pub fn parse_track_position(value: &str) -> Option<(i64, i64)> {
    let (time, position) = value.split_once(':')?;
    if !time.bytes().all(|b| b.is_ascii_digit()) || !position.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let time = time.parse::<i64>().ok()?;
    let position = position.parse::<i64>().ok()?;
    ((1..=9_007_199_254_740_991).contains(&time) && (0..=604_800_000).contains(&position))
        .then_some((time, position))
}
pub fn track_position_order(value: &Value) -> (i64, &str) {
    let raw = value.as_str().unwrap_or_default();
    (parse_track_position(raw).map_or(0, |(time, _)| time), raw)
}
pub fn checkpoint_order(value: &Value) -> (i64, &str) {
    let raw = value.as_str().unwrap_or_default();
    (parse_checkpoint(raw).map_or(0, |entry| entry.0), raw)
}
pub fn safe_cover(value: &str) -> bool {
    url::Url::parse(value).is_ok_and(|u| {
        u.scheme() == "https"
            && u.username().is_empty()
            && u.password().is_none()
            && u.host_str()
                .is_some_and(|h| h != "localhost" && h != "127.0.0.1" && h != "[::1]")
    })
}
pub fn text<'a>(r: &'a Record, k: &str) -> &'a str {
    r.fields.get(k).and_then(Value::as_str).unwrap_or("")
}
pub fn number(r: &Record, k: &str) -> i64 {
    r.fields.get(k).and_then(Value::as_i64).unwrap_or(0)
}
/// Progress is an automatically ordered observation, not an editable library field.
/// Keep playback time and resume position independently: seeking backwards or
/// restarting a song can legitimately produce a newer, smaller position.
pub fn merge_progress_records(l: &Record, r: &Record) -> Option<Record> {
    if l.kind != r.kind {
        return None;
    }
    match l.kind.as_str() {
        "history" => {
            let mut latest = if text(l, "playedAt") >= text(r, "playedAt") {
                l.clone()
            } else {
                r.clone()
            };
            if let Some(position) = [l, r]
                .into_iter()
                .filter_map(|record| record.fields.get("resume"))
                .max_by_key(|value| track_position_order(value))
            {
                latest.fields.insert("resume".into(), position.clone());
            }
            Some(latest)
        }
        "collectionProgress" => [l, r]
            .into_iter()
            .max_by_key(|record| checkpoint_order(&record.fields["checkpoint"]))
            .cloned(),
        _ => None,
    }
}
pub fn merge(
    base: &Snapshot,
    local: &Snapshot,
    remote: &Snapshot,
    resolution: Option<&str>,
) -> (Snapshot, Vec<Conflict>) {
    let (mut base, mut local, mut remote) = (base.clone(), local.clone(), remote.clone());
    base.normalize();
    local.normalize();
    remote.normalize();
    let mut result = Snapshot::empty(&local.uid);
    let mut conflicts = vec![];
    let keys: BTreeSet<_> = base
        .records
        .keys()
        .chain(local.records.keys())
        .chain(remote.records.keys())
        .cloned()
        .collect();
    for key in keys {
        let b = base.records.get(&key);
        let l = local.records.get(&key);
        let r = remote.records.get(&key);
        let progress = l.zip(r).and_then(|(l, r)| merge_progress_records(l, r));
        let value = if let Some(progress) = progress {
            Some(progress)
        } else if key.starts_with("collectionProgress:") {
            if l == b {
                r.cloned()
            } else if r == b {
                l.cloned()
            } else {
                None
            }
        } else if l == r || r == b {
            l.cloned()
        } else if l == b {
            r.cloned()
        } else if let (Some(l), Some(r)) = (l, r) {
            let mut rec = l.clone();
            let paired_bias = rec.kind == "lyric"
                && [Some(l), Some(r), b]
                    .into_iter()
                    .flatten()
                    .any(|record| record.fields.contains_key("biasSource"));
            if paired_bias {
                let base = b.and_then(Record::lyric_bias);
                let local = l.lyric_bias();
                let remote = r.lyric_bias();
                let bias = if local == remote || remote == base {
                    local
                } else if local == base {
                    remote
                } else {
                    conflicts.push(Conflict {
                        key: key.clone(),
                        field: "biasMs".into(),
                        local: serde_json::json!(local),
                        remote: serde_json::json!(remote),
                    });
                    if resolution == Some("remote") {
                        remote
                    } else {
                        local
                    }
                };
                rec.set_lyric_bias(bias);
            }
            let fields: BTreeSet<_> = l
                .fields
                .keys()
                .chain(r.fields.keys())
                .chain(b.into_iter().flat_map(|b| b.fields.keys()))
                .cloned()
                .collect();
            for field in fields {
                if paired_bias && matches!(field.as_str(), "biasMs" | "biasSource") {
                    continue;
                }
                let bv = b.and_then(|b| b.fields.get(&field));
                let lv = l.fields.get(&field);
                let rv = r.fields.get(&field);
                let v = if lv == rv || rv == bv {
                    lv
                } else if lv == bv {
                    rv
                } else {
                    conflicts.push(Conflict {
                        key: key.clone(),
                        field: field.clone(),
                        local: lv.cloned().unwrap_or(Value::Null),
                        remote: rv.cloned().unwrap_or(Value::Null),
                    });
                    if resolution == Some("remote") { rv } else { lv }
                };
                if let Some(v) = v {
                    rec.fields.insert(field, v.clone());
                } else {
                    rec.fields.remove(&field);
                }
            }
            Some(rec)
        } else {
            conflicts.push(Conflict {
                key: key.clone(),
                field: "record".into(),
                local: serde_json::to_value(l).unwrap(),
                remote: serde_json::to_value(r).unwrap(),
            });
            if resolution == Some("local") {
                l.cloned()
            } else if resolution == Some("remote") {
                r.cloned()
            } else {
                None
            }
        };
        if let Some(v) = value {
            result.records.insert(key, v);
        }
    }
    (result, conflicts)
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn track() -> Record {
        Record{kind:"track".into(),fields:serde_json::from_value(json!({"id":"bilibili:BV1:1","bvid":"BV1","cid":1,"overrideTitle":"original","overrideArtist":"a","overrideAlbum":"old"})).unwrap()}
    }
    fn sample() -> Snapshot {
        let mut s = Snapshot::empty("42");
        s.records.insert("track:bilibili:BV1:1".into(), track());
        s.records.insert(
            "favorite:bilibili:BV1:1".into(),
            Record {
                kind: "favorite".into(),
                fields: serde_json::from_value(json!({"trackId":"bilibili:BV1:1"})).unwrap(),
            },
        );
        s
    }
    #[test]
    fn merge_fields_and_detect_collision() {
        let b = sample();
        let mut l = b.clone();
        let mut r = b.clone();
        l.records
            .get_mut("track:bilibili:BV1:1")
            .unwrap()
            .fields
            .insert("overrideArtist".into(), json!("local"));
        r.records
            .get_mut("track:bilibili:BV1:1")
            .unwrap()
            .fields
            .insert("overrideAlbum".into(), json!("remote"));
        let (m, c) = merge(&b, &l, &r, None);
        assert!(c.is_empty());
        assert_eq!(
            text(&m.records["track:bilibili:BV1:1"], "overrideArtist"),
            "local"
        );
        r.records
            .get_mut("track:bilibili:BV1:1")
            .unwrap()
            .fields
            .insert("overrideArtist".into(), json!("other"));
        assert_eq!(merge(&b, &l, &r, None).1.len(), 1);
    }
    #[test]
    fn deletion_does_not_resurrect_and_orphan_removed() {
        let b = sample();
        let l = b.clone();
        let r = Snapshot::empty("42");
        let (mut m, c) = merge(&b, &l, &r, None);
        assert!(c.is_empty());
        m.compact(true);
        assert!(m.records.is_empty());
        let mut s = sample();
        s.records.remove("favorite:bilibili:BV1:1");
        s.compact(true);
        assert!(s.records.is_empty());
    }
    #[test]
    fn reject_wrong_account_and_large_fields() {
        let mut s = sample();
        assert!(s.validate("43").is_err());
        assert!(s.validate("42").is_ok());
        s.records
            .get_mut("track:bilibili:BV1:1")
            .unwrap()
            .fields
            .insert("overrideTitle".into(), json!("a".repeat(4097)));
        assert!(s.validate("42").is_err());
    }
}
