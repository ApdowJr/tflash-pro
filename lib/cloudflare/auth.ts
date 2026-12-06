import { getCloudflareContext } from "@opennextjs/cloudflare";
import { createAuth, type AuthD1Binding } from "@/lib/auth";

/**
 * Build Better Auth from the D1 binding attached to the current Worker request.
 * Never cache this object at module scope: the binding is request-scoped.
 */
export function getRequestD1Database(): AuthD1Binding {
  const { env } = getCloudflareContext();
  const database = (env as unknown as { DB?: AuthD1Binding }).DB;
  if (!database || typeof database.prepare !== "function" ||
      typeof database.batch !== "function" || typeof database.exec !== "function") {
    throw new Error("Cloudflare D1 binding is unavailable.");
  }
  return database;
}

export function createRequestAuth() {
  return createAuth(getRequestD1Database());
}
