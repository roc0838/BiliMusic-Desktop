use flate2::bufread::GzDecoder;
use icu_normalizer::ComposingNormalizer;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const MANIFEST_ENDPOINTS: [&str; 3] = [
    "https://bilimusic.cn/music-lexicon/manifest.json",
    "https://gitee.com/yoaker/BiliMusic-Desktop/raw/main/website/public/music-lexicon/manifest.json",
    "https://raw.githubusercontent.com/licpp/BiliMusic-Desktop/main/website/public/music-lexicon/manifest.json",
];
const SCHEMA_VERSION: u32 = 1;
const MAX_MANIFEST_BYTES: usize = 16 * 1024;
const MAX_LEXICON_GZ_BYTES: usize = 4 * 1024 * 1024;
const MAX_LEXICON_RAW_BYTES: usize = 16 * 1024 * 1024;
const MAX_RECOGNIZE_BYTES: usize = 8 * 1024;
const RECOGNIZE_ENDPOINT: &str = "https://bilimusic.cn/api/v1/lexicon/recognize";
const CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const CHECK_TIMEOUT: Duration = Duration::from_secs(8);
const MANIFEST_FILE: &str = "manifest.json";
const LEXICON_FILE: &str = "lexicon-v1.json.gz";
const PREVIOUS_FILE: &str = "lexicon-v1.json.gz.previous";
const STATE_FILE: &str = "check_state.json";

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    schema_version: u32,
    version: String,
    generated_at: String,
    artist_count: usize,
    alias_count: usize,
    hot_song_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    artist_song_artist_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    artist_song_count: Option<usize>,
    sha256: String,
    size: usize,
    file: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Payload {
    schema_version: u32,
    artists: Vec<String>,
    aliases: BTreeMap<String, String>,
    hot_songs: BTreeMap<String, String>,
    #[serde(default)]
    artist_songs: BTreeMap<String, Vec<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedLexicon {
    manifest: Manifest,
    payload_json: String,
}

#[derive(Debug, Serialize)]
pub struct ServerSongRecognition {
    version: String,
    via: String,
    #[serde(flatten)]
    identity: RecognitionIdentity,
}

#[derive(Debug, Deserialize, Serialize)]
struct RecognitionIdentity {
    title: String,
    artist: String,
    confidence: String,
}

struct CachedLexicon {
    loaded: LoadedLexicon,
    compressed: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Updated,
    UpToDate,
    Skipped,
    Failed,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    status: Status,
    manifest: Option<Manifest>,
    #[serde(skip_serializing_if = "Option::is_none")]
    payload_json: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl CheckResult {
    fn new(status: Status, manifest: Option<Manifest>) -> Self {
        Self {
            status,
            manifest,
            payload_json: None,
            source: None,
            error: None,
        }
    }

    pub fn failed(manifest: Option<Manifest>, error: impl Into<String>) -> Self {
        Self {
            error: Some(error.into()),
            ..Self::new(Status::Failed, manifest)
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CheckState {
    last_checked_at: u64,
}

#[derive(Default)]
pub struct MusicLexiconState {
    checks: tokio::sync::Mutex<()>,
    // Loading a valid cached lexicon does not wait for the network check.
    disk: Arc<Mutex<()>>,
}

impl MusicLexiconState {
    pub async fn load(&self, directory: PathBuf) -> Option<LoadedLexicon> {
        let disk = self.disk.clone();
        tokio::task::spawn_blocking(move || {
            let _guard = disk.lock().ok()?;
            load_cache(&directory).ok().map(|cache| cache.loaded)
        })
        .await
        .ok()
        .flatten()
    }

    pub async fn check(&self, directory: PathBuf, force: bool) -> CheckResult {
        let _check = self.checks.lock().await;
        let cache_directory = directory.clone();
        let disk = self.disk.clone();
        let initial = tokio::task::spawn_blocking(move || {
            let _guard = disk.lock().map_err(|_| "无法读取词库缓存")?;
            let manifest = load_cache(&cache_directory)
                .ok()
                .map(|cache| cache.loaded.manifest);
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| "系统时间无效")?
                .as_secs();
            let recent = checked_recently(&cache_directory, now);
            if force || !recent {
                let state = CheckState {
                    last_checked_at: now,
                };
                atomic_write(
                    &cache_directory,
                    STATE_FILE,
                    &serde_json::to_vec(&state).map_err(|_| "无法记录词库检查时间")?,
                )
                .map_err(|_| "无法记录词库检查时间")?;
            }
            Ok::<_, &str>((manifest, recent))
        })
        .await;
        let (manifest, recent) = match initial {
            Ok(Ok(initial)) => initial,
            Ok(Err(error)) => return CheckResult::failed(None, error),
            Err(_) => return CheckResult::failed(None, "无法读取词库缓存"),
        };
        if !force && recent {
            return CheckResult::new(Status::Skipped, manifest);
        }
        let client = reqwest::Client::builder()
            .https_only(true)
            .timeout(CHECK_TIMEOUT)
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .user_agent("BiliMusic lexicon update check")
            .build();
        let Ok(client) = client else {
            return CheckResult::failed(manifest, "无法初始化词库更新检查");
        };

        let local_version = manifest.as_ref().and_then(|local| version(&local.version));
        let mut current_source = None;
        let mut newer_error = None;
        let mut last_error = "无法获取词库清单";
        for endpoint in MANIFEST_ENDPOINTS {
            let remote = match fetch_manifest(&client, endpoint).await {
                Ok(remote) => remote,
                Err(error) => {
                    last_error = error;
                    continue;
                }
            };
            if local_version.is_some_and(|local| version(&remote.version) <= Some(local)) {
                current_source.get_or_insert(endpoint);
                continue;
            }
            let compressed = match fetch_lexicon(&client, endpoint, &remote).await {
                Ok(compressed) => compressed,
                Err(error) => {
                    newer_error = Some(error);
                    continue;
                }
            };
            let disk = self.disk.clone();
            let save_directory = directory.clone();
            let outcome = tokio::task::spawn_blocking(move || {
                let payload_json = validate_payload(&remote, &compressed)?;
                let _guard = disk.lock().map_err(|_| "无法写入词库缓存")?;
                save_cache(&save_directory, &remote, &compressed)
                    .map_err(|_| "无法写入词库缓存")?;
                Ok::<_, &str>(LoadedLexicon {
                    manifest: remote,
                    payload_json,
                })
            })
            .await;
            match outcome {
                Ok(Ok(loaded)) => {
                    return CheckResult {
                        payload_json: Some(loaded.payload_json),
                        source: Some(endpoint),
                        ..CheckResult::new(Status::Updated, Some(loaded.manifest))
                    };
                }
                Ok(Err(error)) => newer_error = Some(error),
                Err(_) => return CheckResult::failed(manifest, "无法写入词库缓存"),
            }
        }
        if let Some(error) = newer_error {
            return CheckResult::failed(manifest, error);
        }
        if current_source.is_some() {
            return CheckResult {
                source: current_source,
                ..CheckResult::new(Status::UpToDate, manifest)
            };
        }
        CheckResult::failed(manifest, last_error)
    }
}

fn version(value: &str) -> Option<[u32; 4]> {
    let mut parts = value.split('.');
    let mut parsed = [0; 4];
    for (index, output) in parsed.iter_mut().enumerate() {
        let Some(part) = parts.next() else {
            return (index == 3).then_some(parsed);
        };
        if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        *output = part.parse().ok()?;
    }
    parts.next().is_none().then_some(parsed)
}

fn parse_manifest(bytes: &[u8]) -> Result<Manifest, &'static str> {
    if bytes.len() > MAX_MANIFEST_BYTES {
        return Err("词库清单超过大小限制");
    }
    let manifest: Manifest = serde_json::from_slice(bytes).map_err(|_| "词库清单无效")?;
    if manifest.schema_version != SCHEMA_VERSION
        || manifest.file != LEXICON_FILE
        || version(&manifest.version).is_none()
        || manifest.size == 0
        || manifest.size > MAX_LEXICON_GZ_BYTES
        || manifest.sha256.len() != 64
        || !manifest.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("词库清单无效");
    }
    Ok(manifest)
}

fn validate_payload(manifest: &Manifest, compressed: &[u8]) -> Result<String, &'static str> {
    if compressed.len() > MAX_LEXICON_GZ_BYTES {
        return Err("压缩词库超过大小限制");
    }
    let digest = ring::digest::digest(&ring::digest::SHA256, compressed);
    let mut actual = String::with_capacity(64);
    for byte in digest.as_ref() {
        use std::fmt::Write as _;
        let _ = write!(actual, "{byte:02x}");
    }
    if compressed.len() != manifest.size || !actual.eq_ignore_ascii_case(&manifest.sha256) {
        return Err("词库下载校验失败");
    }
    let mut raw = Vec::new();
    let mut decoder = GzDecoder::new(compressed);
    decoder
        .by_ref()
        .take(MAX_LEXICON_RAW_BYTES as u64 + 1)
        .read_to_end(&mut raw)
        .map_err(|_| "无法解压词库")?;
    if raw.len() > MAX_LEXICON_RAW_BYTES {
        return Err("解压词库超过大小限制");
    }
    if !decoder.into_inner().is_empty() {
        return Err("压缩词库包含多余数据");
    }
    let payload: Payload = serde_json::from_slice(&raw).map_err(|_| "词库 JSON 无效")?;
    let names: HashSet<_> = payload.artists.iter().collect();
    if payload.schema_version != SCHEMA_VERSION
        || payload.artists.len() != manifest.artist_count
        || names.len() != payload.artists.len()
        || payload.aliases.len() != manifest.alias_count
        || payload.hot_songs.len() != manifest.hot_song_count
        || !payload
            .aliases
            .values()
            .chain(payload.hot_songs.values())
            .all(|name| names.contains(name))
        || manifest
            .artist_song_artist_count
            .is_some_and(|count| count != payload.artist_songs.len())
        || manifest.artist_song_count.is_some_and(|count| {
            count != payload.artist_songs.values().map(Vec::len).sum::<usize>()
        })
        || !payload.artist_songs.iter().all(|(position, songs)| {
            position
                .parse::<usize>()
                .is_ok_and(|index| index < payload.artists.len() && index.to_string() == *position)
                && valid_songs(songs, 40)
        })
    {
        return Err("词库内容与清单不匹配");
    }
    String::from_utf8(raw).map_err(|_| "词库编码无效")
}

fn read_limited(path: &Path, limit: usize) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "file exceeds size limit",
        ));
    }
    Ok(bytes)
}

