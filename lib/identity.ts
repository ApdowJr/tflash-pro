import { headers } from "next/headers";
import { createRequestAuth } from "@/lib/cloudflare/auth";
import { vercelPrincipal, type AppPrincipal } from "@/lib/auth-vercel";
import { currentUser } from "@/lib/supabase/server";

export type { AppPrincipal } from "@/lib/auth-vercel";

/** Only verified sessions establish an app identity; Supabase wins if both cookies exist. */
export async function currentPrincipal(): Promise<AppPrincipal | null> {
  // Prefer the persistent D1-backed Better Auth session. Keep Supabase as a
  // legacy fallback only while existing sessions/data are being migrated.
  try {
    const requestHeaders = new Headers(await headers());
    const principal = await vercelPrincipal(requestHeaders, createRequestAuth());
    if (principal) return principal;
  } catch {
    // Missing Cloudflare bindings must never fall back to a process-local identity.
  }

  const user = await currentUser();
  if (!user) return null;
  const name = typeof user.user_metadata?.full_name === "string" && user.user_metadata.full_name.trim()
    ? user.user_metadata.full_name.trim()
    : user.email?.split("@")[0] || "Member";
  return { id: user.id, kind: "supabase", email: user.email ?? "", name };
}
