import type { UIMessage } from "ai";

const MAX_HISTORY_MESSAGES = 200;
const MAX_MESSAGE_ID_LENGTH = 200;
const MAX_MESSAGE_PARTS = 100;
const MAX_TEXT_PART_LENGTH = 50_000;
const MAX_TOTAL_TEXT_LENGTH = 250_000;

/**
 * AIChatAgent persists client-supplied UIMessage history before onChatMessage.
 * Treat that transcript as untrusted input: only ordinary user/assistant text
 * is allowed into the model context. In particular, never forward client-made
 * system/developer messages or tool-call/result parts to the model runtime.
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
      /[\\u0000-\\u001f\\u007f]/.test(message.id) ||
      !Array.isArray(message.parts)
    ) continue;

    const parts: Array<{ type: "text"; text: string }> = [];
    for (const candidatePart of message.parts.slice(0, MAX_MESSAGE_PARTS)) {
      if (!candidatePart || typeof candidatePart !== "object") continue;
      const part = candidatePart as { type?: unknown; text?: unknown };
      if (
        part.type !== "text" ||
        typeof part.text !== "string" ||
        part.text.length === 0 ||
        part.text.length > MAX_TEXT_PART_LENGTH ||
        totalTextLength + part.text.length > MAX_TOTAL_TEXT_LENGTH
      ) continue;

      parts.push({ type: "text", text: part.text });
      totalTextLength += part.text.length;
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
