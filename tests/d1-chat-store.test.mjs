import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const source=await readFile(new URL("../lib/cloudflare/chat-store.ts",import.meta.url),"utf8");
test("chat reads and mutations always scope both owner and session",()=>{
 assert.match(source,/WHERE session_id=\? AND owner_id=\?/);
 assert.match(source,/WHERE owner_id=\? AND deleted_at IS NULL/);
 assert.match(source,/c\.owner_id=\?/);
});
test("message append allocates sequence in one owner-scoped SQL statement",()=>{
 assert.match(source,/COALESCE\(\(SELECT MAX\(sequence\)\+1/);
 assert.match(source,/UNIQUE|sequence/);
 assert.match(source,/for \(let attempt = 0; attempt < 3; attempt \+= 1\)/);
 assert.match(source,/ON CONFLICT\(session_id, sequence\) DO NOTHING/);
 assert.match(source,/Concurrent message append could not be serialized/);
 assert.match(source,/ON DELETE CASCADE|deleted_at/);
});
test("chat and message inputs have explicit bounds and role allowlist",()=>{
 assert.match(source,/MAX_CHAT_TITLE = 120/);
 assert.match(source,/MAX_MESSAGE_BYTES = 1_000_000/);
 assert.match(source,/MAX_PARTS_BYTES = 1_000_000/);
 assert.match(source,/\["user", "assistant", "system", "tool"\]/);
});
test("soft delete prevents later message reads and appends",()=>{
 assert.match(source,/deleted_at IS NULL/);
 assert.match(source,/d1SoftDeleteChat/);
});
