import { LandingPageClient } from "@/components/LandingPageClient";
import { resolveGuestProfileUrl } from "@/utils/safeUrl";

export const dynamic = "force-dynamic";

export default function Home() {
  const rawGuestUrl = process.env.GUEST_PROFILE_URL ?? process.env.NEXT_PUBLIC_GUEST_PROFILE_URL;
  const guestProfileUrl = resolveGuestProfileUrl(rawGuestUrl);

  return <LandingPageClient guestProfileUrl={guestProfileUrl} />;
}
