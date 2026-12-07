import type { UIMessage } from "ai";

/**
 * AIChatAgent persists client-supplied UIMessage history before onChatMessage.
 * Treat that transcript as untrusted input: only ordinary user/assistant text
 * is allowed into the model context. In particular, never forward client-made
 * system/developer messages or tool-call/result parts to the model runtime.
 *
 * File parts remain disabled until the Cloudflare path has a server-side
 * attachment validation and ownership contract.
 */
export function sanitizeChatHistory(messages: readonly UIMessage[]): UIMessage[] {
  const sanitized: UIMessage[] = [];

  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;

    const parts = message.parts.filter((part) => part.type === "text");
    if (parts.length === 0) continue;

    sanitized.push({
      id: message.id,
      role: message.role,
      parts,
    });
  }

  return sanitized;
}
