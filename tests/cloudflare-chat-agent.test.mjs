import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [agent, history, approval, tools, auth, worker, wrangler, workflow] = await Promise.all([
  readFile(new URL("../cloudflare/chat-agent.ts", import.meta.url), "utf8"),
  readFile(new URL("../cloudflare/chat-history.ts", import.meta.url), "utf8"),
  readFile(new URL("../cloudflare/chat-approval.ts", import.meta.url), "utf8"),
  readFile(new URL("../cloudflare/chat-tools.ts", import.meta.url), "utf8"),
  readFile(new URL("../cloudflare/agent-auth.ts", import.meta.url), "utf8"),
  readFile(new URL("../cloudflare/worker.ts", import.meta.url), "utf8"),
  readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"),
  readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
]);

test("Cloudflare chat agent persists verified identity outside client-writable state", () => {
  assert.match(agent, /extends AIChatAgent/);
  assert.match(agent, /CREATE TABLE IF NOT EXISTS tflash_chat_identity/);
  assert.match(agent, /existing\.owner_id !== ownerId/);
  assert.match(agent, /existing\.account_kind !== accountKind/);
  assert.match(agent, /SELECT owner_id,d1_owner_id,account_kind FROM tflash_chat_identity/);
});

test("chat agent uses the Workers AI binding, sanitizes history, and forwards cancellation", () => {
  assert.match(agent, /createAI\(\{ binding: this\.env\.AI \}\)/);
  assert.match(agent, /sanitizeChatHistory\(this\.messages\)/);
  assert.match(agent, /abortSignal: options\?\.abortSignal/);
  assert.match(agent, /toUIMessageStreamResponse\(\)/);
});

test("untrusted client history keeps only text and HMAC-signed approval parts", () => {
  assert.match(history, /message\.role !== "user" && message\.role !== "assistant"/);
  assert.match(history, /function safeApprovalPart/);
  assert.match(history, /approval\.signature/);
  assert.match(history, /canonicalizeApprovalInput\(part\.input\)/);
  assert.match(history, /Tool parts are never accepted from user messages/);
  assert.match(history, /HMAC-signed approval request\/response parts/);
  assert.match(history, /typeof part\.text === "string"/);
  assert.match(history, /Array\.isArray\(messages\)/);
  assert.match(history, /Array\.isArray\(message\.parts\)/);
  assert.match(history, /MAX_HISTORY_MESSAGES = 200/);
  assert.match(history, /MAX_MESSAGE_PARTS = 100/);
  assert.match(history, /MAX_TEXT_PART_LENGTH = 50_000/);
  assert.match(history, /MAX_TOTAL_TEXT_LENGTH = 250_000/);
  assert.match(history, /MAX_MESSAGE_ID_LENGTH = 200/);
  assert.ok(history.includes(String.raw`/[\x00-\x1f\x7f]/`));
  assert.match(agent, /convertToModelMessages\(sanitizeChatHistory\(this\.messages\)\)/);
  assert.match(agent, /getChatApprovalSecret\(approvalSql\)/);
  assert.match(agent, /createChatToolApproval\(approvalSql, approvalIdentity\)/);
  assert.match(agent, /guardChatTools\(createChatTools\(\), approvalSql, approvalIdentity\)/);
  assert.match(agent, /experimental_toolApprovalSecret: approvalSecret/);
});

