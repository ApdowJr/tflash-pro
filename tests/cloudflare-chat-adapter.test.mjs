import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [adapter, productionChat] = await Promise.all([
  readFile(new URL("../components/chat/cloudflare-chat-adapter.ts", import.meta.url), "utf8"),
  readFile(new URL("../components/chat/agent-chat.tsx", import.meta.url), "utf8"),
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
  assert.match(adapter, /onTurnEnd/);
});

test("Cloudflare adapter does not bypass the unported Eve approval and interaction system", () => {
  assert.doesNotMatch(adapter, /addToolApprovalResponse|clearHistory|setMessages/);
  assert.match(adapter, /not wired into AgentChat yet/);
  assert.match(productionChat, /useEveAgent/);
  assert.doesNotMatch(productionChat, /useCloudflareChatAdapter/);
});
