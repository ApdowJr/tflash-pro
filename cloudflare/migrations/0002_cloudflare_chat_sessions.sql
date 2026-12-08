-- Cloudflare-native chat sessions are shared by authenticated Supabase and Vercel accounts.
-- Deliberately no FK to Better Auth's user table: Supabase Auth identities live
-- outside that table. Every access path must match owner_kind + owner_id.
CREATE TABLE IF NOT EXISTS tflash_cf_chats (
  session_id TEXT PRIMARY KEY NOT NULL CHECK(length(session_id) BETWEEN 1 AND 200),
  owner_id TEXT NOT NULL CHECK(length(owner_id) BETWEEN 1 AND 512),
  owner_kind TEXT NOT NULL CHECK(owner_kind IN ('supabase', 'vercel')),
  title TEXT CHECK(title IS NULL OR length(title) BETWEEN 1 AND 120),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE INDEX IF NOT EXISTS tflash_cf_chats_owner_recent
  ON tflash_cf_chats(owner_kind, owner_id, updated_at DESC, session_id DESC)
  WHERE deleted_at IS NULL;
