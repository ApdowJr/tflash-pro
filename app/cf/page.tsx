import { redirect } from "next/navigation";
import { currentPrincipal } from "@/lib/identity";
import { AppSettingsProvider } from "@/components/settings/app-settings";
import { CloudflareChatLauncher } from "@/components/chat/cloudflare-chat-launcher";

export const dynamic = "force-dynamic";

export default async function CloudflareChatEntryPage() {
  const principal = await currentPrincipal();
  if (!principal) redirect(`/login?next=${encodeURIComponent("/cf")}`);

  return (
    <AppSettingsProvider key={`${principal.kind}:${principal.id}`} userId={principal.id} accountKind={principal.kind}>
      <CloudflareChatLauncher />
    </AppSettingsProvider>
  );
}
