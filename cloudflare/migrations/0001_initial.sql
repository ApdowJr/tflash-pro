-- TFlash Cloudflare D1 foundation.
-- Apply only after explicit operator approval: this file is a migration, not an
-- instruction to run it automatically against the account's D1 database.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS user (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  emailVerified INTEGER NOT NULL DEFAULT 0 CHECK (emailVerified IN (0, 1)),
  image TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session (
  id TEXT PRIMARY KEY NOT NULL,
  expiresAt INTEGER NOT NULL,
  token TEXT NOT NULL UNIQUE,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  ipAddress TEXT,
  userAgent TEXT,
  userId TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS session_user_idx ON session(userId);

CREATE TABLE IF NOT EXISTS account (
  id TEXT PRIMARY KEY NOT NULL,
  accountId TEXT NOT NULL,
  providerId TEXT NOT NULL,
  userId TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  accessToken TEXT,
  refreshToken TEXT,
  idToken TEXT,
  accessTokenExpiresAt INTEGER,
  refreshTokenExpiresAt INTEGER,
  scope TEXT,
  password TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  UNIQUE(providerId, accountId)
);
CREATE INDEX IF NOT EXISTS account_user_idx ON account(userId);

CREATE TABLE IF NOT EXISTS verification (
  id TEXT PRIMARY KEY NOT NULL,
  identifier TEXT NOT NULL,
  value TEXT NOT NULL,
  expiresAt INTEGER NOT NULL,
  createdAt INTEGER,
  updatedAt INTEGER
);
CREATE INDEX IF NOT EXISTS verification_identifier_idx ON verification(identifier);

-- Chat metadata and transcript content are stored in D1; no Eve workflow store.
CREATE TABLE IF NOT EXISTS tflash_chats (
  session_id TEXT PRIMARY KEY NOT NULL CHECK(length(session_id) BETWEEN 1 AND 200),
  owner_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  title TEXT CHECK(title IS NULL OR length(title) BETWEEN 1 AND 120),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE(session_id, owner_id)
);
CREATE INDEX IF NOT EXISTS tflash_chats_owner_recent
  ON tflash_chats(owner_id, updated_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS tflash_messages (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence >= 0),
  role TEXT NOT NULL CHECK(role IN ('user','assistant','system','tool')),
  content TEXT NOT NULL CHECK(length(content) <= 1000000),
  parts_json TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(session_id, sequence),
  FOREIGN KEY(session_id, owner_id) REFERENCES tflash_chats(session_id, owner_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS tflash_messages_session_sequence
  ON tflash_messages(session_id, sequence);

CREATE TABLE IF NOT EXISTS tflash_workspaces (
  owner_id TEXT PRIMARY KEY NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  workspace_json TEXT NOT NULL CHECK(json_valid(workspace_json) AND json_type(workspace_json) = 'object'),
  updated_at INTEGER NOT NULL,
  CHECK(length(workspace_json) <= 250000)
);

-- Permission records are server-only. Every query must include owner_id and
-- session_id; the application uses revision comparisons for race-safe changes.
CREATE TABLE IF NOT EXISTS tflash_permission_epochs (
  owner_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  revision TEXT NOT NULL CHECK(length(revision) = 36),
  PRIMARY KEY(owner_id, session_id),
  FOREIGN KEY(session_id, owner_id) REFERENCES tflash_chats(session_id, owner_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tflash_permission_grants (
  owner_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  origin TEXT NOT NULL CHECK(length(origin) BETWEEN 1 AND 2048),
  expires_at INTEGER NOT NULL,
  revision TEXT NOT NULL CHECK(length(revision) = 36),
  PRIMARY KEY(owner_id, session_id, origin),
  FOREIGN KEY(owner_id, session_id) REFERENCES tflash_permission_epochs(owner_id, session_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tflash_web_call_decisions (
  owner_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  call_id TEXT NOT NULL CHECK(length(call_id) BETWEEN 1 AND 200),
  origin TEXT NOT NULL CHECK(length(origin) BETWEEN 1 AND 2048),
  grant_revision TEXT NOT NULL CHECK(length(grant_revision) = 36),
  epoch_revision TEXT NOT NULL CHECK(length(epoch_revision) = 36),
  consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0, 1)),
  PRIMARY KEY(owner_id, session_id, call_id),
  FOREIGN KEY(owner_id, session_id) REFERENCES tflash_permission_epochs(owner_id, session_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tflash_tracked_tasks (
  owner_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  objective TEXT NOT NULL CHECK(length(objective) BETWEEN 1 AND 500),
  path TEXT NOT NULL CHECK(length(path) BETWEEN 1 AND 200),
  sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
  continuation_budget INTEGER NOT NULL CHECK(continuation_budget BETWEEN 0 AND 3),
  state TEXT NOT NULL CHECK(state IN ('awaiting_evidence','criterion_matched','cancelled')),
  verified_at INTEGER,
  reason TEXT,
  PRIMARY KEY(owner_id, session_id),
  FOREIGN KEY(owner_id, session_id) REFERENCES tflash_permission_epochs(owner_id, session_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tflash_task_continuation_attempts (
  owner_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  task_revision TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('reserved','dispatching','reviewed')),
  created_at INTEGER NOT NULL,
  reviewed_at INTEGER,
  review_note TEXT CHECK(review_note IS NULL OR length(review_note) BETWEEN 10 AND 1000),
  review_revision TEXT NOT NULL,
  hold_note TEXT CHECK(hold_note IS NULL OR length(hold_note) BETWEEN 10 AND 1000),
  hold_at INTEGER,
  PRIMARY KEY(owner_id, session_id, attempt_id),
  FOREIGN KEY(owner_id, session_id) REFERENCES tflash_permission_epochs(owner_id, session_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS tflash_one_unreviewed_continuation
  ON tflash_task_continuation_attempts(owner_id, session_id)
  WHERE state <> 'reviewed';
