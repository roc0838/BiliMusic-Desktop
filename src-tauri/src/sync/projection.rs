//! Canonical business projection shared by every platform. Received facts never become new edits.
use super::{
    causal::{self, Cell, Document, Domain, Register},
    model::{Record, Snapshot, text},
    storage,
};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
pub type Facts = BTreeMap<String, Cell>;
const MATCH_METADATA: [&str; 4] = [
    "overrideTitle",
    "overrideArtist",
    "overrideAlbum",
    "overrideCover",
];
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct View {
    pub snapshot: Snapshot,
    pub facts: Facts,
}
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
pub fn facts(snapshot: &Snapshot, domain: Domain) -> Facts {
    let mut out = Facts::new();
    for (entity, row) in &snapshot.records {
        if domain_of(&row.kind) != domain {
            continue;
        }
        out.insert(causal::key(entity, "__present"), Cell::Value(true.into()));
        for (field, value) in &row.fields {
            out.insert(causal::key(entity, field), Cell::Value(value.clone()));
        }
    }
    out
}
pub fn domain_of(kind: &str) -> Domain {
    if matches!(kind, "history" | "collectionProgress") {
        Domain::Progress
    } else {
        Domain::Library
    }
}
fn canonical_stamp(value: &str, rowid: i64, entity: &str) -> String {
    let bytes = value.as_bytes();
    if bytes.len() < 19
        || !value.is_ascii()
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b' '
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return value.into();
    }
    let fraction = value.get(20..).unwrap_or_default();
    if bytes.get(19) == Some(&b'.')
        && fraction.len() == 54
        && fraction.bytes().all(|c| c.is_ascii_digit())
    {
        return value.into();
    }
    let milliseconds = fraction.get(..3).unwrap_or(fraction);
    let milliseconds = format!("{milliseconds:0<3}");
    let digest = ring::digest::digest(&ring::digest::SHA256, entity.as_bytes());
    let unique = u128::from_be_bytes(digest.as_ref()[..16].try_into().unwrap());
    format!(
        "{}.{}{:012}{:039}",
        &value[..19],
        milliseconds,
        rowid,
        unique
    )
}
pub fn capture(c: &Connection, uid: &str, history: bool) -> Result<View, String> {
    let snapshot = storage::export(c, uid, history)?;
    let mut all = facts(&snapshot, Domain::Library);
    all.extend(facts(&snapshot, Domain::Progress));
    let mut q = c
        .prepare("SELECT bvid,note FROM creator_notes ORDER BY bvid")
        .map_err(err)?;
    for row in q
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(err)?
    {
        let (id, note) = row.map_err(err)?;
        if note.chars().count() > 160 {
            return Err("UP主备注超过同步上限".into());
        }
        let entity = format!("collection:{id}");
        if snapshot.records.contains_key(&entity) {
            all.insert(
                causal::key(&entity, "creatorNote"),
                Cell::Value(note.into()),
            );
        }
    }
    for (kind, sql) in [
        ("playlist", "SELECT id,created_at,rowid FROM playlists"),
        (
            "collection",
            "SELECT bvid,created_at,rowid FROM collections",
        ),
        (
            "favorite",
            "SELECT track_id,created_at,rowid FROM favorites",
        ),
        (
            "collectionFolder",
            "SELECT id,created_at,rowid FROM collection_folders",
        ),
        (
            "linkedFolder",
            "SELECT CAST(folder_id AS TEXT),printf('%020.6f',added_at),rowid FROM linked_bili_folder_order",
        ),
    ] {
        let mut q = c.prepare(sql).map_err(err)?;
        for row in q
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })
            .map_err(err)?
        {
            let (id, order, rowid) = row.map_err(err)?;
            let entity = format!("{kind}:{id}");
            if snapshot.records.contains_key(&entity)
                && let Some(order) = order
            {
                let order = if kind == "linkedFolder" {
                    order
                } else {
                    canonical_stamp(&order, rowid, &entity)
                };
                all.insert(causal::key(&entity, "__order"), Cell::Value(order.into()));
            }
        }
    }
    Ok(View {
        snapshot,
        facts: all,
    })
}
pub fn delta(before: &Facts, after: &Facts, domain: Domain) -> Result<Facts, String> {
    let mut delta = Facts::new();
    let keys: BTreeSet<_> = before.keys().chain(after.keys()).collect();
    for key in keys {
        let (entity, field): (String, String) = serde_json::from_str(key).map_err(err)?;
        if domain_of(entity.split(':').next().unwrap_or_default()) != domain {
            continue;
        }
        if before.get(key) == after.get(key) {
            continue;
        }
        // Deleting a record changes only its existence. Retain its fields as recovery evidence.
        if field != "__present" && !after.contains_key(&causal::key(&entity, "__present")) {
            continue;
        }
        let value = after.get(key).cloned().unwrap_or(if field == "__present" {
            Cell::Value(false.into())
        } else {
            Cell::Missing
        });
        delta.insert(key.clone(), value);
    }
    complete_lyric_selection(&mut delta, after)?;
    complete_matched_metadata(&mut delta, after)?;
    Ok(delta)
}

