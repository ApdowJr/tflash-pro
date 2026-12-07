import type { AgentRunState } from "@/components/chat/agent-workspace";

export type CloudflareTurnOutcome = "completed" | "error" | "aborted" | "skipped";

export type CloudflareTurnEnd = {
  readonly requestId: string;
  readonly messageIds?: string[];
  readonly outcome: CloudflareTurnOutcome;
  readonly error?: string;
  readonly replay: boolean;
};

export type CloudflareRunSignals = {
  readonly busy: boolean;
  readonly recovering: boolean;
  readonly disconnected: boolean;
  readonly hasError: boolean;
  readonly lastTurnEnd?: Pick<CloudflareTurnEnd, "outcome">;
};

/**
 * Project the Cloudflare chat lifecycle onto the run-state vocabulary already
 * used by TFlash workspace panels. This is display state only: it does not
 * synthesize Eve turn IDs, interactions, approvals, or recovery markers.
 */
export function projectCloudflareRunState(
  signals: CloudflareRunSignals,
): AgentRunState {
  if (signals.recovering) return "resuming";
  if (signals.disconnected) return "interrupted";
  if (signals.busy) return "working";
  if (signals.hasError || signals.lastTurnEnd?.outcome === "error") return "failed";
  if (signals.lastTurnEnd?.outcome === "aborted") return "cancelled";
  return "idle";
}
