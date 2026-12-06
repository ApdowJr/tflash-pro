import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../lib/cloudflare/chat-store.ts", import.meta.url), "utf8");

test("D1 chat reads and mutations always bind the authenticated owner", () => {
  const ownerScopedQueries = [
    /WHERE owner_id = \? AND deleted_at IS NULL/,
    /WHERE owner_id = \? AND session_id = \? AND deleted_at IS NULL/,
    /WHERE m\.owner_id = \? AND m\.session_id = \? AND c\.deleted_at IS NULL/,
    /WHERE c\.owner_id = \? AND c\.session_id = \? AND c\.deleted_at IS NULL/,
  ];
  for (const query of ownerScopedQueries) assert.match(source, query);
  assert.match(source, /INSERT INTO tflash_chats \(session_id, owner_id/);
  assert.match(source, /INSERT INTO tflash_messages[\s\S]*?SELECT \?, c\.session_id, c\.owner_id/);
});

test("D1 chat store uses soft deletion and bounded reads", () => {
  assert.match(source, /SET deleted_at = \?, updated_at = \?/);
  assert.match(source, /Math\.min\(100, Math\.floor\(limit\)\)/);
  assert.match(source, /Math\.min\(500, Math\.floor\(limit\)\)/);
  assert.match(source, /deleted_at IS NULL/);
});

test("message sequence is allocated in the insert statement and validates input", () => {
  assert.match(source, /COALESCE\(\([\s\S]*?SELECT MAX\(m\.sequence\) \+ 1/);
  assert.match(source, /MAX_CONTENT = 1_000_000/);
  assert.match(source, /Invalid message role/);
});
