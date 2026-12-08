import { AuthenticatedCloudflareChat } from "@/components/chat/authenticated-cloudflare-chat";

export const dynamic = "force-dynamic";

export default async function CloudflareChatSessionPage({
  params,
}: {
  readonly params: Promise<{ readonly sessionId: string }>;
}) {
  const { sessionId } = await params;
  return <AuthenticatedCloudflareChat sessionId={sessionId} />;
}
