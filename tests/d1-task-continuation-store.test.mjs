import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const task=await readFile(new URL("../lib/cloudflare/task-store.ts",import.meta.url),"utf8");
const continuation=await readFile(new URL("../lib/cloudflare/continuation-store.ts",import.meta.url),"utf8");
test("tracked tasks are owner/chat scoped and revision-CAS protected",()=>{
 assert.match(task,/WHERE owner_id=\? AND session_id=\?/);
 assert.match(task,/revision=\?/);
 assert.match(task,/continuation_budget/);
});
test("continuation reservation spends budget, tombstones attempts and fences web decisions",()=>{
 assert.match(continuation,/continuation_budget=continuation_budget-1/);
 assert.match(continuation,/MAX_ATTEMPTS = 2_000/);
 assert.match(continuation,/SET revision=revision\+1/);
 assert.match(continuation,/state<>'reviewed'/);
});
test("continuation dispatch, hold and resolution use state and review revision CAS",()=>{
 assert.match(continuation,/state='dispatching'/);
 assert.match(continuation,/hold_at IS NULL/);
 assert.match(continuation,/review_revision=\?/);
 assert.match(continuation,/state='reviewed'/);
});
test("continuation notes and identifiers are validated before mutation",()=>{
 assert.match(continuation,/validUuid/);
 assert.match(continuation,/validNote/);
});
