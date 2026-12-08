import { notFound, redirect } from "next/navigation";
import { currentPrincipal } from "@/lib/identity";
import { getRequestD1Database } from "@/lib/cloudflare/auth";
import { d1GetChat } from "@/lib/cloudflare/chat-store";
import { AppSettingsProvider } from "@/components/settings/app-settings";
import { CloudflareChatScreen } from "@/components/chat/cloudflare-chat-screen";

export async function AuthenticatedCloudflareChat({ sessionId }: { readonly sessionId: string }) {
  const principal = await currentPrincipal();
  if (!principal) redirect(`/login?next=${encodeURIComponent(`/cf/${sessionId}`)}`);
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(sessionId)) notFound();

  const ownerId = principal.kind === "vercel" ? principal.authUserId : principal.id;
  if (!ownerId) notFound();

  try {
    const chat = await d1GetChat(getRequestD1Database() as never, { id: ownerId, sessionId });
    if (!chat) notFound();
  } catch {
    notFound();
  }

  return (
    <AppSettingsProvider key={`${principal.kind}:${principal.id}`} userId={principal.id} accountKind={principal.kind}>
      <CloudflareChatScreen sessionId={sessionId} />
    </AppSettingsProvider>
  );
}