pub(super) fn history_cutoff_key(entity: &str) -> String {
    causal::key(&format!("historyDelete:{entity}"), "cutoff")
}

fn history_time(value: &Cell) -> Option<&str> {
    let Cell::Value(value) = value else {
        return None;
    };
    value
        .as_str()
        .filter(|time| super::model::valid_history_time(time))
}

fn replay_after_delete<'a>(
    registers: &'a BTreeMap<String, Register>,
    entity: &str,
    presence: &Register,
) -> Option<&'a str> {
    let deleted = presence
        .values
        .iter()
        .filter(|candidate| candidate.cell == Cell::Value(false.into()));
    let cutoffs = registers.get(&history_cutoff_key(entity))?;
    let mut cutoff = "";
    for removal in deleted {
        let time = cutoffs
            .values
            .iter()
            .find(|candidate| candidate.dot == removal.dot)?;
        cutoff = cutoff.max(history_time(&time.cell)?);
    }
    registers
        .get(&causal::key(entity, "playedAt"))?
        .values
        .iter()
        .filter_map(|candidate| history_time(&candidate.cell))
        .filter(|time| *time > cutoff)
        .max()
}

pub(super) fn hidden_history_tracks(registers: &BTreeMap<String, Register>) -> Vec<String> {
    registers
        .iter()
        .filter_map(|(key, presence)| {
            let (entity, field) = serde_json::from_str::<(String, String)>(key).ok()?;
            let id = entity.strip_prefix("history:")?;
            if field != "__present"
                || !presence
                    .values
                    .iter()
                    .any(|v| v.cell == Cell::Value(false.into()))
            {
                return None;
            }
            replay_after_delete(registers, &entity, presence)
                .is_none()
                .then(|| id.to_owned())
        })
        .collect()
}

pub(super) fn history_resume<'a>(
    registers: &'a BTreeMap<String, Register>,
    id: &str,
) -> Option<&'a str> {
    registers
        .get(&causal::key(&format!("history:{id}"), "resume"))?
        .values
        .iter()
        .filter_map(|candidate| {
            let Cell::Value(value) = &candidate.cell else {
                return None;
            };
            let raw = value.as_str()?;
            Some((super::model::parse_track_position(raw)?.0, raw))
        })
        .max()
        .map(|(_, value)| value)
}

pub(super) fn hidden_history_resume<'a>(
    registers: &'a BTreeMap<String, Register>,
    id: &str,
) -> Option<&'a str> {
    let resume = registers.get(&causal::key(&format!("history:{id}"), "resume"))?;
    if resume
        .values
        .iter()
        .any(|candidate| candidate.cell == Cell::Missing)
    {
        return None;
    }
    history_resume(registers, id)
}

