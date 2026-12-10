import { leagueHref } from "./league";
import type { Guidebooks } from "./league-guidebook";
import { wibLabel, windowLabels } from "./league-time";
import { dayLabel, startOfDay } from "./schedule";
import { teamRegistrationState, techLeague, techLeagueFees } from "./tech-league";

/**
 * What the league's main button needs to know about the visitor (`docs/TECH_LEAGUE_PRD.md` 8.1 and section 6, #460).
 * `visitorFromMine` (league-visitor.ts) fills it from `league.mine`.
 */
export type LeagueVisitor = {
  signedIn: boolean;
  /** A complete participant profile this season (#458). */
  profile: boolean;
  /** In a team this season. */
  team: boolean;
  /** The captain pressed Daftar, locking the wave and its price (#459), or staff imported an unpaid registration. A lock that lapsed unpaid is false again. */
  registered: boolean;
  /** The locked price is paid. */
  paid: boolean;
  /**
   * Payment is open, from `techLeagueFees.payment.opensAt`, and the deployment can take it (`paymentReady`, #461); until
   * then a registered team waits on its dashboard.
   */
  paymentOpen: boolean;
  /** The deadline to pay the locked price, when the server gives one. */
  payBy?: number | null;
  /** Teams form outside the window: staging's development deployment only (`LEAGUE_TEAMS_OPEN`, #455). */
  openEarly?: boolean;
};

export const guestVisitor: LeagueVisitor = { signedIn: false, profile: false, team: false, registered: false, paid: false, paymentOpen: false };

export type LeagueActionState = "opensSoon" | "signIn" | "profile" | "teamsUpcoming" | "formTeam" | "register" | "pay" | "teamHome";

/**
 * The main button: its label and where it goes, with a line about the team when the button alone does not say it.
 * `href` is null only for "opensSoon", which is text, not a link.
 */
export type LeagueAction = { state: LeagueActionState; label: string; href: string | null; note?: string };

/**
 * Before registration opens nobody signs in or fills in a profile on the league (Aldio, 7 December 2026): the place of
 * the button says when it opens, as text, and the line over it gives the day.
 */
export function opensSoonAction(): LeagueAction {
  const { opensTime } = techLeague.registration;
  return { state: "opensSoon", label: `Dibuka ${opensTime.replace(":", ".")} WIB`, href: null, note: `Pendaftaran dibuka ${windowLabels(techLeague.registration).opens}.` };
}

/**
 * The one next step for this visitor at `now`, or null when there is none: signed out or without a team once team
 * registration has closed. Before it opens, a visitor who would sign in or fill in the profile gets `opensSoonAction`,
 * which is not a link; staging's `openEarly` opens both early. Signing in and the profile open Daftar; every later step opens Dashboard Peserta (#512),
 * which carries the action itself, and paying opens its Pendaftaran section. States of later milestones (submitting,
 * selection, the final, results) come with them; until then a paid team gets its dashboard.
 */
export function leagueAction(visitor: LeagueVisitor, now: number): LeagueAction | null {
  const window = teamRegistrationState(now, visitor.openEarly);
  const { opens, closes } = windowLabels(techLeague.registration);
  const action = (state: LeagueActionState, label: string, note?: string, path = "/peserta"): LeagueAction => ({ state, label, href: leagueHref(path), ...(note ? { note } : {}) });
  if (!visitor.signedIn) return window === "closed" ? null : window === "upcoming" ? opensSoonAction() : action("signIn", "Daftar", undefined, "/daftar");
  if (visitor.team) {
    const home = (note: string) => action("teamHome", "Buka Dashboard Peserta", note);
    if (visitor.paid) return home("Timmu sudah terdaftar dan lunas.");
    if (visitor.registered) {
      if (!visitor.paymentOpen) {
        const opens = startOfDay(techLeagueFees.payment.opensAt);
        return home(`Gelombang dan harga timmu sudah terkunci. ${now < opens ? `Pembayaran dibuka di Dashboard Peserta mulai ${wibLabel(opens)}.` : "Pembayaran segera dibuka di Dashboard Peserta."}`);
      }
      return action("pay", "Bayar pendaftaran", visitor.payBy ? `Bayar sebelum ${wibLabel(visitor.payBy)}.` : undefined, "/peserta/pendaftaran");
    }
    if (window === "closed") return home(`Pendaftaran tim sudah ditutup ${closes}.`);
    // A member already in a team still confirms their own profile before the captain can register (PRD 8.3).
    if (!visitor.profile) return window === "upcoming" ? opensSoonAction() : action("profile", "Lengkapi profil", undefined, "/daftar");
    return window === "open" ? action("register", "Selesaikan pendaftaran") : home(`Pendaftaran tim dibuka ${opens}.`);
  }
  if (window === "closed") return null;
  if (!visitor.profile) return window === "upcoming" ? opensSoonAction() : action("profile", "Lengkapi profil", undefined, "/daftar");
  // "Tim dibentuk mulai 7 Desember": the status above the button gives the year, the weekday and the hour.
  return window === "upcoming" ? action("teamsUpcoming", `Tim dibentuk mulai ${dayLabel(techLeague.registration.opensAt).replace(/ \d{4}$/, "")}`) : action("formTeam", "Bentuk tim");
}

/** A guest's button at `now`, with the landing's and the category pages' own label for "Daftar" when it is that. */
export function guestAction(now: number, signInLabel = "Daftar") {
  const action = leagueAction(guestVisitor, now);
  return action?.state === "signIn" ? { ...action, label: signInLabel } : action;
}

/**
 * The guidebooks, rubric and helpdesk links, each null until Program & Development set it (PRD 8.1). The guidebooks
 * show with their own "Lihat guidebook" and "Unduh" (`GuidebookLinks`, #512); `leagueLinks` is the other two, in order.
 */
export type LeagueLinkUrls = { guidebooks: Guidebooks; rubricUrl: string | null; helpdeskUrl: string | null };

export function leagueLinks(urls: LeagueLinkUrls) {
  const links = [
    { key: "rubric", label: "Lihat rubrik penilaian", href: urls.rubricUrl },
    { key: "helpdesk", label: "Tanya helpdesk", href: urls.helpdeskUrl },
  ];
  return links.filter((link): link is { key: string; label: string; href: string } => Boolean(link.href));
}
