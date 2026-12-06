import { expectedPrincipalMatches } from "@/lib/security/expected-principal";
import { currentPrincipal } from "@/lib/identity";
import { getRequestD1Database } from "@/lib/cloudflare/auth";
import { d1GetChat } from "@/lib/cloudflare/chat-store";
import { listVercelHistory, vercelHistoryEnabled } from "@/lib/vercel-history-store";
import { serverSupabase } from "@/lib/supabase/server";
import { OWNER_PROOF_HEADER, verifyChatOwnership } from "@/lib/security/chat-ownership";

/** Authorize against the account's signed browser proof or its RLS-protected row. */
export async function ownedChat(request: Request, sessionId: string, enforceExpectedPrincipal = true) {
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(sessionId)) return null;
  const principal = await currentPrincipal();
  if (!principal || (enforceExpectedPrincipal && !expectedPrincipalMatches(request, principal))) return null;
  if (principal.kind === "vercel") {
    const proof = request.headers.get(OWNER_PROOF_HEADER);
    if (!verifyChatOwnership(principal.id, sessionId, proof)) return null;
    if (principal.authUserId) {
      try {
        const chat = await d1GetChat(getRequestD1Database() as never, { id: principal.authUserId, sessionId });
        if (!chat) {
          if (!vercelHistoryEnabled()) return null;
          const legacy = await listVercelHistory(principal.id);
          if (!legacy.some((entry) => entry.id === sessionId)) return null;
          return { kind: "vercel" as const, userId: principal.id, authUserId: principal.authUserId, legacy: true as const, proof: proof! };
        }
      } catch { return null; }
    }
    return { kind: "vercel" as const, userId: principal.id, authUserId: principal.authUserId, legacy: false as const, proof: proof! };
  }
  const supabase = await serverSupabase();
  const { data: chat, error } = await supabase.from("tflash_chats")
    .select("owner_proof")
    .eq("session_id", sessionId)
    .eq("user_id", principal.id)
    .maybeSingle();
  if (error || !chat || !verifyChatOwnership(principal.id, sessionId, chat.owner_proof)) return null;
  return { kind: "supabase" as const, supabase, userId: principal.id };
}
