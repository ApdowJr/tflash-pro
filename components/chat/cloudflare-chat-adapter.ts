"use client";

import { useCallback, useState } from "react";
import { useAgent } from "agents/react";
import { getToolApproval, useAgentChat } from "@cloudflare/ai-chat/react";
import { useAppSettings } from "@/components/settings/app-settings";
import { toTflashMessages } from "@/components/chat/cloudflare-chat-message";
import {
  projectCloudflareRunState,
  type CloudflareTurnEnd,
} from "@/components/chat/cloudflare-chat-events";

const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,200}$/;

type UseCloudflareChatAdapterOptions = {
  readonly sessionId: string;
  readonly onTurnEnd?: (event: CloudflareTurnEnd) => void;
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
  const [turnEndState, setTurnEndState] = useState<{ readonly sessionId: string; readonly event: CloudflareTurnEnd }>();
  const lastTurnEnd = turnEndState?.sessionId === sessionId ? turnEndState.event : undefined;
  const handleTurnEnd = useCallback((event: CloudflareTurnEnd) => {
    setTurnEndState({ sessionId, event });
    onTurnEnd?.(event);
  }, [onTurnEnd, sessionId]);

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
    onTurnEnd: handleTurnEnd,
  });

  const pendingApprovals = chat.messages.flatMap((message) =>
    message.parts.flatMap((part) => {
      if (!("state" in part) || part.state !== "approval-requested") return [];
      const approval = getToolApproval(part);
      if (!approval || !("toolCallId" in part) || typeof part.toolCallId !== "string") return [];
      const toolName = part.type === "dynamic-tool"
        ? part.toolName
        : part.type.startsWith("tool-") ? part.type.slice(5) : "unknown";
      return [{
        id: approval.id,
        toolCallId: part.toolCallId,
        toolName,
        input: "input" in part ? part.input : undefined,
      }];
    }),
  );

  const respondToToolApproval = useCallback(
    (id: string, approved: boolean) => chat.addToolApprovalResponse({ id, approved }),
    [chat.addToolApprovalResponse],
  );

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

  const isBusy =
    chat.isStreaming ||
    chat.isServerStreaming ||
    chat.isRecovering ||
    chat.status === "submitted" ||
    chat.status === "streaming";
  const runState = projectCloudflareRunState({
    busy: isBusy,
    recovering: chat.isRecovering,
    disconnected: Boolean(agent.connectionError),
    hasError: Boolean(chat.error),
    lastTurnEnd,
  });

  return {
    messages: toTflashMessages(chat.messages),
    pendingApprovals,
    respondToToolApproval,
    status: chat.status,
    isBusy,
    isRecovering: chat.isRecovering,
    runState,
    lastTurnEnd,
    error: chat.error,
    connectionError: agent.connectionError,
    sendText,
    stop: chat.stop,
    resumeStream: chat.resumeStream,
  };
}
