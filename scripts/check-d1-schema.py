#!/usr/bin/env python3
"""Validate the Cloudflare D1 migration and tenant-isolation constraints."""
from pathlib import Path
import sqlite3

migration = Path("cloudflare/migrations/0001_initial.sql").read_text(encoding="utf-8")
db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys = ON")
db.executescript(migration)
db.executescript(migration)

expected = {
    "user", "session", "account", "verification", "tflash_chats",
    "tflash_messages", "tflash_workspaces", "tflash_permission_epochs",
    "tflash_permission_grants", "tflash_web_call_decisions",
    "tflash_tracked_tasks", "tflash_task_continuation_attempts",
}
actual = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
if expected - actual:
    raise SystemExit(f"Missing D1 tables: {sorted(expected - actual)}")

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
db.execute("INSERT INTO tflash_permission_epochs(owner_id,session_id) VALUES(?,?)", ("alice","chat-alice"))
db.execute("INSERT INTO tflash_messages(id,session_id,owner_id,sequence,role,content,created_at) VALUES(?,?,?,?,?,?,?)", ("good","chat-alice","alice",0,"user","owned",1))
db.execute("INSERT INTO tflash_permission_grants(owner_id,session_id,origin,expires_at) VALUES(?,?,?,?)", ("alice","chat-alice","https://example.test",9999999999))
must_reject(
    "INSERT INTO tflash_workspaces(owner_id,workspace_json,updated_at) VALUES(?,?,?)",
    ("alice","[]",1),
    "Workspace validation failure: a non-object JSON value was accepted",
)
violations = list(db.execute("PRAGMA foreign_key_check"))
if violations:
    raise SystemExit(f"Foreign-key violations: {violations}")
print(f"D1 schema validation passed ({len(expected)} tables; tenant isolation enforced).")