test("HTTP and WebSocket agent requests are authenticated before routing", () => {
  assert.match(auth, /onBeforeConnect:\s*\(incoming, route\) => authorize/);
  assert.match(auth, /onBeforeRequest:\s*\(incoming, route\) => authorize/);
  assert.match(auth, /vercelPrincipal\(request\.headers, auth\)/);
  assert.match(auth, /requestSupabase\(request\)/);
  assert.match(auth, /d1GetChat\(env\.DB as never/);
  assert.match(auth, /d1GetChat\(env\.DB as never/);
  assert.match(auth, /headers\.set\("x-tflash-owner-id", ownerId\)/);
});

test("custom Worker routes the agent before delegating to OpenNext", () => {
  assert.ok(worker.indexOf("routeChatAgent(request") < worker.indexOf("handler.fetch(request"));
  assert.match(worker, /export \{ ChatAgent \}/);
});

test("Wrangler declares the SQLite chat agent binding and migration", () => {
  assert.match(wrangler, /"name":\s*"ChatAgent",\s*"class_name":\s*"ChatAgent"/);
  assert.match(wrangler, /"new_sqlite_classes":\s*\["ChatStream",\s*"ChatAgent"\]/);
});

test("Vercel AI Gateway requires a server-side key on Cloudflare and never falls back silently", () => {
  assert.match(agent, /AI_GATEWAY_API_KEY\?\.trim\(\)/);
  assert.match(agent, /Vercel AI Gateway is not configured/);
  assert.match(agent, /https:\/\/ai-gateway\.vercel\.sh\/v1/);
  assert.match(agent, /redirect: "error"/);
  assert.match(agent, /ai\.languageModel\(selection\.modelId\)/);
});

test("CI generates Cloudflare binding types before TypeScript checks", () => {
  assert.match(workflow, /name: Generate Cloudflare Worker types\s+run: corepack pnpm cf-typegen/);
  assert.ok(workflow.indexOf("Generate Cloudflare Worker types") < workflow.indexOf("name: Typecheck"));
});

test("chat authentication never accepts a long-lived owner proof from URL parameters", () => {
  assert.doesNotMatch(auth, /searchParams\.get\(["']ownerProof["']\)/);
  assert.doesNotMatch(auth, /OWNER_PROOF_HEADER/);
  assert.match(auth, /d1GetChat\(env\.DB as never/);
  assert.match(auth, /d1GetChat\(env\.DB as never, \{ id: d1OwnerId, sessionId: route\.name \}\)/);
  assert.match(auth, /if \(!chat\) return reject\(404\)/);
  assert.doesNotMatch(auth, /verifyChatOwnership|owner_proof|OWNER_PROOF_HEADER/);
});

test("Cloudflare agent exposes only deterministic plan and artifact tools", () => {
  assert.ok(agent.includes("const tools = guardChatTools(createChatTools()"));
  assert.ok(agent.includes("tools,\n      toolApproval,\n      experimental_toolApprovalSecret: approvalSecret"));
  assert.ok(agent.includes("stopWhen: CHAT_TOOL_STOP_CONDITION"));
  assert.ok(tools.includes("update_plan: tool("));
  assert.ok(tools.includes("create_artifact: tool("));
  assert.ok(tools.includes("inputSchema: planInputSchema"));
  assert.ok(tools.includes("inputSchema: artifactInputSchema"));
  assert.ok(tools.includes("stepCountIs(5)"));
  assert.doesNotMatch(tools, /fetch\(|process\.env|spawn\(|exec\(/);
  assert.ok(tools.includes("Network access, shell execution, filesystem access"));
});


test("Cloudflare identity keeps the Vercel principal separate from its D1 owner key", () => {
  assert.match(auth, /d1OwnerId = vercel\.authUserId/);
  assert.match(auth, /d1OwnerId = data\.user\.id/);
  assert.match(auth, /headers\.set\("x-tflash-d1-owner-id", d1OwnerId\)/);
  assert.match(agent, /x-tflash-d1-owner-id/);
  assert.match(agent, /PRAGMA table_info\(tflash_chat_identity\)/);
  assert.match(agent, /ALTER TABLE tflash_chat_identity ADD COLUMN d1_owner_id TEXT/);
  assert.match(agent, /existing\.d1_owner_id !== d1OwnerId/);
  assert.match(agent, /!identity \|\| !identity\.d1_owner_id/);
});


test("Cloudflare approval records are signed, scoped, expiring, and consumed once", () => {
  assert.match(approval, /tflash_chat_approval_secret/);
  assert.match(approval, /crypto\.getRandomValues\(new Uint8Array\(32\)\)/);
  assert.match(approval, /tflash_chat_approval_epoch/);
  assert.match(approval, /tflash_chat_tool_approvals/);
  assert.match(approval, /APPROVAL_TTL_MS = 24 \* 60 \* 60 \* 1_000/);
  assert.match(approval, /hasMatchingApprovedResponse/);
  assert.match(approval, /typeof item\.signature === "string"/);
  assert.match(approval, /state='approved'/);
  assert.match(approval, /state='consumed'/);
  assert.match(approval, /RETURNING tool_call_id/);
  assert.match(approval, /SAFE_WITHOUT_APPROVAL = new Set\(\["update_plan", "create_artifact"\]\)/);
  assert.match(approval, /Tool approval is missing, expired, revoked, or already used/);
  assert.match(approval, /revokeChatApprovals/);
});
