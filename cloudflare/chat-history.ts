import type { UIMessage } from "ai";
import { canonicalizeApprovalInput } from "@/cloudflare/chat-approval";

const MAX_HISTORY_MESSAGES = 200;
const MAX_MESSAGE_ID_LENGTH = 200;
const MAX_MESSAGE_PARTS = 100;
const MAX_TEXT_PART_LENGTH = 50_000;
const MAX_TOTAL_TEXT_LENGTH = 250_000;
const MAX_APPROVAL_ID_LENGTH = 200;
const MAX_APPROVAL_SIGNATURE_LENGTH = 512;

type SafeTextPart = { type: "text"; text: string };
type SafeApprovalPart = {
  type: string;
  toolCallId: string;
  state: "approval-requested" | "approval-responded";
  input: unknown;
  approval: {
    id: string;
    signature: string;
    approved?: boolean;
    requestReason?: string;
    reason?: string;
    isAutomatic?: boolean;
  };
};

function safeApprovalPart(value: unknown): SafeApprovalPart | undefined {
  if (!value || typeof value !== "object") return undefined;
  const part = value as Record<string, unknown>;
  const approval = part.approval && typeof part.approval === "object"
    ? part.approval as Record<string, unknown>
    : undefined;

  if (
    typeof part.type !== "string" ||
    (part.type !== "dynamic-tool" && !/^tool-[a-zA-Z0-9_-]{1,128}$/.test(part.type)) ||
    (part.state !== "approval-requested" && part.state !== "approval-responded") ||
    typeof part.toolCallId !== "string" ||
    part.toolCallId.length < 1 ||
    part.toolCallId.length > MAX_APPROVAL_ID_LENGTH ||
    /[\x00-\x1f\x7f]/.test(part.toolCallId) ||
    !approval ||
    typeof approval.id !== "string" ||
    approval.id.length < 1 ||
    approval.id.length > MAX_APPROVAL_ID_LENGTH ||
    /[\x00-\x1f\x7f]/.test(approval.id) ||
    typeof approval.signature !== "string" ||
    approval.signature.length < 20 ||
    approval.signature.length > MAX_APPROVAL_SIGNATURE_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(approval.signature)
  ) return undefined;

  if (part.state === "approval-responded" && typeof approval.approved !== "boolean") {
    return undefined;
  }
  if (part.state === "approval-requested" && approval.approved !== undefined) {
    return undefined;
  }

  try {
    // Bounds and validates the exact JSON input that the AI SDK HMAC verifies.
    canonicalizeApprovalInput(part.input);
  } catch {
    return undefined;
  }

  return {
    type: part.type,
    toolCallId: part.toolCallId,
    state: part.state,
    input: part.input,
    approval: {
      id: approval.id,
      signature: approval.signature,
      ...(typeof approval.approved === "boolean" ? { approved: approval.approved } : {}),
      ...(typeof approval.requestReason === "string" ? { requestReason: approval.requestReason.slice(0, 500) } : {}),
      ...(typeof approval.reason === "string" ? { reason: approval.reason.slice(0, 500) } : {}),
      ...(typeof approval.isAutomatic === "boolean" ? { isAutomatic: approval.isAutomatic } : {}),
    },
  };
}

/**
 * AIChatAgent persists client-supplied UIMessage history before onChatMessage.
 * Treat that transcript as untrusted input: only ordinary user/assistant text
 * and signed approval parts are allowed into model context. AI SDK verifies
 * approval HMACs against a per-DO secret; the DO ledger then enforces one-time
 * execution. All other client-supplied tool calls/results are discarded.
 *
 * File parts remain disabled until the Cloudflare path has a server-side
 * attachment validation and ownership contract. Runtime guards and explicit
 * size limits also protect the model boundary if persisted JSON is malformed.
 */
export function sanitizeChatHistory(messages: readonly UIMessage[]): UIMessage[] {
  if (!Array.isArray(messages)) return [];

  const sanitized: UIMessage[] = [];
  let totalTextLength = 0;

  // Prefer the newest context if a malformed or oversized transcript exceeds
  // the budget, then restore chronological order for the model.
  for (const candidate of messages.slice(-MAX_HISTORY_MESSAGES).reverse()) {
    if (!candidate || typeof candidate !== "object") continue;

    const message = candidate as unknown as {
      id?: unknown;
      role?: unknown;
      parts?: unknown;
    };
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (
      typeof message.id !== "string" ||
      message.id.length < 1 ||
      message.id.length > MAX_MESSAGE_ID_LENGTH ||
      /[\x00-\x1f\x7f]/.test(message.id) ||
      !Array.isArray(message.parts)
    ) continue;

    const parts: Array<SafeTextPart | SafeApprovalPart> = [];
    for (const candidatePart of message.parts.slice(0, MAX_MESSAGE_PARTS)) {
      if (!candidatePart || typeof candidatePart !== "object") continue;
      const part = candidatePart as { type?: unknown; text?: unknown };
      if (
        part.type === "text" &&
        typeof part.text === "string" &&
        part.text.length > 0 &&
        part.text.length <= MAX_TEXT_PART_LENGTH &&
        totalTextLength + part.text.length <= MAX_TOTAL_TEXT_LENGTH
      ) {
        parts.push({ type: "text", text: part.text });
        totalTextLength += part.text.length;
        continue;
      }

      // Tool parts are never accepted from user messages. For assistant
      // messages, preserve only HMAC-signed approval request/response parts.
      if (message.role === "assistant") {
        const approvalPart = safeApprovalPart(candidatePart);
        if (approvalPart) parts.push(approvalPart);
      }
    }

    if (parts.length > 0) {
      sanitized.push({
        id: message.id,
        role: message.role,
        parts: parts as UIMessage["parts"],
      });
    }
    if (totalTextLength >= MAX_TOTAL_TEXT_LENGTH) break;
  }

  return sanitized.reverse();
}
