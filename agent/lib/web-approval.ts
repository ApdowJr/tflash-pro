import type { ApprovalContext, ApprovalStatus } from "eve/tools/approval";
import { issueWebDecision, type PermissionOwner } from "@/lib/permission-store";
export function permissionOwner(
  session: ApprovalContext["session"],
): PermissionOwner | undefined {
  const current = session.auth.current,
    initiator = session.auth.initiator;
  if (
    !current ||
    !initiator ||
    current.principalType !== "user" ||
    initiator.principalType !== "user" ||
    current.principalId !== initiator.principalId ||
    current.authenticator !== initiator.authenticator ||
    current.issuer !== initiator.issuer
  )
    return undefined;
  const kind =
    current.authenticator === "supabase"
      ? "supabase"
      : current.authenticator === "better-auth:vercel"
        ? "vercel"
        : undefined;
  const attributes = current.attributes as Record<string, unknown> | undefined;
  const d1OwnerId = attributes?.tflashD1OwnerId;
  const d1Backed = kind === "vercel" && typeof d1OwnerId === "string" &&
    d1OwnerId.length > 0 && d1OwnerId.length <= 512;
  return kind && current.principalId && session.id
    ? {
        kind,
        id: d1Backed ? d1OwnerId : current.principalId,
        sessionId: session.id,
        ...(d1Backed ? { storage: "d1" as const } : {}),
      }
    : undefined;
}
export async function webApproval(
  ctx: ApprovalContext,
): Promise<ApprovalStatus> {
  ctx.abortSignal.throwIfAborted();
  if (!ctx.session) return "user-approval";
  const owner = permissionOwner(ctx.session);
  if (!owner) return "user-approval";
  try {
    return (await issueWebDecision(
      owner,
      (ctx.toolInput as { url?: unknown } | undefined)?.url,
      ctx.callId,
      ctx.abortSignal,
    ))
      ? "not-applicable"
      : "user-approval";
  } catch {
    ctx.abortSignal.throwIfAborted();
    return "user-approval";
  }
}
