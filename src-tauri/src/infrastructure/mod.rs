pub(crate) mod audio_tags;
pub mod database;
pub mod diagnostics;
pub mod feedback;
mod fragmented_mp4;
mod legacy_avc;
pub(crate) mod lyric_sidecar;
pub mod media_proxy;
pub mod migrations;
pub mod music_lexicon;
pub(crate) mod offline_media;
pub(crate) mod offline_subtitles;
pub mod playback_cache;
pub mod plugins;
pub mod providers;
pub mod recommendation_store;
pub mod repositories;
pub mod updates;

pub mod flac_export;

pub mod update_install;
