import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { register } from "tsx/esm/api";

register();

const {
  canonicalizeApprovalInput,
  chatToolResourceScope,
  createChatToolApproval,
  getChatApprovalSecret,
  guardChatTools,
  revokeChatApprovals,
} = await import("../cloudflare/chat-approval.ts");

function makeSql() {
  const db = new DatabaseSync(":memory:");
  return {
    db,
    exec(query, ...bindings) {
      const statement = db.prepare(query);
      const trimmed = query.trimStart().toUpperCase();
      const rows = trimmed.startsWith("SELECT") || trimmed.includes(" RETURNING ")
        ? statement.all(...bindings)
        : (statement.run(...bindings), []);
      return { toArray: () => rows };
    },
  };
}

function approvedMessages(toolCallId, toolName, input, approvalId = "approval-1") {
  return [
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId, toolName, input },
        {
          type: "tool-approval-request",
          approvalId,
          toolCallId,
          signature: "signed-approval-signature",
        },
      ],
    },
    {
      role: "tool",
      content: [{ type: "tool-approval-response", approvalId, approved: true }],
    },
  ];
}

const identity = {
  ownerId: "owner-123",
  ownerKind: "vercel",
  sessionId: "chat-do-123",
};

test("approval input canonicalization is stable and rejects non-JSON values", () => {
  assert.equal(
    canonicalizeApprovalInput({ z: 1, nested: { b: true, a: "x" } }),
    canonicalizeApprovalInput({ nested: { a: "x", b: true }, z: 1 }),
  );
  assert.throws(() => canonicalizeApprovalInput({ value: undefined }), /JSON data/);
  assert.throws(() => canonicalizeApprovalInput("x".repeat(70_000)), /too large/);
});

test("web retrieval approvals are bound to a normalized HTTPS origin", () => {
  assert.equal(
    chatToolResourceScope("web_fetch", { url: "https://Example.com:443/a?b=1" }),
    "https-origin:https://example.com",
  );
  assert.equal(
    chatToolResourceScope("web_fetch", { url: "https://example.com./a" }),
    "https-origin:https://example.com",
  );
  assert.equal(
    chatToolResourceScope("web_fetch", { url: "https://example.com/other" }),
    "https-origin:https://example.com",
  );
  assert.equal(
    chatToolResourceScope("web_fetch", { url: "https://other.example/" }),
    "https-origin:https://other.example",
  );
  assert.equal(chatToolResourceScope("publish_content", {}), "tool:publish_content");
  assert.throws(() => chatToolResourceScope("web_fetch", { url: "http://example.com" }), /HTTPS/);
  assert.throws(() => chatToolResourceScope("web_fetch", { url: "https://user:pass@example.com/" }), /HTTPS/);
  assert.throws(() => chatToolResourceScope("web_fetch", { url: "https://example.com:8443/" }), /default port/);
  assert.throws(() => chatToolResourceScope("web_fetch", { url: "https://localhost/" }), /local or IP-literal/);
  assert.throws(() => chatToolResourceScope("web_fetch", { url: "https://127.0.0.1/" }), /local or IP-literal/);
  assert.throws(() => chatToolResourceScope("web_fetch", { url: "https://[::1]/" }), /local or IP-literal/);
});

test("per-DO approval secret is random, persisted, and stable across reads", () => {
  const sql = makeSql();
  const first = getChatApprovalSecret(sql);
  const second = getChatApprovalSecret(sql);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(second, first);

  const other = makeSql();
  assert.notEqual(getChatApprovalSecret(other), first);
  sql.db.close();
  other.db.close();
});

