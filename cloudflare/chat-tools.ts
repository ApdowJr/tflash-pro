import { stepCountIs, tool, type ToolSet } from "ai";
import {
  artifactInputSchema,
  planInputSchema,
} from "@/lib/agent-workspace";

/**
 * First Cloudflare-native tool slice.
 *
 * Only deterministic, side-effect-free workspace tools are enabled here.
 * Network access, shell execution, filesystem access, credentials, and
 * permission-bearing operations stay disabled until their Eve approval and
 * ownership contracts have explicit Cloudflare equivalents.
 */
export function createChatTools(): ToolSet {
  return {
    update_plan: tool({
      description:
        "Create or update the user's multi-step task plan. Supply the complete current plan and preserve step IDs. Only one step may be in progress. This records progress; it does not execute tasks or prove completion.",
      inputSchema: planInputSchema,
      execute(input) {
        return {
          kind: "tflash-plan" as const,
          version: 1 as const,
          plan: planInputSchema.parse(input),
        };
      },
    }),
    create_artifact: tool({
      description:
        "Create a downloadable text deliverable for this conversation: Markdown, plain text, CSV, or valid JSON. Supply complete content and a simple filename. This does not run code or upload to external storage. Never include credentials or private keys.",
      inputSchema: artifactInputSchema,
      execute(input) {
        return {
          kind: "tflash-artifact" as const,
          version: 1 as const,
          artifact: artifactInputSchema.parse(input),
        };
      },
    }),
  };
}

/** Keep tool execution bounded; only the two deterministic tools above exist. */
export const CHAT_TOOL_STOP_CONDITION = stepCountIs(5);
