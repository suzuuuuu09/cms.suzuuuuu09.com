CREATE TABLE IF NOT EXISTS articles (
  id TEXT PRIMARY KEY,
  rev INTEGER NOT NULL,
  text TEXT,
  last_ops TEXT NOT NULL DEFAULT '{}',
  main_oid TEXT,
  foreign_oid TEXT,
  foreign_text TEXT,
  job_op TEXT,
  job_kind TEXT CHECK (job_kind IN ('publish', 'delete')),
  job_text TEXT,
  job_retry_at INTEGER NOT NULL DEFAULT 0,
  job_problem TEXT CHECK (job_problem IN ('limited', 'unreachable')),
  refusal TEXT CHECK (refusal IN ('deleted-on-main', 'changed-on-main'))
);
