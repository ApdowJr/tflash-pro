import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { createAI } from "agents/models/ai-sdk";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  convertToModelMessages,
  streamText,
  type GenerateTextOnFinishCallback,
  type LanguageModel,
  type ToolSet,
} from "ai";
import { sanitizeChatHistory } from "@/cloudflare/chat-history";
import { createChatToolApproval, getChatApprovalSecret, guardChatTools } from "@/cloudflare/chat-approval";
import { CHAT_TOOL_STOP_CONDITION, createChatTools } from "@/cloudflare/chat-tools";
import { resolveLanguageModel } from "@/lib/providers/runtime";
import { sanitizeSelection, type RawSelection } from "@/lib/providers/selection";

type ChatAgentState = {
  readonly ownerId: string;
  readonly d1OwnerId: string;
  readonly accountKind: "supabase" | "vercel";
};

type ChatIdentityRow = {
  owner_id: string;
  d1_owner_id: string | null;
  account_kind: "supabase" | "vercel";
};

type ChatAgentEnv = Cloudflare.Env & {
  /** Server-side Vercel AI Gateway credential; never sent to the browser. */
  AI_GATEWAY_API_KEY?: string;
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
    const d1OwnerId = context.request.headers.get("x-tflash-d1-owner-id");
    const accountKind = context.request.headers.get("x-tflash-account-kind");
    if (!ownerId || ownerId.length > 512 || !d1OwnerId || d1OwnerId.length > 512 ||
        (accountKind !== "supabase" && accountKind !== "vercel")) {
      throw new Error("Conversation authentication failed.");
    }

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS tflash_chat_identity (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        owner_id TEXT NOT NULL,
        d1_owner_id TEXT,
        account_kind TEXT NOT NULL CHECK(account_kind IN ('supabase','vercel'))
      )
    `);

    // Upgrade an existing local DO identity row without changing D1 or the
    // deployed database schema. The Worker supplies both identities only
    // after verifying the authenticated account owns this conversation.
    const columns = this.ctx.storage.sql.exec<{ name: string }>(
      "PRAGMA table_info(tflash_chat_identity)",
    ).toArray();
    if (!columns.some((column) => column.name === "d1_owner_id")) {
      this.ctx.storage.sql.exec("ALTER TABLE tflash_chat_identity ADD COLUMN d1_owner_id TEXT");
    }

    const existing = this.ctx.storage.sql.exec<ChatIdentityRow>(
      "SELECT owner_id,d1_owner_id,account_kind FROM tflash_chat_identity WHERE singleton=1",
    ).toArray()[0];

    if (existing && (
      existing.owner_id !== ownerId ||
      existing.account_kind !== accountKind ||
      (existing.d1_owner_id !== null && existing.d1_owner_id !== d1OwnerId)
    )) {
      throw new Error("Conversation identity mismatch.");
    }

    if (!existing) {
      this.ctx.storage.sql.exec(
        "INSERT INTO tflash_chat_identity(singleton,owner_id,d1_owner_id,account_kind) VALUES(1,?,?,?)",
        ownerId,
        d1OwnerId,
        accountKind,
      );
    } else if (existing.d1_owner_id === null) {
      this.ctx.storage.sql.exec(
        "UPDATE tflash_chat_identity SET d1_owner_id=? WHERE singleton=1 AND owner_id=? AND account_kind=? AND d1_owner_id IS NULL",
        d1OwnerId,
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
      "SELECT owner_id,d1_owner_id,account_kind FROM tflash_chat_identity WHERE singleton=1",
    ).toArray()[0];

    if (!identity || !identity.d1_owner_id) {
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

    let model: LanguageModel;
    if (selection.providerId === "cloudflare-ai") {
      // Use the native binding: no account token or public REST credential is needed.
      const ai = createAI({ binding: this.env.AI });
      model = ai.languageModel(selection.modelId);
    } else if (selection.providerId === "gateway") {
      // Vercel's deployment OIDC token is not available in a Cloudflare Worker.
      // Require a dedicated server-side Gateway key rather than silently
      // switching providers or forwarding a browser-supplied credential.
      const apiKey = this.env.AI_GATEWAY_API_KEY?.trim();
      if (!apiKey || apiKey.length > 4096 || /[\\r\\n]/.test(apiKey)) {
        throw new Error("Vercel AI Gateway is not configured for this Cloudflare deployment.");
      }
      model = createOpenAICompatible({
        name: "vercel-ai-gateway",
        baseURL: "https://ai-gateway.vercel.sh/v1",
        apiKey,
        includeUsage: true,
        fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
      })(selection.modelId);
    } else {
      const resolved = await resolveLanguageModel(selection, identity.owner_id);
      if (typeof resolved.model === "string") {
        throw new Error("The selected provider did not resolve to a supported language model.");
      }
      model = resolved.model;
    }

    const approvalIdentity = {
      ownerId: identity.owner_id,
      ownerKind: identity.account_kind,
      // Each ChatAgent Durable Object is one conversation; its ID is stable
      // across isolates and is never supplied by the browser as an owner key.
      sessionId: this.ctx.id.toString(),
    } as const;
    // Cloudflare's SqlStorageCursor.toArray() is intentionally non-generic,
    // while the approval helpers use typed row projections at this boundary.
    // The runtime SQL API is identical; keep the assertion local to this adapter.
    const approvalSql = {
      exec: (query: string, ...bindings: (string | number | null)[]) =>
        this.ctx.storage.sql.exec(query, ...bindings) as unknown as {
          toArray<T = Record<string, unknown>>(): T[];
        },
    };
    const approvalSecret = getChatApprovalSecret(approvalSql);
    const tools = guardChatTools(createChatTools(), approvalSql, approvalIdentity);
    const toolApproval = createChatToolApproval(approvalSql, approvalIdentity);

    const result = streamText({
      model,
      tools,
      toolApproval,
      experimental_toolApprovalSecret: approvalSecret,
      stopWhen: CHAT_TOOL_STOP_CONDITION,
      system:
        "You are Tflash, a helpful assistant and senior software engineering partner. " +
        "Be accurate, practical, security-conscious, and concise. Reply in the user's language. " +
        "Never claim to have performed an action unless it actually succeeded.",
      // AIChatAgent persists client-supplied UIMessage history. Strip roles and
      // parts that the browser must never be able to inject into model context.
      messages: await convertToModelMessages(sanitizeChatHistory(this.messages)),
      abortSignal: options?.abortSignal,
    });

    return result.toUIMessageStreamResponse();
  }
}