fn history_cutoffs(doc: &Document) -> Vec<(String, String)> {
    doc.registers
        .iter()
        .filter_map(|(key, marker)| {
            let (entity, field) = serde_json::from_str::<(String, String)>(key).ok()?;
            let id = entity.strip_prefix("historyDelete:history:")?;
            if field != "cutoff" {
                return None;
            }
            let history = format!("history:{id}");
            let presence = doc.registers.get(&causal::key(&history, "__present"))?;
            if has_new_causal_resume(doc, &history, id, presence) {
                return None;
            }
            let cutoff = marker
                .values
                .iter()
                .filter(|candidate| presence.seen.contains(&candidate.dot))
                .filter_map(|candidate| history_time(&candidate.cell))
                .max()?;
            Some((id.to_owned(), cutoff.to_owned()))
        })
        .collect()
}

fn has_new_causal_resume(doc: &Document, history: &str, id: &str, presence: &Register) -> bool {
    if presence
        .values
        .iter()
        .any(|candidate| candidate.cell == Cell::Value(false.into()))
    {
        return false;
    }
    let Some(played_at) = doc.registers.get(&causal::key(history, "playedAt")) else {
        return false;
    };
    let Some(resume) = history_resume(&doc.registers, id) else {
        return false;
    };
    doc.registers[&causal::key(history, "resume")]
        .values
        .iter()
        .any(|candidate| {
            matches!(&candidate.cell, Cell::Value(value) if value.as_str() == Some(resume))
                && played_at.values.iter().any(|play| {
                    history_time(&play.cell).is_some()
                        && play.dot.actor == candidate.dot.actor
                        && play.dot.seq <= candidate.dot.seq
                        && presence.values.iter().any(|addition| {
                            addition.cell == Cell::Value(true.into())
                                && addition.dot.actor == play.dot.actor
                                && addition.dot.seq <= play.dot.seq
                        })
                })
        })
}
/// When a lyric selection and overrides change together, publish them under
/// one dot. This reuses existing v2 fields and keeps independently changed
/// metadata fields independent in all other updates.
pub fn complete_matched_metadata(delta: &mut Facts, after: &Facts) -> Result<(), String> {
    let selections = delta
        .keys()
        .map(|k| serde_json::from_str::<(String, String)>(k).map_err(err))
        .collect::<Result<Vec<_>, _>>()?;
    for (entity, field) in selections {
        let Some(id) = entity.strip_prefix("lyric:") else {
            continue;
        };
        if field != "providerLyricId"
            || after.get(&causal::key(&entity, "__present")) != Some(&Cell::Value(true.into()))
        {
            continue;
        }
        let track = format!("track:{id}");
        if !MATCH_METADATA
            .iter()
            .any(|field| delta.contains_key(&causal::key(&track, field)))
        {
            continue;
        }
        for field in MATCH_METADATA.into_iter().map(|f| (&track, f)).chain([
            (&entity, "manual"),
            (&entity, "biasMs"),
            (&entity, "biasSource"),
        ]) {
            let key = causal::key(field.0, field.1);
            delta.insert(
                key.clone(),
                after.get(&key).cloned().unwrap_or(Cell::Missing),
            );
        }
    }
    Ok(())
}
/// Publish the selection and its timing reset together. A timing edit also
/// publishes the offset and its provenance under one causal operation.
pub fn complete_lyric_selection(delta: &mut Facts, after: &Facts) -> Result<(), String> {
    let entities: BTreeSet<String> = delta
        .keys()
        .map(|key| serde_json::from_str::<(String, String)>(key).map_err(err))
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .filter(|(entity, field)| {
            entity.starts_with("lyric:")
                && matches!(
                    field.as_str(),
                    "provider" | "providerLyricId" | "biasMs" | "biasSource"
                )
        })
        .map(|(entity, _)| entity)
        .collect();
    for entity in entities {
        if after.get(&causal::key(&entity, "__present")) != Some(&Cell::Value(true.into())) {
            continue;
        }
        let selection_changed = ["provider", "providerLyricId"]
            .into_iter()
            .any(|field| delta.contains_key(&causal::key(&entity, field)));
        let fields: &[&str] =
            if selection_changed && after.contains_key(&causal::key(&entity, "biasMs")) {
                &["provider", "providerLyricId", "biasMs", "biasSource"]
            } else if selection_changed {
                &["provider", "providerLyricId"]
            } else {
                &["biasMs", "biasSource"]
            };
        for field in fields {
            let key = causal::key(&entity, field);
            delta.insert(
                key.clone(),
                after.get(&key).cloned().unwrap_or(Cell::Missing),
            );
        }
    }
    Ok(())
}
pub fn rows(doc: &Document) -> Result<BTreeMap<String, BTreeMap<String, Value>>, String> {
    let (mut rows, _) = doc.materialize()?;
    if doc.scope.domain == Domain::Progress {
        for (key, presence) in &doc.registers {
            let (entity, field): (String, String) = serde_json::from_str(key).map_err(err)?;
            if field == "__present"
                && let Some(id) = entity.strip_prefix("history:")
                && !rows.contains_key(&entity)
                && presence
                    .values
                    .iter()
                    .any(|candidate| candidate.cell == Cell::Value(false.into()))
                && let Some(played_at) = replay_after_delete(&doc.registers, &entity, presence)
            {
                // Only a new play can reopen an explicitly deleted history entry.
                rows.insert(
                    entity.clone(),
                    BTreeMap::from([
                        ("trackId".into(), id.into()),
                        ("playedAt".into(), played_at.into()),
                    ]),
                );
            }
        }
    }
    for (key, reg) in &doc.registers {
        let (entity, field): (String, String) = serde_json::from_str(key).map_err(err)?;
        if matches!(field.as_str(), "__present" | "__record") || !rows.contains_key(&entity) {
            continue;
        }
        let pick = if field == "__order" {
            reg.values
                .iter()
                .filter_map(|v| {
                    if let Cell::Value(v) = &v.cell {
                        Some(v)
                    } else {
                        None
                    }
                })
                .max_by_key(|v| v.as_str().unwrap_or_default())
        } else if doc.scope.domain == Domain::Progress {
            reg.values
                .iter()
                .filter_map(|v| {
                    if let Cell::Value(v) = &v.cell {
                        Some(v)
                    } else {
                        None
                    }
                })
                .max_by_key(|v| match field.as_str() {
                    "resume" => super::model::track_position_order(v),
                    "checkpoint" => super::model::checkpoint_order(v),
                    _ => (0, v.as_str().unwrap_or_default()),
                })
        } else if super::upgrade_merge::automatic_field(&field) {
            // A concurrent unset/default candidate must not hide an available
            // setting. A causally later clear has already superseded old values.
            reg.values
                .iter()
                .filter_map(|candidate| match &candidate.cell {
                    Cell::Value(value)
                        if !value.is_null()
                            && !value.as_str().is_some_and(|s| s.trim().is_empty()) =>
                    {
                        Some(value)
                    }
                    _ => None,
                })
                .next()
        } else {
            None
        };
        if let Some(value) = pick {
            rows.get_mut(&entity).unwrap().insert(field, value.clone());
        }
    }
    // Concurrent selections choose a whole provider/ID pair from one operation.
    // Causally newer writes already replace older candidates; concurrent writes
    // have no reliable wall clock, so the register's stable dot order breaks ties.
    let mut matched = Vec::new();
    for (entity, fields) in rows
        .iter_mut()
        .filter(|(entity, _)| entity.starts_with("lyric:"))
    {
        let provider = doc.registers.get(&causal::key(entity, "provider"));
        let id = doc.registers.get(&causal::key(entity, "providerLyricId"));
        let bias = doc.registers.get(&causal::key(entity, "biasMs"));
        let mut chosen_bias = bias.and_then(|register| {
            register
                .values
                .iter()
                .find(|candidate| matches!(candidate.cell, Cell::Value(_)))
        });
        if let (Some(provider), Some(id)) = (provider, id)
            && let Some((p, i)) = id.values.iter().find_map(|i| {
                provider
                    .values
                    .iter()
                    .find(|p| p.dot == i.dot)
                    .map(|p| (p, i))
            })
        {
            for (field, cell) in [("provider", &p.cell), ("providerLyricId", &i.cell)] {
                match cell {
                    Cell::Value(value) => {
                        fields.insert(field.into(), value.clone());
                    }
                    Cell::Missing => {
                        fields.remove(field);
                    }
                }
            }
            let track = format!("track:{}", entity.strip_prefix("lyric:").unwrap());
            // Paired changes share their dot. An independent edit of a
            // field remains authoritative and must not affect the other fields.
            let dot_is_selection = |dot: &causal::Dot| {
                id.values.iter().any(|v| &v.dot == dot)
                    && provider.values.iter().any(|v| &v.dot == dot)
            };
            let select = |entity: &str, field: &str| {
                let reg = doc.registers.get(&causal::key(entity, field))?;
                if !reg.values.iter().all(|v| dot_is_selection(&v.dot)) {
                    return None;
                }
                reg.values
                    .iter()
                    .find(|v| v.dot == i.dot)
                    .map(|v| v.cell.clone())
            };
            if let Some(cell) = select(entity, "manual") {
                apply_cell(fields, "manual", cell);
            }
            if let Some(bias) = bias
                && bias.values.iter().all(|v| dot_is_selection(&v.dot))
                && let Some(candidate) = bias.values.iter().find(|v| v.dot == i.dot)
            {
                chosen_bias = Some(candidate);
            }
            let cells = MATCH_METADATA
                .into_iter()
                .filter_map(|f| select(&track, f).map(|c| (f, c)))
                .collect::<Vec<_>>();
            if !cells.is_empty() {
                matched.push((track, cells));
            }
        }
        if let Some(bias) = chosen_bias {
            apply_cell(fields, "biasMs", bias.cell.clone());
            let source = doc
                .registers
                .get(&causal::key(entity, "biasSource"))
                .and_then(|register| register.values.iter().find(|v| v.dot == bias.dot));
            apply_cell(
                fields,
                "biasSource",
                source.map_or(Cell::Missing, |v| v.cell.clone()),
            );
        }
    }
    for (entity, cells) in matched {
        if let Some(fields) = rows.get_mut(&entity) {
            for (field, cell) in cells {
                apply_cell(fields, field, cell);
            }
        }
    }
    Ok(rows)
}
fn apply_cell(fields: &mut BTreeMap<String, Value>, field: &str, cell: Cell) {
    match cell {
        Cell::Value(value) => {
            fields.insert(field.into(), value);
        }
        Cell::Missing => {
            fields.remove(field);
        }
    }
}
pub fn snapshot(
    library: &Document,
    progress: &Document,
    history: bool,
) -> Result<Snapshot, String> {
    Ok(materialize_snapshot(library, progress, history)?.0)
}

