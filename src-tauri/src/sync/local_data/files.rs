use super::{Scope, library::Library};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const BACKUP: &str = "library-backup.json";
const MANIFEST: &str = "manifest.json";
const MAX_MANIFEST: usize = 64 * 1024;
const MAX_BACKUP: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Counts {
    pub playlists: usize,
    pub tracks: usize,
    pub favorites: usize,
    pub collections: usize,
    pub chapters: usize,
    pub lyrics: usize,
    pub listening_records: usize,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    schema_version: u32,
    app_version: String,
    exported_at: String,
    account_scope: Scope,
    counts: Counts,
    backup_file: String,
    pub backup_sha256: String,
    backup_size: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    #[serde(flatten)]
    manifest: Manifest,
    warnings: [&'static str; 1],
}

impl From<Manifest> for Preview {
    fn from(manifest: Manifest) -> Self {
        Self {
            manifest,
            warnings: ["本地音频文件、播放缓存及离线 B 站字幕不在备份内。"],
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bundle {
    pub folder_name: String,
    pub manifest_json: String,
    pub backup_json: String,
    pub counts: Counts,
    #[serde(skip)]
    timestamp_with_seconds: String,
}

pub fn build(c: &Connection, scope: Scope, data: &Library) -> Result<Bundle, String> {
    let (stamp, seconds, exported_at): (String, String, String) = c.query_row(
        "SELECT strftime('%Y%m%d-%H%M','now','localtime'),strftime('%Y%m%d-%H%M%S','now','localtime'),strftime('%Y-%m-%dT%H:%M:%SZ','now')",
        [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).map_err(|_| "无法读取备份时间")?;
    let backup_json = serde_json::to_string(data).map_err(|_| "无法编码本机资料")?;
    if backup_json.len() > MAX_BACKUP {
        return Err("本机资料超过 32 MiB，无法导出".into());
    }
    let counts = data.counts();
    let manifest = Manifest {
        schema_version: 1,
        app_version: env!("CARGO_PKG_VERSION").into(),
        exported_at,
        account_scope: scope,
        counts: counts.clone(),
        backup_file: BACKUP.into(),
        backup_sha256: super::super::causal::hash(backup_json.as_bytes()),
        backup_size: backup_json.len(),
    };
    Ok(Bundle {
        folder_name: format!("BiliMusic-Backup-{stamp}"),
        manifest_json: serde_json::to_string_pretty(&manifest).map_err(|_| "无法编码备份清单")?,
        backup_json,
        counts,
        timestamp_with_seconds: format!("BiliMusic-Backup-{seconds}"),
    })
}

fn valid_time(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 20 {
        return false;
    }
    let separators = [
        (4, b'-'),
        (7, b'-'),
        (10, b'T'),
        (13, b':'),
        (16, b':'),
        (19, b'Z'),
    ];
    let number = |i| {
        s.get(i..i + 2)
            .and_then(|x| x.parse::<u8>().ok())
            .unwrap_or(255)
    };
    b.iter().enumerate().all(|(i, ch)| {
        separators
            .iter()
            .find(|(at, _)| *at == i)
            .map_or_else(|| ch.is_ascii_digit(), |(_, expected)| ch == expected)
    }) && (1..=12).contains(&number(5))
        && (1..=31).contains(&number(8))
        && number(11) < 24
        && number(14) < 60
        && number(17) < 60
}

pub fn parse(manifest: &str, backup: &str) -> Result<(Manifest, Library), String> {
    if manifest.len() > MAX_MANIFEST || backup.len() > MAX_BACKUP {
        return Err("备份文件超过大小上限".into());
    }
    let manifest: Manifest = serde_json::from_str(manifest).map_err(|_| "备份清单格式无效")?;
    if manifest.schema_version != 1
        || manifest.backup_file != BACKUP
        || !valid_time(&manifest.exported_at)
        || manifest.app_version.len() > 64
        || semver::Version::parse(&manifest.app_version).is_err()
    {
        return Err("备份清单的版本或文件信息无效".into());
    }
    if manifest.backup_size != backup.len()
        || manifest.backup_sha256 != super::super::causal::hash(backup.as_bytes())
    {
        return Err("备份文件校验失败，文件可能已损坏或修改".into());
    }
    let mut data: Library = serde_json::from_str(backup).map_err(|_| "资料备份格式无效")?;
    data.infer_legacy_lyric_bias_sources();
    data.validate()?;
    if manifest.counts != data.counts() {
        return Err("备份清单与资料数量不一致".into());
    }
    Ok((manifest, data))
}

fn selected_directory(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| part == std::path::Component::ParentDir)
    {
        return Err("请选择有效的文件夹".into());
    }
    let path = path.canonicalize().map_err(|_| "无法访问选中的文件夹")?;
    if !path.is_dir() {
        return Err("请选择文件夹".into());
    }
    Ok(path)
}

fn read_file(dir: &Path, name: &str, max: usize) -> Result<String, String> {
    let path = dir.join(name);
    let metadata = fs::symlink_metadata(&path).map_err(|_| format!("文件夹内缺少 {name}"))?;
    if !metadata.is_file() || metadata.len() > max as u64 {
        return Err(format!("{name} 不是有效文件或超过大小上限"));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(any(
        target_os = "macos",
        target_os = "android",
        all(target_os = "linux", not(target_env = "ohos"))
    ))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(|_| format!("无法读取 {name}"))?;
    if !file.metadata().is_ok_and(|m| m.is_file()) {
        return Err(format!("{name} 不是有效文件"));
    }
    let mut text = String::new();
    file.take(max as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|_| format!("无法读取 {name}，需要 UTF-8 格式"))?;
    if text.len() > max {
        return Err(format!("{name} 超过大小上限"));
    }
    Ok(text)
}

pub fn read_directory(path: &Path) -> Result<(String, String), String> {
    let dir = selected_directory(path)?;
    Ok((
        read_file(&dir, MANIFEST, MAX_MANIFEST)?,
        read_file(&dir, BACKUP, MAX_BACKUP)?,
    ))
}

fn create_file(path: &Path, content: &str) -> std::io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(content.as_bytes())?;
    file.sync_all()
}

pub fn write_bundle(path: &Path, bundle: &Bundle) -> Result<PathBuf, String> {
    let root = selected_directory(path)?;
    // Create the child exclusively. Publish the manifest last through an atomic
    // rename so a partially written backup cannot be previewed.
    for i in 0..1000 {
        let name = match i {
            0 => bundle.folder_name.clone(),
            1 => bundle.timestamp_with_seconds.clone(),
            _ => format!("{}-{i}", bundle.timestamp_with_seconds),
        };
        let dest = root.join(name);
        // `DirBuilderExt::mode` needs a mutable builder; Windows has no mode
        // call, so keep the binding immutable there and avoid unused_mut.
        #[cfg(unix)]
        let mut builder = fs::DirBuilder::new();
        #[cfg(not(unix))]
        let builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.create(&dest) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err("无法创建备份文件夹，请检查写入权限".into()),
            Ok(()) => {}
        }
        let pending = dest.join(".manifest.tmp");
        let result = (|| {
            create_file(&dest.join(BACKUP), &bundle.backup_json)?;
            create_file(&pending, &bundle.manifest_json)?;
            fs::rename(&pending, dest.join(MANIFEST))?;
            #[cfg(unix)]
            {
                fs::File::open(&dest)?.sync_all()?;
                fs::File::open(&root)?.sync_all()?;
            }
            Ok::<_, std::io::Error>(())
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(&dest);
            return Err("保存备份失败，请检查文件夹权限与剩余空间".into());
        }
        return Ok(dest);
    }
    Err("已有过多同名备份文件夹，请选择另一位置".into())
}