fn checked_recently(directory: &Path, now: u64) -> bool {
    read_limited(&directory.join(STATE_FILE), MAX_MANIFEST_BYTES)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<CheckState>(&bytes).ok())
        .and_then(|state| now.checked_sub(state.last_checked_at))
        .is_some_and(|elapsed| elapsed < CHECK_INTERVAL.as_secs())
}

fn load_cache(directory: &Path) -> Result<CachedLexicon, &'static str> {
    let bytes = read_limited(&directory.join(MANIFEST_FILE), MAX_MANIFEST_BYTES)
        .map_err(|_| "无法读取词库清单")?;
    let manifest = parse_manifest(&bytes)?;
    for file in [LEXICON_FILE, PREVIOUS_FILE] {
        if let Ok(compressed) = read_limited(&directory.join(file), MAX_LEXICON_GZ_BYTES)
            && let Ok(payload_json) = validate_payload(&manifest, &compressed)
        {
            return Ok(CachedLexicon {
                loaded: LoadedLexicon {
                    manifest,
                    payload_json,
                },
                compressed,
            });
        }
    }
    Err("缓存词库无效")
}

fn atomic_write(directory: &Path, file: &str, bytes: &[u8]) -> std::io::Result<()> {
    fs::create_dir_all(directory)?;
    let temporary = directory.join(format!(".{file}.{}.tmp", uuid::Uuid::new_v4()));
    let outcome = (|| {
        let mut staged = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        staged.write_all(bytes)?;
        staged.sync_all()?;
        drop(staged);
        fs::rename(&temporary, directory.join(file))?;
        #[cfg(unix)]
        File::open(directory)?.sync_all()?;
        Ok(())
    })();
    if outcome.is_err() {
        let _ = fs::remove_file(temporary);
    }
    outcome
}