fn materialize_snapshot(
    library: &Document,
    progress: &Document,
    history: bool,
) -> Result<(Snapshot, BTreeSet<String>), String> {
    let mut snapshot = Snapshot::empty(&library.scope.uid);
    for (domain, rows) in [
        (Domain::Library, rows(library)?),
        (Domain::Progress, rows(progress)?),
    ] {
        if domain == Domain::Progress && !history {
            continue;
        }
        for (entity, mut fields) in rows {
            let kind = entity.split(':').next().ok_or("同步实体无效")?.to_owned();
            if domain_of(&kind) != domain {
                return Err("同步资料跨越数据域".into());
            }
            fields.remove("__order");
            fields.remove("creatorNote");
            snapshot.records.insert(entity, Record { kind, fields });
        }
    }
    // Causal orphan facts remain in the document, while the SQL projection keeps references valid.
    // The engine reports these as recoverable parent/child conflicts before applying this view.
    snapshot.compact(history);
    // Library and progress may know different sets of songs. Also recover
    // references from clients that removed track facts when they left their view.
    let inferred = snapshot.restore_missing_tracks();
    snapshot.validate(&snapshot.uid)?;
    Ok((snapshot, inferred))
}
pub fn apply(
    c: &Connection,
    library: &Document,
    progress: &Document,
    history: bool,
) -> Result<View, String> {
    let (snapshot, inferred) = materialize_snapshot(library, progress, history)?;
    storage::apply_with_inferred_tracks(c, &snapshot, history, &inferred)?;
    if history {
        let retained: Vec<_> = hidden_history_tracks(&progress.registers)
            .into_iter()
            .filter_map(|id| {
                hidden_history_resume(&progress.registers, &id)
                    .map(|resume| (id, resume.to_owned()))
            })
            .collect();
        storage::apply_retained_track_checkpoints(c, &retained)?;
        storage::clear_track_checkpoints_before(c, &history_cutoffs(progress))?;
    }
    for (entity, row) in rows(library)? {
        if !snapshot.records.contains_key(&entity) {
            continue;
        }
        let record = &snapshot.records[&entity];
        if let Some(note) = row.get("creatorNote").and_then(Value::as_str) {
            if record.kind != "collection"
                || !text(record, "bvid").starts_with("up:")
                || note.chars().count() > 160
            {
                return Err("同步备注无效".into());
            }
            c.execute("INSERT INTO creator_notes(bvid,note) VALUES(?1,?2) ON CONFLICT(bvid) DO UPDATE SET note=excluded.note",params![text(record,"bvid"),note]).map_err(err)?;
        }
        if let Some(order) = row.get("__order").and_then(Value::as_str) {
            if order.len() > 120 {
                return Err("同步顺序无效".into());
            }
            let pair = match record.kind.as_str() {
                "playlist" => Some(("playlists", "id", text(record, "id"))),
                "collection" => Some(("collections", "bvid", text(record, "bvid"))),
                "favorite" => Some(("favorites", "track_id", text(record, "trackId"))),
                "collectionFolder" => Some(("collection_folders", "id", text(record, "id"))),
                _ => None,
            };
            if let Some((table, key, id)) = pair {
                c.execute(
                    &format!("UPDATE {table} SET created_at=?2 WHERE {key}=?1"),
                    params![id, order],
                )
                .map_err(err)?;
            }
            if record.kind == "linkedFolder" {
                let value: f64 = order.parse().map_err(|_| "同步关联顺序无效")?;
                if !value.is_finite() || value < 0.0 {
                    return Err("同步关联顺序无效".into());
                }
                c.execute(
                    "UPDATE linked_bili_folder_order SET added_at=?2 WHERE folder_id=?1",
                    params![super::model::number(record, "folderId"), value],
                )
                .map_err(err)?;
            }
        }
    }
    capture(c, &snapshot.uid, history)
}

