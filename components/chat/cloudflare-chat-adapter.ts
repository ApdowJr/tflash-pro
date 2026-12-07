"use client";

import { useCallback } from "react";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import { useAppSettings } from "@/components/settings/app-settings";
import { toTflashMessages } from "@/components/chat/cloudflare-chat-message";

const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,200}$/;

export type CloudflareChatTurnEnd = {
  readonly requestId: string;
  readonly messageIds?: string[];
  readonly outcome: "completed" | "error" | "aborted" | "skipped";
  readonly error?: string;
  readonly replay: boolean;
};

type UseCloudflareChatAdapterOptions = {
  readonly sessionId: string;
  readonly onTurnEnd?: (event: CloudflareChatTurnEnd) => void;
};

/**
 * Isolated client adapter for the Cloudflare ChatAgent.
 *
 * This hook is deliberately not wired into AgentChat yet. Eve's event bus,
 * interaction/approval lifecycle, and workspace projections must be migrated
 * before the production conversation UI can switch runtimes.
 */
export function useCloudflareChatAdapter({
  sessionId,
  onTurnEnd,
}: UseCloudflareChatAdapterOptions) {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error("A valid conversation session ID is required.");
  }

  const { selection } = useAppSettings();
  const agent = useAgent({
    agent: "ChatAgent",
    name: sessionId,
  });

  const chat = useAgentChat({
    agent,
    // The Worker authenticates the WebSocket and history request from the
    // same-origin session cookie; no client-supplied owner identity is sent.
    credentials: "same-origin",
    body: () => ({ selection }),
    resume: true,
    // A tab unmount must not cancel a durable server turn. Explicit Stop does.
    cancelOnClientAbort: false,
    syncMessagesToServer: true,
    onTurnEnd,
  });

  const sendText = useCallback(
    (text: string) => {
      const normalized = text.trim();
      if (!normalized) {
        throw new Error("Message text cannot be empty.");
      }
      return chat.sendMessage({ text: normalized });
    },
    [chat.sendMessage],
  );

  return {
    messages: toTflashMessages(chat.messages),
    status: chat.status,
    isBusy:
      chat.isStreaming ||
      chat.isServerStreaming ||
      chat.isRecovering ||
      chat.status === "submitted" ||
      chat.status === "streaming",
    isRecovering: chat.isRecovering,
    error: chat.error,
    connectionError: agent.connectionError,
    sendText,
    stop: chat.stop,
    resumeStream: chat.resumeStream,
  };
}