fn save_cache(directory: &Path, manifest: &Manifest, compressed: &[u8]) -> std::io::Result<()> {
    let manifest_json = serde_json::to_vec(manifest)?;
    if let Ok(previous) = load_cache(directory) {
        atomic_write(directory, PREVIOUS_FILE, &previous.compressed)?;
    }
    // The manifest is the commit point. A load can recover the previous pair
    // if replacement stops after writing the payload and before the manifest.
    atomic_write(directory, LEXICON_FILE, compressed)?;
    atomic_write(directory, MANIFEST_FILE, &manifest_json)?;
    let _ = fs::remove_file(directory.join(PREVIOUS_FILE));
    Ok(())
}

async fn fetch_bounded(
    client: &reqwest::Client,
    url: reqwest::Url,
    limit: usize,
) -> Result<Vec<u8>, &'static str> {
    let response = client
        .get(url)
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| "词库官网或镜像暂不可用")?;
    read_response(response, limit).await
}

async fn read_response(
    mut response: reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, &'static str> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err("词库响应超过大小限制");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "词库下载中断")? {
        if chunk.len() > limit - bytes.len() {
            return Err("词库响应超过大小限制");
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn valid_catalog_text(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.chars().count() <= max && !value.chars().any(char::is_control)
}

fn valid_songs(songs: &[String], max: usize) -> bool {
    !songs.is_empty()
        && songs.len() <= max
        && songs.iter().all(|song| valid_catalog_text(song, 120))
}

fn lexicon_client() -> Result<&'static reqwest::Client, &'static str> {
    static CLIENT: OnceLock<Result<reqwest::Client, reqwest::Error>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .https_only(true)
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(5))
                .gzip(true)
                .build()
        })
        .as_ref()
        .map_err(|_| "无法初始化音乐词库服务")
}