#[cfg(test)]
mod selection_tests {
    use super::*;
    use serde_json::json;
    fn scope() -> causal::Scope {
        causal::Scope {
            uid: "42".into(),
            vault: "00000000-0000-4000-8000-000000000001".into(),
            seed: "a".repeat(64),
            domain: Domain::Library,
        }
    }
    fn selection(provider: &str, id: &str) -> Facts {
        [
            ("__present", Cell::Value(true.into())),
            ("id", Cell::Value("bilibili:BV1tZuKzgENQ:1".into())),
            ("provider", Cell::Value(provider.into())),
            ("providerLyricId", Cell::Value(id.into())),
        ]
        .into_iter()
        .map(|(f, v)| (causal::key("lyric:bilibili:BV1tZuKzgENQ:1", f), v))
        .collect()
    }
    #[test]
    fn concurrent_lyric_offsets_keep_their_source_and_legacy_writes_clear_it() {
        let entity = "lyric:bilibili:BV1tZuKzgENQ:1";
        let bias = causal::key(entity, "biasMs");
        let source = causal::key(entity, "biasSource");
        let mut initial = selection("qq", "101");
        initial.insert(bias.clone(), Cell::Value(0.into()));
        let write = |doc: &mut Document, actor: &str, before: &Facts, after: &Facts| {
            let batch = doc
                .make_observed_batch(
                    actor,
                    delta(before, after, Domain::Library).unwrap(),
                    &doc.registers,
                )
                .unwrap()
                .unwrap();
            doc.apply(&batch).unwrap();
        };
        let actor_a = "00000000-0000-4000-8000-000000000002";
        let actor_b = "00000000-0000-4000-8000-000000000003";
        let mut a = Document::empty(scope());
        write(&mut a, actor_a, &Facts::new(), &initial);
        let mut b = a.clone();
        let mut auto = initial.clone();
        auto.insert(bias.clone(), Cell::Value(450.into()));
        auto.insert(source.clone(), Cell::Value("auto".into()));
        let mut manual = initial.clone();
        manual.insert(source, Cell::Value("manual".into()));
        write(&mut a, actor_a, &initial, &auto);
        write(&mut b, actor_b, &initial, &manual);
        a.join(&b).unwrap();
        let row = &rows(&a).unwrap()[entity];
        assert!(
            row["biasMs"] == 450 && row["biasSource"] == "auto"
                || row["biasMs"] == 0 && row["biasSource"] == "manual"
        );
        let legacy = a
            .make_batch(actor_b, Facts::from([(bias, Cell::Value(700.into()))]))
            .unwrap()
            .unwrap();
        a.apply(&legacy).unwrap();
        let row = &rows(&a).unwrap()[entity];
        assert_eq!(row["biasMs"], 700);
        assert!(!row.contains_key("biasSource"));
    }

