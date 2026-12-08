#!/usr/bin/env python3
"""Validate the Cloudflare D1 migration and tenant-isolation constraints."""
from pathlib import Path
import sqlite3

migration = Path("cloudflare/migrations/0001_initial.sql").read_text(encoding="utf-8")
db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys = ON")
db.executescript(migration)
db.executescript(migration)
cloudflare_chat_migration = Path("cloudflare/migrations/0002_cloudflare_chat_sessions.sql").read_text(encoding="utf-8")
db.executescript(cloudflare_chat_migration)
db.executescript(cloudflare_chat_migration)

expected = {
    "user", "session", "account", "verification", "tflash_chats",
    "tflash_messages", "tflash_workspaces", "tflash_permission_epochs",
    "tflash_permission_grants", "tflash_web_call_decisions",
    "tflash_tracked_tasks", "tflash_task_continuation_attempts", "tflash_cf_chats",
}
actual = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
if expected - actual:
    raise SystemExit(f"Missing D1 tables: {sorted(expected - actual)}")

# Better Auth's built-in D1/Kysely adapter depends on these exact columns.
# Catch schema drift before the auth handler is switched from the legacy provider.
auth_columns = {
    "user": {"id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt"},
    "session": {"id", "expiresAt", "token", "createdAt", "updatedAt", "ipAddress", "userAgent", "userId"},
    "account": {
        "id", "accountId", "providerId", "userId", "accessToken", "refreshToken",
        "idToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "scope",
        "password", "createdAt", "updatedAt",
    },
    "verification": {"id", "identifier", "value", "expiresAt", "createdAt", "updatedAt"},
}
for table, required in auth_columns.items():
    actual_columns = {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
    if required - actual_columns:
        raise SystemExit(
            f"Better Auth schema mismatch in {table}: missing {sorted(required - actual_columns)}"
        )

# Exercise the core account/session lifecycle expected by Better Auth.
db.execute(
    "INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)",
    ("auth-user", "Auth User", "auth@example.test", 1, 1, 1),
)
db.execute(
    "INSERT INTO account(id,accountId,providerId,userId,password,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?)",
    ("credential-account", "auth-user", "credential", "auth-user", "test-hash", 1, 1),
)
db.execute(
    "INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)",
    ("auth-session", 9999999999, "unique-session-token", 1, 1, "auth-user"),
)
if db.execute("SELECT userId FROM session WHERE token=?", ("unique-session-token",)).fetchone() != ("auth-user",):
    raise SystemExit("Better Auth session lookup failed.")
db.execute("DELETE FROM user WHERE id='auth-user'")
if db.execute("SELECT 1 FROM session WHERE id='auth-session'").fetchone() is not None:
    raise SystemExit("Better Auth user deletion did not cascade to sessions.")
if db.execute("SELECT 1 FROM account WHERE id='credential-account'").fetchone() is not None:
    raise SystemExit("Better Auth user deletion did not cascade to accounts.")


# Cloudflare-native chats support both Supabase and Vercel identities without
# requiring a Supabase Auth UUID to exist in Better Auth's user table.
db.execute(
    "INSERT INTO tflash_cf_chats(session_id,owner_id,owner_kind,created_at,updated_at) VALUES(?,?,?,?,?)",
    ("cf-supabase", "supabase-uuid-not-in-better-auth", "supabase", 1, 1),
)
db.execute(
    "INSERT INTO tflash_cf_chats(session_id,owner_id,owner_kind,created_at,updated_at) VALUES(?,?,?,?,?)",
    ("cf-vercel", "better-auth-user", "vercel", 1, 1),
)
if db.execute(
    "SELECT owner_kind FROM tflash_cf_chats WHERE session_id=? AND owner_id=?",
    ("cf-supabase", "supabase-uuid-not-in-better-auth"),
).fetchone() != ("supabase",):
    raise SystemExit("Cloudflare chat lookup failed for Supabase identity.")
if db.execute(
    "SELECT 1 FROM tflash_cf_chats WHERE session_id=? AND owner_id=? AND owner_kind=?",
    ("cf-supabase", "supabase-uuid-not-in-better-auth", "vercel"),
).fetchone() is not None:
    raise SystemExit("Tenant-isolation failure: Vercel identity accessed a Supabase chat.")
if db.execute(
    "SELECT 1 FROM tflash_cf_chats WHERE session_id=? AND owner_id=? AND owner_kind=?",
    ("cf-vercel", "better-auth-user", "supabase"),
).fetchone() is not None:
    raise SystemExit("Tenant-isolation failure: Supabase identity accessed a Vercel chat.")

for uid, name, email in [("alice", "Alice", "alice@example.test"), ("bob", "Bob", "bob@example.test")]:
    db.execute("INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)", (uid,name,email,1,1))
db.execute("INSERT INTO tflash_chats(session_id,owner_id,created_at,updated_at) VALUES(?,?,?,?)", ("chat-alice","alice",1,1))

def must_reject(sql, values, message):
    try:
        db.execute(sql, values)
    except sqlite3.IntegrityError:
        return
    raise SystemExit(message)

must_reject(
    "INSERT INTO tflash_messages(id,session_id,owner_id,sequence,role,content,created_at) VALUES(?,?,?,?,?,?,?)",
    ("bad","chat-alice","bob",0,"user","cross-tenant",1),
    "Tenant-isolation failure: Bob inserted a message into Alice's chat",
)
must_reject(
    "INSERT INTO tflash_permission_epochs(owner_id,session_id) VALUES(?,?)",
    ("bob","chat-alice"),
    "Tenant-isolation failure: Bob created permissions for Alice's chat",
)
db.execute("INSERT INTO tflash_permission_epochs(owner_id,session_id,revision) VALUES(?,?,?)", ("alice","chat-alice","00000000-0000-4000-8000-000000000001"))
db.execute("INSERT INTO tflash_messages(id,session_id,owner_id,sequence,role,content,created_at) VALUES(?,?,?,?,?,?,?)", ("good","chat-alice","alice",0,"user","owned",1))
db.execute("INSERT INTO tflash_permission_grants(owner_id,session_id,origin,expires_at,revision) VALUES(?,?,?,?,?)", ("alice","chat-alice","https://example.test",9999999999,"00000000-0000-4000-8000-000000000002"))
must_reject(
    "INSERT INTO tflash_workspaces(owner_id,workspace_json,updated_at) VALUES(?,?,?)",
    ("alice","[]",1),
    "Workspace validation failure: a non-object JSON value was accepted",
)
violations = list(db.execute("PRAGMA foreign_key_check"))
if violations:
    raise SystemExit(f"Foreign-key violations: {violations}")
print(f"D1 schema validation passed ({len(expected)} tables; Better Auth columns and lifecycle; tenant isolation enforced).")