fn parse_recognition(bytes: &[u8]) -> Result<Option<ServerSongRecognition>, &'static str> {
    #[derive(Deserialize)]
    struct Envelope {
        version: String,
        via: String,
        #[serde(rename = "match", deserialize_with = "Deserialize::deserialize")]
        identity: Option<RecognitionIdentity>,
    }

    if bytes.len() > MAX_RECOGNIZE_BYTES {
        return Err("词库响应超过大小限制");
    }
    let invalid = "无效的歌曲识别响应";
    let envelope: Envelope = serde_json::from_slice(bytes).map_err(|_| invalid)?;
    if version(&envelope.version).is_none() {
        return Err(invalid);
    }
    let Some(identity) = envelope.identity else {
        return Ok(None);
    };
    if !valid_catalog_text(&identity.title, 120)
        || !valid_catalog_text(&identity.artist, 64)
        || !ComposingNormalizer::new_nfkc()
            .normalize(&identity.artist)
            .chars()
            .any(char::is_alphanumeric)
        || !matches!(
            (envelope.via.as_str(), identity.confidence.as_str()),
            ("pg-artist-collapse" | "static-artist-collapse", "high")
                | ("pg-song-exact" | "pg-trgm", "medium")
        )
    {
        return Err(invalid);
    }
    Ok(Some(ServerSongRecognition {
        version: envelope.version,
        via: envelope.via,
        identity,
    }))
}

pub async fn recognize_title(title: &str) -> Result<Option<ServerSongRecognition>, &'static str> {
    if !valid_catalog_text(title, 256) {
        return Ok(None);
    }
    let response = lexicon_client()?
        .post(RECOGNIZE_ENDPOINT)
        .json(&serde_json::json!({"title": title}))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| "歌曲识别服务暂不可用")?;
    parse_recognition(&read_response(response, MAX_RECOGNIZE_BYTES).await?)
}

async fn fetch_manifest(
    client: &reqwest::Client,
    endpoint: &str,
) -> Result<Manifest, &'static str> {
    let url = reqwest::Url::parse(endpoint).map_err(|_| "词库镜像地址无效")?;
    parse_manifest(&fetch_bounded(client, url, MAX_MANIFEST_BYTES).await?)
}