    #[test]
    fn matched_lyrics_and_album_art_stay_together_on_concurrent_v2_edits() {
        let id = "bilibili:BV1tZuKzgENQ:1";
        let entity = format!("track:{id}");
        let make = |actor: &str, provider: &str, lyric_id: &str, title: &str, art: &str| {
            let mut after = selection(provider, lyric_id);
            after.insert(causal::key(&entity, "__present"), Cell::Value(true.into()));
            after.insert(
                causal::key(&entity, "overrideTitle"),
                Cell::Value(title.into()),
            );
            after.insert(
                causal::key(&entity, "overrideCover"),
                Cell::Value(art.into()),
            );
            let mut doc = Document::empty(scope());
            let batch = doc
                .make_observed_batch(
                    actor,
                    delta(&Facts::new(), &after, Domain::Library).unwrap(),
                    &doc.registers,
                )
                .unwrap()
                .unwrap();
            doc.apply(&batch).unwrap();
            doc
        };
        let mut a = make(
            "00000000-0000-4000-8000-000000000002",
            "qq",
            "101",
            "版本 A",
            "https://site.test/a",
        );
        let mut b = make(
            "00000000-0000-4000-8000-000000000003",
            "netease",
            "202",
            "版本 B",
            "https://site.test/b",
        );
        b.join(&a).unwrap();
        a.join(&b).unwrap();
        assert_eq!(rows(&a).unwrap(), rows(&b).unwrap());
        let both = rows(&a).unwrap();
        assert_eq!(both[&format!("lyric:{id}")]["providerLyricId"], "101");
        assert_eq!(both[&entity]["overrideCover"], "https://site.test/a");
        let cover = causal::key(&entity, "overrideCover");
        let edit = a
            .make_batch(
                "00000000-0000-4000-8000-000000000002",
                Facts::from([(cover, Cell::Value("https://site.test/custom".into()))]),
            )
            .unwrap()
            .unwrap();
        a.apply(&edit).unwrap();
        assert_eq!(
            rows(&a).unwrap()[&entity]["overrideCover"],
            "https://site.test/custom"
        );
    }
    #[test]
    fn favorites_concurrent_add_wins_but_observed_unlike_still_removes() {
        let aa = "00000000-0000-4000-8000-000000000002";
        let bb = "00000000-0000-4000-8000-000000000003";
        let entity = "favorite:bilibili:BV123:1";
        let present = causal::key(entity, "__present");
        let mut a = Document::empty(scope());
        let initial = a
            .make_batch(
                aa,
                BTreeMap::from([
                    (present.clone(), Cell::Value(true.into())),
                    (
                        causal::key(entity, "trackId"),
                        Cell::Value("bilibili:BV123:1".into()),
                    ),
                ]),
            )
            .unwrap()
            .unwrap();
        a.apply(&initial).unwrap();
        let mut b = a.clone();
        let delete = a
            .make_batch(
                aa,
                BTreeMap::from([(present.clone(), Cell::Value(false.into()))]),
            )
            .unwrap()
            .unwrap();
        a.apply(&delete).unwrap();
        let unlike = b
            .make_batch(
                bb,
                BTreeMap::from([(present.clone(), Cell::Value(false.into()))]),
            )
            .unwrap()
            .unwrap();
        b.apply(&unlike).unwrap();
        let add = b
            .make_batch(
                bb,
                BTreeMap::from([(present.clone(), Cell::Value(true.into()))]),
            )
            .unwrap()
            .unwrap();
        b.apply(&add).unwrap();
        let original = a.clone();
        a.join(&b).unwrap();
        b.join(&original).unwrap();
        for doc in [&a, &b] {
            let (rows, conflicts) = doc.materialize().unwrap();
            assert!(rows.contains_key(entity));
            assert!(conflicts.is_empty());
        }
        let later = a
            .make_batch(aa, BTreeMap::from([(present, Cell::Value(false.into()))]))
            .unwrap()
            .unwrap();
        a.apply(&later).unwrap();
        b.apply(&later).unwrap();
        for doc in [&a, &b] {
            let (rows, conflicts) = doc.materialize().unwrap();
            assert!(!rows.contains_key(entity));
            assert!(conflicts.is_empty());
        }
    }
    #[test]
    fn concurrent_lyric_selection_pairs_converge_and_later_selection_wins() {
        let mut a = Document::empty(scope());
        let mut b = a.clone();
        let aa = "00000000-0000-4000-8000-000000000002";
        let bb = "00000000-0000-4000-8000-000000000003";
        let ba = a
            .make_batch(aa, selection("netease", "101"))
            .unwrap()
            .unwrap();
        a.apply(&ba).unwrap();
        let batch = b.make_batch(bb, selection("qq", "202")).unwrap().unwrap();
        b.apply(&batch).unwrap();
        let original_a = a.clone();
        a.join(&b).unwrap();
        b.join(&original_a).unwrap();
        assert_eq!(rows(&a).unwrap(), rows(&b).unwrap());
        let row = rows(&a)
            .unwrap()
            .remove("lyric:bilibili:BV1tZuKzgENQ:1")
            .unwrap();
        assert!(
            (row["provider"] == json!("netease") && row["providerLyricId"] == json!("101"))
                || (row["provider"] == json!("qq") && row["providerLyricId"] == json!("202"))
        );
        let before = selection("qq", "202");
        let after = selection("qq", "303");
        let changes = delta(&before, &after, Domain::Library).unwrap();
        assert_eq!(changes.len(), 2);
        assert!(changes.contains_key(&causal::key("lyric:bilibili:BV1tZuKzgENQ:1", "provider")));
        let newer = a.make_batch(aa, changes).unwrap().unwrap();
        a.apply(&newer).unwrap();
        b.apply(&newer).unwrap();
        assert_eq!(rows(&a).unwrap(), rows(&b).unwrap());
        let row = rows(&b)
            .unwrap()
            .remove("lyric:bilibili:BV1tZuKzgENQ:1")
            .unwrap();
        assert_eq!(row["provider"], json!("qq"));
        assert_eq!(row["providerLyricId"], json!("303"));
    }
}
