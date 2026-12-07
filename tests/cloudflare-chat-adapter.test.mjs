import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [adapter, messageMapper, productionChat, lifecycle, approvalPanel] = await Promise.all([
  readFile(new URL("../components/chat/cloudflare-chat-adapter.ts", import.meta.url), "utf8"),
  readFile(new URL("../components/chat/cloudflare-chat-message.ts", import.meta.url), "utf8"),
  readFile(new URL("../components/chat/agent-chat.tsx", import.meta.url), "utf8"),
  readFile(new URL("../components/chat/cloudflare-chat-events.ts", import.meta.url), "utf8"),
  readFile(new URL("../components/chat/cloudflare-approval-panel.tsx", import.meta.url), "utf8"),
]);

test("Cloudflare adapter binds one authenticated ChatAgent instance to the conversation ID", () => {
  assert.match(adapter, /agent:\s*"ChatAgent"/);
  assert.match(adapter, /name:\s*sessionId/);
  assert.match(adapter, /SESSION_ID_PATTERN\.test\(sessionId\)/);
  assert.match(adapter, /credentials:\s*"same-origin"/);
  assert.doesNotMatch(adapter, /OWNER_PROOF_HEADER|x-tflash-owner-id|x-tflash-account-kind/);
});

test("Cloudflare adapter sends the current provider selection as request data", () => {
  assert.match(adapter, /const \{ selection \} = useAppSettings\(\)/);
  assert.match(adapter, /body:\s*\(\) => \(\{ selection \}\)/);
  assert.doesNotMatch(adapter, /selectionToHeaders|HEADER_TOKEN/);
});

test("Cloudflare adapter preserves durable stream recovery and explicit cancellation semantics", () => {
  assert.match(adapter, /resume:\s*true/);
  assert.match(adapter, /cancelOnClientAbort:\s*false/);
  assert.match(adapter, /sendText/);
  assert.match(adapter, /chat\.stop/);
  assert.match(adapter, /chat\.resumeStream/);
  assert.match(adapter, /chat\.isRecovering/);
  assert.match(adapter, /onTurnEnd:\s*handleTurnEnd/);
});

test("Cloudflare adapter does not bypass the unported Eve approval and interaction system", () => {
  assert.match(adapter, /getToolApproval/);
  assert.match(adapter, /chat\.addToolApprovalResponse\(\{ id, approved \}\)/);
  assert.match(adapter, /pendingApprovals/);
  assert.doesNotMatch(adapter, /clearHistory|setMessages/);
  assert.match(adapter, /not wired into AgentChat yet/);
  assert.match(productionChat, /useEveAgent/);
  assert.doesNotMatch(productionChat, /useCloudflareChatAdapter/);
});

test("Cloudflare UI messages are projected through the existing TFlash renderer contract", () => {
  assert.match(adapter, /messages:\s*toTflashMessages\(chat\.messages\)/);
  assert.match(messageMapper, /part\.type === "text"/);
  assert.match(messageMapper, /CLOUDFLARE_TOOL_NAMES = new Set\(\["update_plan", "create_artifact"\]\)/);
  assert.match(messageMapper, /part\.type === "dynamic-tool"/);
  assert.match(messageMapper, /part\.type\.startsWith\("tool-"\)/);
  assert.match(messageMapper, /TOOL_STATES/);
  assert.match(messageMapper, /message\.role !== "user" && message\.role !== "assistant"/);
  assert.doesNotMatch(messageMapper, /"approval-requested"|"approval-responded"|type: "file"|type: "reasoning"/);
});

test("Cloudflare message projection does not advertise Eve approval or workspace parity", () => {
  assert.match(messageMapper, /Approval, file, source, reasoning and unknown tool/);
  assert.match(messageMapper, /parts are intentionally omitted/);
  assert.match(adapter, /not wired into AgentChat yet/);
  assert.match(productionChat, /useEveAgent/);
  assert.doesNotMatch(productionChat, /useCloudflareChatAdapter/);
});

test("Cloudflare lifecycle projection maps recovery, disconnect, busy, error and cancellation states", () => {
  assert.match(adapter, /projectCloudflareRunState\(/);
  assert.match(adapter, /setTurnEndState\(\{ sessionId, event \}\)/);
  assert.match(adapter, /turnEndState\?\.sessionId === sessionId/);
  assert.match(lifecycle, /if \(signals\.recovering\) return "resuming"/);
  assert.match(lifecycle, /if \(signals\.disconnected\) return "interrupted"/);
  assert.match(lifecycle, /if \(signals\.busy\) return "working"/);
  assert.match(lifecycle, /signals\.lastTurnEnd\?\.outcome === "error"/);
  assert.match(lifecycle, /signals\.lastTurnEnd\?\.outcome === "aborted"/);
  assert.doesNotMatch(lifecycle, /approval-requested|addToolApprovalResponse|interactionId:|turnId:/);
});


test("Cloudflare approval responses are explicit and limited to server-issued pending approvals", () => {
  assert.match(adapter, /part\.state !== "approval-requested"/);
  assert.match(adapter, /const approval = getToolApproval\(part\)/);
  assert.match(adapter, /respondToToolApproval/);
  assert.match(adapter, /chat\.addToolApprovalResponse\(\{ id, approved \}\)/);
  assert.match(adapter, /not wired into AgentChat yet/);
  // The legacy Eve workspace already has a separate pendingApprovals count;\n  // assert that the Cloudflare approval transport itself is not mounted.\n  assert.doesNotMatch(productionChat, /useCloudflareChatAdapter|respondToToolApproval/);
});


test("isolated Cloudflare approval panel requires explicit user decisions and redacts sensitive inputs", () => {
  assert.match(approvalPanel, /Approval required/);
  assert.match(approvalPanel, /Requested tool:/);
  assert.match(approvalPanel, /View sanitized action details/);
  assert.match(approvalPanel, /onRespond\(approval\.id, false\)/);
  assert.match(approvalPanel, /onRespond\(approval\.id, true\)/);
  assert.match(approvalPanel, /SENSITIVE_KEY/);
  assert.match(approvalPanel, /\[redacted\]/);
  assert.match(approvalPanel, /MAX_PREVIEW_LENGTH = 4_000/);
  assert.match(approvalPanel, /pendingRef\.current\.has\(approvalId\)/);
  assert.match(approvalPanel, /role="alert"/);
  assert.match(approvalPanel, /not mounted in AgentChat/);
  assert.doesNotMatch(productionChat, /CloudflareApprovalPanel/);
});
