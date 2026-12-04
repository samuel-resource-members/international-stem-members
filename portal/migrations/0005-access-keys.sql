CREATE TABLE access_keys (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
 label TEXT NOT NULL DEFAULT '',
 prefix TEXT NOT NULL,
 key_hash TEXT NOT NULL UNIQUE,
 created_at INTEGER NOT NULL,
 revoked_at INTEGER,
 last_used_at INTEGER
);
CREATE INDEX access_keys_user ON access_keys(user_id, created_at);
CREATE TABLE access_key_usage (
 key_id TEXT NOT NULL REFERENCES access_keys(id) ON DELETE CASCADE,
 day TEXT NOT NULL,
 bytes INTEGER NOT NULL,
 requests INTEGER NOT NULL,
 PRIMARY KEY (key_id, day)
);
