import { ownedChat } from "@/lib/security/owned-chat";
import { revokeAllWeb } from "@/lib/permission-store";
import { apiRoute } from "@/lib/http/api-route";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const reply = (body: object, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
async function handlePost(req: Request, ctx: { params: Promise<{ sessionId: string }> }) {
  if (req.headers.get("origin") !== new URL(req.url).origin) return reply({ error: "Same-origin request required.", changeNotStarted: true }, 403);
  const { sessionId } = await ctx.params;
  const owner = await ownedChat(req, sessionId);
  if (!owner) return reply({ error: "Conversation not available.", changeNotStarted: true }, 404);
  const d1Backed = owner.kind === "vercel" && Boolean(owner.authUserId) && !owner.legacy;
  try {
    await revokeAllWeb({ kind: owner.kind, id: d1Backed ? owner.authUserId! : owner.userId, sessionId, ...(d1Backed ? { storage: "d1" as const } : {}) });
    return reply({ revoked: true });
  } catch {
    return reply({ error: "Could not confirm revocation. Grants may still be active." }, 503);
  }
}

export const POST = apiRoute("chats:permissions:revoke-all", handlePost);
