import test from "node:test";
import assert from "node:assert/strict";
import { register } from "tsx/esm/api";

register();
const {
  CHAT_PROTOCOL_VERSION,
  parseChatTurnRequest,
  parseChatStreamEvent,
  encodeChatSse,
  decodeChatSseData,
} = await import("../lib/cloudflare/chat-protocol.ts");

const base = {
  version: CHAT_PROTOCOL_VERSION,
  streamId: "stream_12345678",
  sessionId: "chat_123",
  sequence: 1,
};

test("chat turn requests require bounded content and an idempotency key", () => {
  const request = {
    version: CHAT_PROTOCOL_VERSION,
    sessionId: "chat_123",
    clientMessageId: "client_msg_123456",
    content: "Hello",
  };
  assert.deepEqual(parseChatTurnRequest(request), request);
  assert.throws(() => parseChatTurnRequest({ ...request, clientMessageId: "x" }));
  assert.throws(() => parseChatTurnRequest({ ...request, content: "" }));
  assert.throws(() => parseChatTurnRequest({ ...request, extra: true }));
});

test("stream protocol validates event envelopes and rejects unknown event shapes", () => {
  const event = { ...base, type: "text.delta", messageId: "assistant_123", delta: "Hello" };
  assert.deepEqual(parseChatStreamEvent(event), event);
  assert.throws(() => parseChatStreamEvent({ ...event, sequence: 0 }));
  assert.throws(() => parseChatStreamEvent({ ...event, sessionId: "../other-user" }));
  assert.throws(() => parseChatStreamEvent({ ...event, unexpected: true }));
});

test("tool approval events carry explicit approval and call identifiers", () => {
  const event = {
    ...base,
    type: "tool.approval",
    approvalId: "approval_123",
    toolCallId: "call_123",
    toolName: "web_search",
    input: { query: "example" },
  };
  assert.deepEqual(parseChatStreamEvent(event), event);
});

test("SSE encoding uses validated event names and JSON-safe data", () => {
  const event = { ...base, type: "text.delta", messageId: "assistant_123", delta: "line 1\\n\ndata: injected" };
  const frame = encodeChatSse(event);
  assert.match(frame, /^id: stream_12345678:1\\nevent: text\\.delta\\ndata: /);
  assert.equal(frame.endsWith("\\n\\n"), true);
  const data = frame.split("\\n").find((line) => line.startsWith("data: "));
  assert.ok(data);
  assert.deepEqual(decodeChatSseData(data.slice(6)), event);
  assert.throws(() => decodeChatSseData("{"));
});
