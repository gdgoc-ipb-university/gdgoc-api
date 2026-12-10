import { teamRegistrationState } from "./tech-league";

/**
 * The member open recruitment (#464): whether someone new may finish the kenalan and become a member. Intake runs in
 * batches, so owners open and close it from Anggota instead of a code change, and no stored setting means closed.
 * `convex/memberOprec.ts` keeps the setting and the gate; this file is the part pages and tests share.
 */

/** The longest public message beside the state, e.g. "Batch berikutnya dibuka sekitar Februari". */
export const oprecMessageMax = 200;

/** The message as stored and shown: trimmed, with any run of spaces or line breaks as one space. */
export function normalizeOprecMessage(value: string) {
  return value.trim().replace(/\s+/g, " ");
}

/** Why a normalised message can't be saved, or null. An empty one is fine: the page then says the default. */
export function oprecMessageProblem(message: string) {
  return message.length > oprecMessageMax ? `Pesan maksimal ${oprecMessageMax} karakter.` : null;
}

/**
 * Where a kenalan was started. Tech League's Daftar and its invite links send a new member to `/onboarding?next=league`
 * (`src/components/league/daftar.tsx`), and onboarding passes that on as `via`. It is a soft signal: anyone can type it.
 */
export type JoinPath = "league";
export function joinPathFrom(next: string | null): JoinPath | undefined {
  return next === "league" ? "league" : undefined;
}

/**
 * Whether a first kenalan may finish at `now`: "league" on Tech League's path while its team registration is open
 * (`early` as `league.create` reads it, so staging can test it before the window), "open" while the oprec is open, or
 * null. The league path counts as "league" even while the oprec is open, so staff can still see who came for the league.
 */
export function admission({ open, via, now, leagueEarly = false }: { open: boolean; via?: JoinPath; now: number; leagueEarly?: boolean }) {
  if (via === "league" && teamRegistrationState(now, leagueEarly) === "open") return "league" as const;
  return open ? "open" as const : null;
}

/** The words for the closed state, on onboarding and the public pages, and the server's refusal. */
export const oprecClosed = {
  title: "Oprec member sedang ditutup",
  /** Shown when owners leave the message empty. */
  fallback: "Pendaftaran member GDGoC IPB dibuka per batch. Ikuti Instagram dan Discord GDGoC IPB untuk kabar batch berikutnya.",
} as const;

/** The closed state's line: the owners' message, or the default. */
export function closedMessage(message: string | null | undefined) {
  return message || oprecClosed.fallback;
}
