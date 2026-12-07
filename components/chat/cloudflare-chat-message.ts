import type { UIMessage } from "ai";
import type { EveMessage } from "eve/react";

type UnknownRecord = Record<string, unknown>;

const CLOUDFLARE_TOOL_NAMES = new Set(["update_plan", "create_artifact"]);
const TOOL_STATES = new Set([
  "input-streaming",
  "input-available",
  "output-available",
  "output-error",
  "output-denied",
]);

function record(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : undefined;
}

/**
 * Project Cloudflare AI SDK messages into the existing TFlash message renderer.
 *
 * Only plain text and the two explicitly enabled, side-effect-free workspace
 * tools are projected. Approval, file, source, reasoning and unknown tool
 * parts are intentionally omitted: they do not have a reviewed Cloudflare
 * equivalent and must not be presented as supported Eve interactions.
 */
export function toTflashMessage(message: UIMessage): EveMessage | undefined {
  if (message.role !== "user" && message.role !== "assistant") return undefined;

  const parts: unknown[] = [];
  for (const candidate of message.parts) {
    const part = record(candidate);
    if (!part) continue;

    if (part.type === "text" && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
      continue;
    }

    if (typeof part.type !== "string") continue;
    const toolName = part.type === "dynamic-tool"
      ? part.toolName
      : part.type.startsWith("tool-") ? part.type.slice(5) : undefined;
    if (typeof toolName !== "string" || !CLOUDFLARE_TOOL_NAMES.has(toolName)) continue;
    if (typeof part.toolCallId !== "string" || part.toolCallId.length === 0) continue;
    if (typeof part.state !== "string" || !TOOL_STATES.has(part.state)) continue;

    parts.push({
      type: "dynamic-tool",
      toolCallId: part.toolCallId,
      toolName,
      state: part.state,
      ...(part.input !== undefined ? { input: part.input } : {}),
      ...(part.output !== undefined ? { output: part.output } : {}),
      ...(typeof part.errorText === "string" ? { errorText: part.errorText } : {}),
    });
  }

  return {
    id: message.id,
    role: message.role,
    parts,
  } as unknown as EveMessage;
}

export function toTflashMessages(messages: readonly UIMessage[]): EveMessage[] {
  return messages.flatMap((message) => {
    const projected = toTflashMessage(message);
    return projected ? [projected] : [];
  });
}
