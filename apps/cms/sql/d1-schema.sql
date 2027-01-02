CREATE TABLE drafts (
  article_id TEXT PRIMARY KEY NOT NULL,
  revision TEXT NOT NULL,
  text TEXT NOT NULL,
  lifecycle_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);

CREATE TABLE versions (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL,
  article_id TEXT NOT NULL,
  lifecycle_id TEXT NOT NULL,
  text TEXT NOT NULL,
  actor TEXT NOT NULL,
  restored_from TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (article_id, id)
);

CREATE TABLE jobs (
  article_id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('publish', 'delete')),
  commit_oid TEXT NOT NULL,
  parent_oid TEXT NOT NULL,
  draft_revision TEXT,
  text TEXT,
  lifecycle_id TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE store_state (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('github', 'frozen', 'd1'))
);

INSERT INTO store_state (id, mode) VALUES (1, 'github');