test("approval is bound to owner, session, tool call, tool name, scope, and exact input", async () => {
  const sql = makeSql();
  const policy = createChatToolApproval(sql, identity);
  const input = { url: "https://example.com/report", format: "markdown" };
  const call = { toolCallId: "call-1", toolName: "web_fetch", input };

  let executions = 0;
  const tools = guardChatTools({
    web_fetch: {
      execute: async (receivedInput) => {
        executions += 1;
        return { ok: true, receivedInput };
      },
    },
  }, sql, identity);

  await assert.rejects(
    tools.web_fetch.execute(input, { toolCallId: call.toolCallId }),
    /missing, expired, revoked, or already used/,
  );

  const requested = await policy({ toolCall: call, messages: [] });
  assert.equal(requested.type, "user-approval");

  const messages = approvedMessages(call.toolCallId, call.toolName, input);
  assert.equal(await policy({ toolCall: call, messages }), "approved");

  const result = await tools.web_fetch.execute(input, { toolCallId: call.toolCallId });
  assert.equal(result.ok, true);
  assert.equal(executions, 1);
  await assert.rejects(
    tools.web_fetch.execute(input, { toolCallId: call.toolCallId }),
    /missing, expired, revoked, or already used/,
  );
  assert.equal(executions, 1);
  sql.db.close();
});

test("approval cannot be replayed by another owner or with altered tool input", async () => {
  const sql = makeSql();
  const policy = createChatToolApproval(sql, identity);
  const input = { destination: "https://example.com" };
  const call = { toolCallId: "call-2", toolName: "external_request", input };
  assert.equal((await policy({ toolCall: call, messages: [] })).type, "user-approval");

  const messages = approvedMessages(call.toolCallId, call.toolName, input);
  const otherOwner = createChatToolApproval(sql, { ...identity, ownerId: "owner-456" });
  assert.equal(
    (await otherOwner({ toolCall: call, messages })).type,
    "denied",
  );

  const changedInput = { destination: "https://attacker.example" };
  assert.equal(
    (await policy({
      toolCall: { ...call, input: changedInput },
      messages: approvedMessages(call.toolCallId, call.toolName, changedInput),
    })).type,
    "denied",
  );
  sql.db.close();
});

test("revoking the session epoch invalidates a pending approval", async () => {
  const sql = makeSql();
  const policy = createChatToolApproval(sql, identity);
  const input = { action: "publish" };
  const call = { toolCallId: "call-3", toolName: "publish_content", input };
  assert.equal((await policy({ toolCall: call, messages: [] })).type, "user-approval");

  revokeChatApprovals(sql);
  assert.equal(
    (await policy({
      toolCall: call,
      messages: approvedMessages(call.toolCallId, call.toolName, input),
    })).type,
    "denied",
  );
  sql.db.close();
});

test("only explicitly safe plan and artifact tools bypass approval", async () => {
  const sql = makeSql();
  const policy = createChatToolApproval(sql, identity);
  assert.equal(
    await policy({
      toolCall: { toolCallId: "call-safe-1", toolName: "update_plan", input: {} },
      messages: [],
    }),
    "not-applicable",
  );
  assert.equal(
    await policy({
      toolCall: { toolCallId: "call-safe-2", toolName: "create_artifact", input: {} },
      messages: [],
    }),
    "not-applicable",
  );
  assert.equal(
    (await policy({
      toolCall: { toolCallId: "call-unsafe", toolName: "delete_resource", input: {} },
      messages: [],
    })).type,
    "user-approval",
  );
  sql.db.close();
});


test("expired approval tombstones prevent a signed call ID from being rebound", async () => {
  const sql = makeSql();
  const policy = createChatToolApproval(sql, identity);
  const call = {
    toolCallId: "call-expiring",
    toolName: "publish_content",
    input: { target: "production" },
  };
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    assert.equal((await policy({ toolCall: call, messages: [] })).type, "user-approval");
    const messages = approvedMessages(call.toolCallId, call.toolName, call.input);
    assert.equal(await policy({ toolCall: call, messages }), "approved");

    now += 24 * 60 * 60 * 1_000 + 1;
    assert.equal(
      (await policy({ toolCall: call, messages })).type,
      "denied",
    );
    assert.equal(
      (await policy({ toolCall: call, messages: [] })).type,
      "denied",
    );
  } finally {
    Date.now = originalNow;
    sql.db.close();
  }
});
