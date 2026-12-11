ALTER TABLE lyrics ADD COLUMN bias_source TEXT NOT NULL DEFAULT 'none' CHECK(bias_source IN ('none', 'auto', 'manual'));
UPDATE lyrics SET bias_source = 'manual' WHERE bias_ms <> 0;

ALTER TABLE sync_lyric_archive ADD COLUMN bias_source TEXT NOT NULL DEFAULT 'none' CHECK(bias_source IN ('none', 'auto', 'manual'));
UPDATE sync_lyric_archive SET bias_source = 'manual' WHERE bias_ms <> 0;
