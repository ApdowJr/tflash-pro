import { redirect, notFound } from "next/navigation";
import { currentPrincipal, type AppPrincipal } from "@/lib/identity";
import { getRequestD1Database } from "@/lib/cloudflare/auth";
import { d1GetChat } from "@/lib/cloudflare/chat-store";
import { serverSupabase } from "@/lib/supabase/server";
import { verifyChatOwnership } from "@/lib/security/chat-ownership";
import { AppSettingsProvider } from "@/components/settings/app-settings";
import { AgentChat } from "./agent-chat";
import type { AgentMode } from "@/lib/agent-modes";

export async function AuthenticatedAgentChat({ sessionId, sessionless, principal: knownPrincipal, initialMode }: {
  readonly sessionId?: string;
  readonly sessionless?: boolean;
  readonly initialMode?: AgentMode;
  /** Passed by callers that already resolved the session, to avoid a second lookup. */
  readonly principal?: AppPrincipal;
}) {
  const principal = knownPrincipal ?? await currentPrincipal();
  if (!principal) {
    const next = sessionId ? `/s/${encodeURIComponent(sessionId)}` : "/";
    redirect(`/login?next=${encodeURIComponent(next)}`);
  }
  if (sessionId && principal.kind === "vercel" && principal.authUserId) {
    try {
      const chat = await d1GetChat(getRequestD1Database() as never, { id: principal.authUserId, sessionId });
      if (!chat) notFound();
    } catch { notFound(); }
  }
  if (sessionId && principal.kind === "supabase") {
    const supabase = await serverSupabase();
    const { data: chat } = await supabase.from("tflash_chats")
      .select("owner_proof").eq("session_id", sessionId).eq("user_id", principal.id).maybeSingle();
    // Never reveal whether another user's conversation exists.
    if (!chat || !verifyChatOwnership(principal.id, sessionId, chat.owner_proof)) notFound();
  }
  // Vercel sessions are verified by the signed owner proof and, for D1-backed
  // accounts, the persistent D1 chat index before the chat UI is rendered.
  return (
    <AppSettingsProvider key={`${principal.kind}:${principal.id}`} userId={principal.id} accountKind={principal.kind}>
      <AgentChat account={principal} initialMode={initialMode} sessionId={sessionId} sessionless={sessionless} />
    </AppSettingsProvider>
  );
}