async fn fetch_lexicon(
    client: &reqwest::Client,
    endpoint: &str,
    manifest: &Manifest,
) -> Result<Vec<u8>, &'static str> {
    let mut url = reqwest::Url::parse(endpoint)
        .and_then(|base| base.join(LEXICON_FILE))
        .map_err(|_| "词库镜像地址无效")?;
    // All versions use the same file path. Separate their cached HTTP responses.
    url.query_pairs_mut().append_pair("v", &manifest.sha256);
    fetch_bounded(client, url, manifest.size.min(MAX_LEXICON_GZ_BYTES)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};

    #[test]
    fn music_lexicon_recognition_parses_verified_identity_and_rejects_bad_fields() {
        let expected = serde_json::json!({
            "version": "2026.12.10.1", "title": "晴天", "artist": "周杰伦",
            "confidence": "high", "via": "pg-artist-collapse"
        });
        let mut envelope = serde_json::json!({
            "version": expected["version"], "via": expected["via"], "match": {
                "title": expected["title"], "artist": expected["artist"], "confidence": expected["confidence"]
            }
        });
        let parse = |body: &serde_json::Value| parse_recognition(body.to_string().as_bytes());
        let result = parse(&envelope).unwrap().unwrap();
        assert_eq!(serde_json::to_value(result).unwrap(), expected);
        envelope["match"]["artist"] = serde_json::json!(" ");
        assert!(parse(&envelope).is_err());
        envelope["match"]["artist"] = expected["artist"].clone();
        envelope["match"]["confidence"] = serde_json::json!("low");
        assert!(parse(&envelope).is_err());
    }

    #[test]
    fn music_lexicon_recognition_accepts_null_and_caps_response_bytes() {
        let body = br#"{"version":"2026.12.10.1","via":"filtered","match":null}"#;
        let mut padded = body.to_vec();
        padded.resize(MAX_RECOGNIZE_BYTES, b' ');
        assert!(parse_recognition(&padded).unwrap().is_none());
        padded.push(b' ');
        assert_eq!(
            parse_recognition(&padded).unwrap_err(),
            "词库响应超过大小限制"
        );
        assert!(parse_recognition(br#"{"version":"2026.12.10.1","via":"none"}"#).is_err());
    }
    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("music-lexicon-{}", uuid::Uuid::new_v4())))
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(bytes).unwrap();
        encoder.finish().unwrap()
    }

    fn manifest(version: &str, bytes: &[u8]) -> Manifest {
        Manifest {
            schema_version: 1,
            version: version.into(),
            generated_at: "2026-12-09T00:00:00Z".into(),
            artist_count: 1,
            alias_count: 0,
            hot_song_count: 0,
            artist_song_artist_count: None,
            artist_song_count: None,
            sha256: ring::digest::digest(&ring::digest::SHA256, bytes)
                .as_ref()
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect(),
            size: bytes.len(),
            file: LEXICON_FILE.into(),
        }
    }

    const EXAMPLE: &[u8] = br#"{"schemaVersion":1,"artists":["Aimer"],"aliases":{},"hotSongs":{}}"#;

    #[test]
    fn checked_lexicon_validates_artist_song_indices_and_manifest_counts() {
        let payload = br#"{"schemaVersion":1,"artists":["Aimer"],"aliases":{},"hotSongs":{},"artistSongs":{"0":["Ref:rain"]}}"#;
        let compressed = gzip(payload);
        let mut info = manifest("2026.12.09", &compressed);
        info.artist_song_artist_count = Some(1);
        info.artist_song_count = Some(1);
        assert_eq!(
            validate_payload(&info, &compressed).unwrap().as_bytes(),
            payload
        );
        info.artist_song_count = Some(2);
        assert!(validate_payload(&info, &compressed).is_err());
        let invalid = gzip(br#"{"schemaVersion":1,"artists":["Aimer"],"aliases":{},"hotSongs":{},"artistSongs":{"1":["Ref:rain"]}}"#);
        assert!(validate_payload(&manifest("2026.12.09", &invalid), &invalid).is_err());
    }

    #[test]
    fn compares_versions_numerically() {
        assert_eq!(version("2026.12.09"), version("2026.12.9.0"));
        assert!(version("2026.12.09.10") > version("2026.12.09.2"));
        assert!(version("2027.01.01") > version("2026.12.31.300"));
        for invalid in ["2026.12", "2026.12.9.", "2026.12.9.+1", "2026.12.9.1.2"] {
            assert_eq!(version(invalid), None, "{invalid}");
        }
    }

    #[test]
    fn verifies_hash_before_decoding_and_checks_payload_schema() {
        let compressed = gzip(EXAMPLE);
        let mut info = manifest("2026.12.09", &compressed);
        assert_eq!(
            validate_payload(&info, &compressed).unwrap().as_bytes(),
            EXAMPLE
        );
        info.sha256.replace_range(..2, "xx");
        assert_eq!(
            validate_payload(&info, &compressed),
            Err("词库下载校验失败")
        );

        let other = gzip(br#"{"schemaVersion":2,"artists":["Aimer"],"aliases":{},"hotSongs":{}}"#);
        let info = manifest("2026.12.09", &other);
        assert_eq!(validate_payload(&info, &other), Err("词库内容与清单不匹配"));
    }

    #[test]
    fn rejects_invalid_manifest_and_all_size_caps() {
        assert!(parse_manifest(&vec![b' '; MAX_MANIFEST_BYTES + 1]).is_err());
        let compressed = vec![0; MAX_LEXICON_GZ_BYTES + 1];
        let mut info = manifest("2026.12.09", &compressed);
        assert!(parse_manifest(&serde_json::to_vec(&info).unwrap()).is_err());
        assert_eq!(
            validate_payload(&info, &compressed),
            Err("压缩词库超过大小限制")
        );

        let oversized = gzip(&vec![b' '; MAX_LEXICON_RAW_BYTES + 1]);
        let valid = manifest("2026.12.09", &oversized);
        assert_eq!(
            validate_payload(&valid, &oversized),
            Err("解压词库超过大小限制")
        );
        info = valid;
        info.schema_version = 2;
        assert!(parse_manifest(&serde_json::to_vec(&info).unwrap()).is_err());
        info.schema_version = 1;
        info.file = "../lexicon.json.gz".into();
        assert!(parse_manifest(&serde_json::to_vec(&info).unwrap()).is_err());
    }

    #[test]
    fn rejects_corrupted_gzip_even_with_matching_hash() {
        let mut compressed = gzip(EXAMPLE);
        let mut trailing = compressed.clone();
        trailing.push(0);
        assert!(validate_payload(&manifest("2026.12.09", &trailing), &trailing).is_err());
        let crc = compressed.len() - 8;
        compressed[crc] ^= 1;
        assert!(validate_payload(&manifest("2026.12.09", &compressed), &compressed).is_err());
        compressed.truncate(compressed.len() - 4);
        assert!(validate_payload(&manifest("2026.12.09", &compressed), &compressed).is_err());
    }

    #[test]
    fn saves_atomically_and_loads_the_previous_pair_after_interruption() {
        let directory = TestDirectory::new();
        assert!(load_cache(&directory.0).is_err());
        let compressed = gzip(EXAMPLE);
        let first = manifest("2026.12.09.1", &compressed);
        save_cache(&directory.0, &first, &compressed).unwrap();
        assert_eq!(
            load_cache(&directory.0).unwrap().loaded.manifest.version,
            first.version
        );

        let newer =
            gzip(br#"{"schemaVersion":1,"artists":["YOASOBI"],"aliases":{},"hotSongs":{}}"#);
        let second = manifest("2026.12.09.2", &newer);
        atomic_write(&directory.0, PREVIOUS_FILE, &compressed).unwrap();
        atomic_write(&directory.0, LEXICON_FILE, &newer).unwrap();
        assert_eq!(
            load_cache(&directory.0)
                .unwrap()
                .loaded
                .payload_json
                .as_bytes(),
            EXAMPLE
        );

        save_cache(&directory.0, &second, &newer).unwrap();
        assert_eq!(
            load_cache(&directory.0).unwrap().loaded.manifest.version,
            second.version
        );
        assert_eq!(fs::read_dir(&directory.0).unwrap().count(), 2);
    }

    #[test]
    fn skips_recent_non_forced_checks_without_network() {
        let directory = TestDirectory::new();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let state = CheckState {
            last_checked_at: now,
        };
        atomic_write(
            &directory.0,
            STATE_FILE,
            &serde_json::to_vec(&state).unwrap(),
        )
        .unwrap();
        assert!(!checked_recently(&directory.0, now - 1));
        assert!(!checked_recently(
            &directory.0,
            now + CHECK_INTERVAL.as_secs()
        ));
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let result =
            runtime.block_on(MusicLexiconState::default().check(directory.0.clone(), false));
        assert!(matches!(result.status, Status::Skipped));
        assert!(result.source.is_none());
    }

    #[test]
    fn accepts_the_hosted_v1_artifacts() {
        let manifest = include_bytes!("../../../website/public/music-lexicon/manifest.json");
        let compressed = include_bytes!("../../../website/public/music-lexicon/lexicon-v1.json.gz");
        let info = parse_manifest(manifest).unwrap();
        assert!(info.artist_count >= 1000);
        assert!(validate_payload(&info, compressed).is_ok());
    }
}
