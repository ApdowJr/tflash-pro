import { z } from "zod";

export const CHAT_PROTOCOL_VERSION = 1 as const;
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/);
const boundedText = z.string().max(1_000_000);

export const chatTurnRequestSchema = z.object({
  version: z.literal(CHAT_PROTOCOL_VERSION),
  sessionId: identifier,
  clientMessageId: z.string().regex(/^[a-zA-Z0-9_-]{8,200}$/),
  content: boundedText.min(1),
}).strict();

const eventBase = {
  version: z.literal(CHAT_PROTOCOL_VERSION),
  streamId: z.string().regex(/^[a-zA-Z0-9_-]{8,200}$/),
  sessionId: identifier,
  sequence: z.number().int().safe().positive(),
};

export const chatStreamEventSchema = z.discriminatedUnion("type", [
  z.object({ ...eventBase, type: z.literal("stream.started"), assistantMessageId: identifier }).strict(),
  z.object({ ...eventBase, type: z.literal("message.started"), messageId: identifier, role: z.literal("assistant") }).strict(),
  z.object({ ...eventBase, type: z.literal("text.delta"), messageId: identifier, delta: z.string().min(1).max(32_000) }).strict(),
  z.object({ ...eventBase, type: z.literal("tool.started"), toolCallId: identifier, toolName: z.string().min(1).max(120) }).strict(),
  z.object({ ...eventBase, type: z.literal("tool.input"), toolCallId: identifier, input: z.unknown() }).strict(),
  z.object({ ...eventBase, type: z.literal("tool.approval"), approvalId: identifier, toolCallId: identifier, toolName: z.string().min(1).max(120), input: z.unknown() }).strict(),
  z.object({ ...eventBase, type: z.literal("tool.completed"), toolCallId: identifier, output: z.unknown() }).strict(),
  z.object({ ...eventBase, type: z.literal("message.completed"), messageId: identifier, finishReason: z.enum(["stop", "tool-calls", "length", "other"]) }).strict(),
  z.object({ ...eventBase, type: z.literal("stream.completed"), assistantMessageId: identifier }).strict(),
  z.object({ ...eventBase, type: z.literal("stream.error"), code: z.string().min(1).max(80), message: z.string().min(1).max(500), retryable: z.boolean() }).strict(),
  z.object({ ...eventBase, type: z.literal("stream.cancelled") }).strict(),
]);

export type ChatTurnRequest = z.infer<typeof chatTurnRequestSchema>;
export type ChatStreamEvent = z.infer<typeof chatStreamEventSchema>;

export function parseChatTurnRequest(value: unknown): ChatTurnRequest {
  return chatTurnRequestSchema.parse(value);
}

export function parseChatStreamEvent(value: unknown): ChatStreamEvent {
  return chatStreamEventSchema.parse(value);
}

/** Encode one validated event as an SSE frame. JSON encoding prevents data-line injection. */
export function encodeChatSse(value: ChatStreamEvent): string {
  const event = parseChatStreamEvent(value);
  const data = JSON.stringify(event);
  if (data.length > 1_000_000) throw new TypeError("Chat event is too large.");
  return `id: ${event.streamId}:${event.sequence}\nevent: ${event.type}\ndata: ${data}\n\n`;
}

/** Parse the JSON data field of a received frame; callers validate event ordering separately. */
export function decodeChatSseData(data: string): ChatStreamEvent {
  if (typeof data !== "string" || data.length > 1_000_000) throw new TypeError("Invalid chat event data.");
  let value: unknown;
  try { value = JSON.parse(data); } catch { throw new TypeError("Invalid chat event data."); }
  return parseChatStreamEvent(value);
}
