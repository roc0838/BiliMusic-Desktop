CREATE TABLE IF NOT EXISTS song_recognition_cache (
    cache_key TEXT PRIMARY KEY,
    source_title TEXT NOT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    provider TEXT NOT NULL,
    confidence TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
