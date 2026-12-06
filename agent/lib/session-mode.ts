import { agentModeFromAuth, type AgentMode } from "@/lib/agent-modes";
import type { DynamicContext } from "eve/tools";

/**
 * Bind on the first real model turn, not when an idle launch session is
 * prepared. Each dynamic definition has its own memo namespace; the shared
 * key and request metadata make them resolve the same session mode.
 */
/** Coder shell/sandbox access stays disabled until the Cloudflare-native
 * execution environment has a reviewed replacement. Keep other modes intact.
 */
export const CODER_SANDBOX_ENABLED = false;

export function sessionAgentMode(ctx: DynamicContext): Promise<AgentMode> {
  return ctx.memo("tflash:operating-mode:v1", () => {
    const mode = agentModeFromAuth(undefined, ctx.session.auth.current?.attributes);
    return mode === "coder" && !CODER_SANDBOX_ENABLED ? "chat" : mode;
  });
}
