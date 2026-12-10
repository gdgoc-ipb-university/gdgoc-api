/**
 * Whether the community WhatsApp group takes new members. It's full since 5 December 2026: a WhatsApp Community holds
 * at most 2,000 members (#530). While false, onboarding shows only the Discord card, and /bergabung says the group is
 * full and points to the Discord server, with no invite link. The invite stays in `communityLinks`, and setting this to
 * true offers the group again.
 */
export const whatsappGroupOpen = false;

export const communityLinks = {
  whatsapp: "https://chat.whatsapp.com/Co6tQWXfVLdHtq7MGaw1en",
  membership: "https://gdg.community.dev/gdg-on-campus-ipb-university-bogor-indonesia/",
  instagram: "https://www.instagram.com/gdgoc.ipb/",
  /** The support email Google's sign-in screen shows, for questions and data requests (#435). */
  email: "gdgocipbuniversity@gmail.com",
  /** The server's permanent invite: it never expires and opens the welcome channel (#822). Member roles come from connecting Discord on Profil. */
  discord: "https://discord.gg/a3K5Yj8aKz",
} as const;
