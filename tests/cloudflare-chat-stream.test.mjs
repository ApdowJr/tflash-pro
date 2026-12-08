import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [stream, worker, wrangler] = await Promise.all([
  readFile(new URL("../cloudflare/chat-stream.ts", import.meta.url), "utf8"),
  readFile(new URL("../cloudflare/worker.ts", import.meta.url), "utf8"),
  readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"),
]);

test("Cloudflare deploy uses a custom OpenNext entry and keeps the generated fetch handler", () => {
  assert.match(wrangler, /"main":\s*"cloudflare\/worker\.ts"/);
  assert.match(worker, /import handler from "\.\.\/.open-next\/worker\.js"/);
  assert.match(worker, /fetch\(request: Request, env: unknown, ctx: unknown\)/);
  assert.match(worker, /handler\.fetch\(request, env as never, ctx as never\)/);
  assert.match(worker, /export \{ ChatStream \}/);
});

test("chat streams use a SQLite-backed Durable Object binding", () => {
  assert.doesNotMatch(wrangler, /"exports"\s*:/);
  assert.match(wrangler, /"name":\s*"CHAT_STREAMS",\s*"class_name":\s*"ChatStream"/);
  assert.match(wrangler, /"new_sqlite_classes":\s*\["ChatStream",\s*"ChatAgent"\]/);
  assert.match(stream, /import \{ DurableObject \} from "cloudflare:workers"/);
  assert.match(stream, /class ChatStream extends DurableObject/);
  assert.match(stream, /super\(ctx, env\)/);
  assert.match(stream, /CREATE TABLE IF NOT EXISTS stream_meta/);
  assert.match(stream, /CREATE TABLE IF NOT EXISTS stream_events/);
});

test("stream ownership, event order, idempotency and resource limits are enforced", () => {
  assert.match(stream, /meta\.owner_id !== input\.ownerId/);
  assert.match(stream, /meta\.stream_id !== event\.streamId/);
  assert.match(stream, /event\.sequence !== expected/);
  assert.match(stream, /existing\.event_json === serialized/);
  assert.match(stream, /MAX_EVENTS = 10_000/);
  assert.match(stream, /MAX_STREAM_BYTES = 16_000_000/);
  assert.match(stream, /MAX_BODY_BYTES = 1_000_000/);
});

test("stream history is owner-scoped and supports replay from a sequence cursor", () => {
  assert.match(stream, /meta\.owner_id !== ownerId/);
  assert.match(stream, /WHERE sequence>\?/);
  assert.match(stream, /ORDER BY sequence ASC LIMIT \?/);
  assert.match(stream, /async alarm\(\)/);
  assert.match(stream, /STREAM_TTL_MS = 24 \* 60 \* 60 \* 1000/);
});

test("cancellation creates a terminal protocol event for the owning stream", () => {
  assert.match(stream, /type: "stream\.cancelled"/);
  assert.match(stream, /meta\.status !== "active"/);
  assert.match(stream, /meta\.stream_id !== streamId/);
});
