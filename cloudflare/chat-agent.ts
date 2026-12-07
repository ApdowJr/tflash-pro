import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { createAI } from "agents/models/ai-sdk";
import {
  convertToModelMessages,
  streamText,
  type GenerateTextOnFinishCallback,
  type LanguageModel,
  type ToolSet,
} from "ai";
import { resolveLanguageModel } from "@/lib/providers/runtime";
import { sanitizeSelection, type RawSelection } from "@/lib/providers/selection";

type ChatAgentState = {
  readonly ownerId: string;
  readonly accountKind: "supabase" | "vercel";
};

type ChatIdentityRow = {
  owner_id: string;
  account_kind: "supabase" | "vercel";
};

type ChatAgentEnv = Cloudflare.Env & {
  AI: Parameters<typeof createAI>[0]["binding"];
};

/**
 * Cloudflare-native chat runtime, introduced alongside Eve during migration.
 *
 * The Worker authenticates every HTTP/WebSocket request and injects the
 * verified identity headers. The DO persists that identity independently of
 * client-writable Agent state, so browser state frames cannot change ownership.
 */
export class ChatAgent extends AIChatAgent<ChatAgentEnv, ChatAgentState> {
  maxPersistedMessages = 200;
  messageConcurrency = "queue" as const;

  async onConnect(
    _connection: Parameters<AIChatAgent<ChatAgentEnv, ChatAgentState>["onConnect"]>[0],
    context: Parameters<AIChatAgent<ChatAgentEnv, ChatAgentState>["onConnect"]>[1],
  ): Promise<void> {
    const ownerId = context.request.headers.get("x-tflash-owner-id");
    const accountKind = context.request.headers.get("x-tflash-account-kind");
    if (!ownerId || ownerId.length > 512 ||
        (accountKind !== "supabase" && accountKind !== "vercel")) {
      throw new Error("Conversation authentication failed.");
    }

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS tflash_chat_identity (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        owner_id TEXT NOT NULL,
        account_kind TEXT NOT NULL CHECK(account_kind IN ('supabase','vercel'))
      )
    `);

    const existing = this.ctx.storage.sql.exec<ChatIdentityRow>(
      "SELECT owner_id,account_kind FROM tflash_chat_identity WHERE singleton=1",
    ).toArray()[0];

    if (existing && (existing.owner_id !== ownerId || existing.account_kind !== accountKind)) {
      throw new Error("Conversation identity mismatch.");
    }

    if (!existing) {
      this.ctx.storage.sql.exec(
        "INSERT INTO tflash_chat_identity(singleton,owner_id,account_kind) VALUES(1,?,?)",
        ownerId,
        accountKind,
      );
    }
  }

  async onChatMessage(
    _onFinish: GenerateTextOnFinishCallback<ToolSet>,
    options?: OnChatMessageOptions,
  ): Promise<Response> {
    const identity = this.ctx.storage.sql.exec<ChatIdentityRow>(
      "SELECT owner_id,account_kind FROM tflash_chat_identity WHERE singleton=1",
    ).toArray()[0];

    if (!identity) {
      return Response.json({ error: "Conversation authentication failed." }, { status: 401 });
    }

    const body = options?.body;
    const selectionInput = body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).selection
      : undefined;
    const selection = sanitizeSelection(
      selectionInput && typeof selectionInput === "object" && !Array.isArray(selectionInput)
        ? selectionInput as RawSelection
        : {},
    );

    let model: LanguageModel | string;
    if (selection.providerId === "cloudflare-ai") {
      const ai = createAI({ binding: this.env.AI });
      model = ai(selection.modelId);
    } else {
      const resolved = await resolveLanguageModel(selection, identity.owner_id);
      model = resolved.model;
    }

    const result = streamText({
      model,
      system:
        "You are Tflash, a helpful assistant and senior software engineering partner. " +
        "Be accurate, practical, security-conscious, and concise. Reply in the user's language. " +
        "Never claim to have performed an action unless it actually succeeded.",
      messages: await convertToModelMessages(this.messages),
      abortSignal: options?.abortSignal,
    });

    return result.toUIMessageStreamResponse();
  }
}
