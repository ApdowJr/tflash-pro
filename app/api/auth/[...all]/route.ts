import { toNextJsHandler } from "better-auth/next-js";
import { authConfigured, missingAuthEnv } from "@/lib/auth";
import { createRequestAuth } from "@/lib/cloudflare/auth";
import { apiRoute } from "@/lib/http/api-route";
import { createLogger } from "@/lib/observability/logger";

const logger = createLogger("auth");

/**
 * Accounts are optional. When the deployment has no auth credentials the
 * endpoints answer 503 with the missing names instead of crashing the lambda,
 * and the UI shows the same explanation instead of a broken sign-in button.
 */
function guarded(
  method: "GET" | "POST",
): (request: Request) => Promise<Response> {
  return async (request) => {
    // Clearing an old cookie should work even when Vercel sign-in has since
    // been disabled. The handler still checks Better Auth's normal CSRF rules.
    const isSignOut = request.method === "POST" && new URL(request.url).pathname === "/api/auth/sign-out";
    if (!authConfigured && !isSignOut) {
      return Response.json(
        {
          error: "auth_not_configured",
          message: "Accounts are not configured on this deployment.",
          missing: missingAuthEnv(),
        },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
    try {
      const handler = toNextJsHandler(createRequestAuth());
      return await handler[method](request);
    } catch (error) {
      // Misconfiguration should read like misconfiguration, not like a crash.
      logger.error("auth request failed", { error });
      return Response.json(
        {
          error: "auth_unavailable",
          message: "Auth is unavailable.",
        },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
  };
}

export const GET = apiRoute("auth", guarded("GET"));
export const POST = apiRoute("auth", guarded("POST"));
