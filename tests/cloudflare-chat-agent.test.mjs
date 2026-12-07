import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [agent, auth, worker, wrangler] = await Promise.all([
  readFile(new URL("../cloudflare/chat-agent.ts", import.meta.url), "utf8"),
  readFile(new URL("../cloudflare/agent-auth.ts", import.meta.url), "utf8"),
  readFile(new URL("../cloudflare/worker.ts", import.meta.url), "utf8"),
  readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"),
]);

test("Cloudflare chat agent persists verified identity outside client-writable state", () => {
  assert.match(agent, /extends AIChatAgent/);
  assert.match(agent, /CREATE TABLE IF NOT EXISTS tflash_chat_identity/);
  assert.match(agent, /existing\.owner_id !== ownerId/);
  assert.match(agent, /existing\.account_kind !== accountKind/);
  assert.match(agent, /SELECT owner_id,account_kind FROM tflash_chat_identity/);
});

test("chat agent uses the Workers AI binding and forwards cancellation", () => {
  assert.match(agent, /createAI\(\{ binding: this\.env\.AI \}\)/);
  assert.match(agent, /convertToModelMessages\(this\.messages\)/);
  assert.match(agent, /abortSignal: options\?\.abortSignal/);
  assert.match(agent, /toUIMessageStreamResponse\(\)/);
});

test("HTTP and WebSocket agent requests are authenticated before routing", () => {
  assert.match(auth, /onBeforeConnect:\s*\(incoming, route\) => authorize/);
  assert.match(auth, /onBeforeRequest:\s*\(incoming, route\) => authorize/);
  assert.match(auth, /vercelPrincipal\(request\.headers, auth\)/);
  assert.match(auth, /requestSupabase\(request\)/);
  assert.match(auth, /d1GetChat\(env\.DB as never/);
  assert.match(auth, /verifyChatOwnership\(/);
  assert.match(auth, /headers\.set\("x-tflash-owner-id", ownerId\)/);
});

test("custom Worker routes the agent before delegating to OpenNext", () => {
  assert.ok(worker.indexOf("routeChatAgent(request") < worker.indexOf("handler.fetch(request"));
  assert.match(worker, /export \{ ChatAgent \}/);
});

test("Wrangler declares the SQLite chat agent binding and migration", () => {
  assert.match(wrangler, /"name":\s*"ChatAgent",\s*"class_name":\s*"ChatAgent"/);
  assert.match(wrangler, /"ChatAgent":\s*\{\s*"type":\s*"durable-object",\s*"storage":\s*"sqlite"/);
  assert.match(wrangler, /"new_sqlite_classes":\s*\["ChatAgent"\]/);
});
