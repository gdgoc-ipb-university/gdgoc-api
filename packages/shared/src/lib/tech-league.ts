import { leagueHome } from "./league";
import { endOfDay, wibAtLabel } from "./league-time";
import { dayLabel, opensAtTime, startOfDay, windowState } from "./schedule";
import { organizationId, siteUrl } from "./site";
import type { TwibbonFrame } from "./twibbon";

/**
 * Tech League 2026/27, shown at the league's own host (`leagueUrl`, #179), or at /program/tech-league where the league
 * has no host yet. Links to the competition use `href`; `path` is the old page, which then redirects to the league root.
 * Program & Development decide every date and figure of the competition. The categories match the landing; the dates
 * and prices are those in Program & Development's guidebook drafts as read on 5 December 2026 (the same timeline in
 * all three tracks' guidebooks), which replaced their sheet's timeline of 11 November (#222). The guidebooks, rubric and
 * helpdesk links stay null until Program & Development publishes them: set them here and the landing and its FAQ show
 * them on their own.
 *
 * The schedule comes at two levels of detail, as Program & Development asked:
 * - `timeline` is the full schedule on the league page. Each item is `{ phase, label, start, end?, note? }`: `phase`
 *   groups the items on the page, `note` adds a line under the label, and items are in date order within a phase.
 * - `milestones` is the landing's five steps, `{ label, start, end? }`.
 *
 * Registration ends with regular registration on 4 January, as the guidebooks say. Program & Development's sheet also
 * holds a two-day extension on 5 and 6 January, kept in reserve in case the site goes down; it is in no guidebook and
 * not public. To open it, add its wave back to `techLeagueFees.waves` with Program & Development's price, add a
 * "Perpanjangan registrasi" item to `timeline`, and move `registration.closesAt` to 2027-01-06. The `extension` wave
 * key stays in `LeagueWave` and the schema for that, so it needs no schema change.
 */
export const techLeague = {
  path: "/program/tech-league",
  /** Where links to Tech League go: the league root, or the old page where the league has no host. */
  href: leagueHome ?? "/program/tech-league",
  /** The competition's canonical, absolute URL. */
  url: leagueHome ?? `${siteUrl}/program/tech-league`,
  description:
    "Tech League GDGoC IPB: kompetisi nasional untuk Software Development, UI/UX Design, dan Business Plan. Pendaftaran tim dibuka 7 Desember 2026.",
  categories: ["Software Development", "UI/UX Design", "Business Plan"],
  // Early and regular registration. The works deadline, 6 January, is `timeline`'s, not this.
  // Opens at 14.00 WIB on 7 December, not at midnight (Aldio, 6 December 2026).
  registration: { opensAt: "2026-12-07", opensTime: "14:00", closesAt: "2027-01-04" },
  /**
   * When teams hand in their work on Dashboard Peserta's Karya section (#512, PRD 8.6): uploads open on 21 December
   * and close with `timeline`'s works deadline, 23.59 WIB on its day. Karya and a paid team's next step read these.
   */
  submission: { opensAt: "2026-12-21", closesAt: "2027-01-06" },
  timeline: [
    // Opens with `registration`, at 14.00 WIB.
    { phase: "Registrasi", label: "Registrasi gelombang awal", start: "2026-12-07", opensTime: "14:00", end: "2026-12-09", note: "Dibuka pukul 14.00 WIB." },
    // Opens at 10.00 WIB on 10 December, not at midnight, with `techLeagueFees`' regular wave (Aldio, 9 December 2026).
    { phase: "Registrasi", label: "Registrasi reguler", start: "2026-12-10", opensTime: "10:00", end: "2027-01-04", note: "Dibuka pukul 10.00 WIB." },
    { phase: "Karya", label: "Pengerjaan karya", start: "2026-12-07", end: "2027-01-06" },
    { phase: "Karya", label: "Batas pengumpulan karya dan poster", start: "2027-01-06", note: "Pukul 23.59 WIB." },
    { phase: "Seleksi", label: "Seleksi preliminary", start: "2027-01-07", end: "2027-01-10", note: "Tiga cabang dinilai bersamaan." },
    { phase: "Seleksi", label: "Pengumuman finalis", start: "2027-01-11", note: "Lima finalis tiap cabang." },
    { phase: "Seleksi", label: "Voting juara favorit", start: "2027-01-11", end: "2027-01-19", note: "Di Instagram @gdgoc.ipb, lewat poster lima finalis tiap cabang." },
    { phase: "Final", label: "Technical Meeting finalis", start: "2027-01-12" },
    { phase: "Final", label: "Persiapan presentasi final", start: "2027-01-12", end: "2027-01-16" },
    { phase: "Final", label: "Batas pitch deck", start: "2027-01-16", note: "Pukul 23.59 WIB." },
    { phase: "Final", label: "Final daring", start: "2027-01-17", note: "Minggu, tiga cabang bersamaan." },
    { phase: "Final", label: "Pengumuman hasil akhir", start: "2027-01-20" },
    { phase: "Final", label: "Awarding luring", start: "2027-01-31", note: "Minggu. Tempat diumumkan kemudian." },
  ],
  milestones: [
    { label: "Registrasi", start: "2026-12-07", end: "2027-01-04" },
    { label: "Pengumpulan karya", start: "2027-01-06" },
    { label: "Seleksi karya", start: "2027-01-07", end: "2027-01-10" },
    { label: "Final (daring)", start: "2027-01-17" },
    { label: "Awarding (luring)", start: "2027-01-31" },
  ],
  /**
   * The guidebooks (PRD 8.1, #512), each null until Program & Development share it: one per category by track, and
   * `general` for one that covers every category, which a category without its own falls back to. Setting one is one
   * line here. A Google Drive file's sharing link works as it is: "Lihat guidebook" opens it and "Unduh" downloads the
   * file (`guidebookDownload`), and so does a PDF in `public/`. The three categories' guidebooks are PDFs exported from
   * Program & Development's Figma file (Documents page) on 7 December 2026, in `public/league/guidebook/` by category
   * slug; a new edition is a new export there. Each is now the edition P&D shared in their guidebook folder later that day
   * (#656), with its text and links kept and its images made smaller. The keys are the tracks (`LeagueTrack`), spelled out since that type
   * reads this file.
   */
  guidebooks: {
    general: null,
    software: "/league/guidebook/software-development.pdf",
    uiux: "/league/guidebook/ui-ux-design.pdf",
    business: "/league/guidebook/business-plan.pdf",
  } as Record<"general" | "software" | "uiux" | "business", string | null>,
  /** The judging rubric (PRD 8.1). */
  rubricUrl: null as string | null,
  /** Program & Development's helpdesk form, where participants ask the committee (PRD 8.11). */
  helpdeskUrl: null as string | null,
  /**
   * The `#cari-tim` forum channel in the chapter's Discord server, where participants without a team find teammates
   * themselves; the committee doesn't match people (PRD 8.3, D8). Use a server invite made from that channel that never
   * expires, so people not in the server yet join and land there. Null until Community & External set it, and the team
   * home's "Belum punya tim?" shows only once it is set (#462).
   */
  cariTimUrl: null as string | null,
} as const;

/**
 * Tech League's twibbon (#512), made at /twibbon on the league host: the "I'm ready for Tech League" frame at Instagram's
 * 4:5 portrait size. Dokumen asks every member for a screenshot of this post with @gdgoc.ipb tagged (`leagueDocuments`).
 * The caption the page offers to copy is `leagueTwibbonCaption` (`league-twibbon.ts`), filled in for each participant.
 */
export const techLeagueTwibbon = {
  path: "/twibbon",
  width: 1080,
  height: 1350,
  frame: "/league/twibbon/tech-league-2026.png",
  fileName: "tech-league-2026-twibbon.jpg",
  minZoom: 0.3,
  maxZoom: 4,
  background: "#ffffff",
} as const satisfies TwibbonFrame & { path: string };

/** The registration state right now; the page is revalidated hourly, so this is at most an hour stale. */
export function currentRegistrationState() {
  return registrationState(Date.now());
}

/** Registration opens at 14.00 WIB on the first day (`opensTime`) and closes at the end of the last day, WIB. */
export function registrationState(now: number) {
  return windowState(now, techLeague.registration);
}

/**
 * Whether members can form or join a team at `now` (#455): "open" inside `registration`, from 14.00 WIB on its first
 * day to the end of its last day, WIB, otherwise "upcoming" or "closed". `early` opens it at any time, and is only ever
 * true on the Convex development deployment behind staging (`LEAGUE_TEAMS_OPEN`, see the README); production never
 * sets it. `league.create` and `league.join` refuse with the same state that Daftar shows.
 */
export function teamRegistrationState(now: number, early = false) {
  return early ? "open" as const : registrationState(now);
}

/** What the server and Daftar say while members cannot form or join a team, naming the day. */
export const teamRegistrationClosed = {
  upcoming: `Pendaftaran tim Tech League dibuka ${dayLabel(techLeague.registration.opensAt)}.`,
  closed: `Pendaftaran tim Tech League sudah ditutup pada ${dayLabel(techLeague.registration.closesAt)}.`,
} as const;

export type LeagueWave = "early" | "regular" | "extension";
export type LeagueWaveFee = { key: LeagueWave; label: string; start: string; opensTime?: string; end: string; price: number | null };
/** A gateway fee as Ngonlenin's `PAYMENT_GATEWAY_FEE` writes it: rupiah when `fixed`, a fraction of the total when `percentage`. */
export type GatewayFee = { type: "fixed" | "percentage"; amount: number };

/** When a wave starts: 00:00 WIB on its first day, or at its `opensTime` (the first wave opens with registration). */
export const waveOpensAt = (wave: LeagueWaveFee) => opensAtTime({ opensAt: wave.start, opensTime: wave.opensTime });

/**
 * What a team pays to register, and when (#459, PRD 8.4, D22). The waves are `timeline`'s Registrasi items, each from
 * 00:00 WIB on its first day (the first from 14.00 WIB, when registration opens) to the end of its last day, WIB.
 * `price` is the fee per team in rupiah, from Program & Development's guidebook drafts as read on 5 December 2026:
 * Rp69.000 for early registration and Rp79.000 for regular.
 * A wave's price may be null until Program & Development sets it: "Daftar" locks the wave either way, and a team that
 * locked a null price pays that wave's price once it is set here. The extension is kept out (see `techLeague`).
 *
 * WORKING VALUES, not yet Program & Development's (PRD section 13, question 3), chosen by Web Tech so that registration
 * can open: `payment.opensAt`, the day payment opens on the league (M1b, #461), and `payment.windowDays`, how long a team
 * has to pay. The window counts WIB days from the day the team registers and ends at 23.59 WIB on its last day: a team
 * that registers on 8 December pays by 10 December, 23.59 WIB, and keeps that deadline, stored with its lock.
 * Payment was planned for 10 December; Aldio (Web Tech) opened it on 7 December instead. Teams that registered before
 * that change, from 14.00 WIB on 7 December, have no deadline stored, and keep the one they were shown then,
 * `payment.payByBeforeOpen` (23.59 WIB on 12 December), instead of a shorter one counted from the new opening day.
 */
export const techLeagueFees = {
  per: "team" as const,
  waves: [
    { key: "early", label: "Gelombang awal", start: "2026-12-07", opensTime: techLeague.registration.opensTime, end: "2026-12-09", price: 69_000 },
    // Regular opens at 10.00 WIB on 10 December, not at midnight (Aldio, 9 December 2026): from 00.00 to 10.00 no wave is
    // open, and only "Daftar" waits (`waveBreakAt`).
    { key: "regular", label: "Gelombang reguler", start: "2026-12-10", opensTime: "10:00", end: "2027-01-04", price: 79_000 },
  ] as LeagueWaveFee[],
  payment: { opensAt: "2026-12-07", windowDays: 3, payByBeforeOpen: "2026-12-12" },
  /**
   * The payment service fee, which the team pays on top of the registration fee (#611). Ngonlenin takes two fees out of
   * every payment before it reaches the chapter: its platform fee, `platformPercent` of the total, and the gateway's,
   * from its `PAYMENT_GATEWAY_FEE` map. `chargeFor` (league-payment.ts) asks for the total that leaves exactly the price.
   *
   * WORKING VALUES until Program & Development or Ngonlenin confirm them. `platformPercent` is the rate set on the
   * chapter's Ngonlenin merchant, which nobody has confirmed yet. The gateway fees are Ngonlenin's map: QRIS 0.7%, and a
   * virtual account Rp3.500 at every bank, BCA's fee, the highest. If either changes, the totals change with it, and a
   * payment already made keeps what it was asked for.
   */
  service: {
    platformPercent: 2.5,
    gateway: { qris: { type: "percentage", amount: 0.007 }, va: { type: "fixed", amount: 3_500 } } as Record<"qris" | "va", GatewayFee>,
  },
};

export function waveOf(key: LeagueWave) {
  return techLeagueFees.waves.find((wave) => wave.key === key)!;
}

/**
 * The wave "Daftar" locks at `now`, by the WIB day, or null outside the waves. `early` is `LEAGUE_TEAMS_OPEN` on
 * staging's development deployment (see `teamRegistrationState`): there, the days before the first wave read as it.
 */
export function waveAt(now: number, early = false) {
  const wave = techLeagueFees.waves.find((item) => windowState(now, { opensAt: item.start, opensTime: item.opensTime, closesAt: item.end }) === "open");
  if (wave) return wave;
  return early && now < waveOpensAt(techLeagueFees.waves[0]) ? techLeagueFees.waves[0] : null;
}

/** A break between waves (#825): the wave that closed, the wave that opens next, and when it opens. */
export type WaveBreak = { last: LeagueWaveFee; wave: LeagueWaveFee; opensAt: number };

/**
 * The break between two waves at `now` (#825), or null: inside the registration window, with no wave open and a later
 * wave ahead, as from 00.00 to 10.00 WIB on 10 December. Only "Daftar" waits in a break; forming and joining teams
 * (`teamRegistrationState`), profiles and payment carry on. Staging's `LEAGUE_TEAMS_OPEN` changes nothing here: it
 * only opens the days before the first wave.
 */
export function waveBreakAt(now: number): WaveBreak | null {
  if (registrationState(now) !== "open" || waveAt(now)) return null;
  const index = techLeagueFees.waves.findIndex((wave) => waveOpensAt(wave) > now);
  if (index < 1) return null;
  const wave = techLeagueFees.waves[index];
  return { last: techLeagueFees.waves[index - 1], wave, opensAt: waveOpensAt(wave) };
}

/**
 * What the server and Dashboard Peserta say in a break, naming the next wave as `timeline` does: "Gelombang awal sudah
 * ditutup. Registrasi reguler dibuka Kamis, 10 Desember 2026, pukul 10.00 WIB."
 */
export function waveBreakMessage({ last, wave, opensAt }: WaveBreak) {
  const item = techLeague.timeline.find((entry) => entry.phase === "Registrasi" && entry.start === wave.start);
  return `${last.label} sudah ditutup. ${item?.label ?? wave.label} dibuka ${wibAtLabel(opensAt)}.`;
}

/**
 * The last day of a wave that another wave follows, at `now` (#825): from 00.00 WIB on the wave's last day to its end,
 * 23.59.59 WIB, the landing and Dashboard Peserta say when its price ends. Null otherwise, and for a wave with no price.
 */
export function waveLastDayAt(now: number) {
  const wave = waveAt(now);
  const next = wave && techLeagueFees.waves[techLeagueFees.waves.indexOf(wave) + 1];
  if (!wave || !next || wave.price === null || now < startOfDay(wave.end)) return null;
  return { wave, next, endsAt: endOfDay(wave.end) };
}

/**
 * Whether payment is open on the league at `now`, from 00:00 WIB on `payment.opensAt`. `early` opens it at any time, and
 * is only ever true on staging's development deployment (`LEAGUE_PAYMENT_TEST`, see the README).
 */
export function paymentOpen(now: number, early = false) {
  return early || now >= startOfDay(techLeagueFees.payment.opensAt);
}

/** The deadline to pay for a team that registers at `now`: 23.59.59 WIB on the last day of the payment window. */
export function payByFor(now: number) {
  const day = new Date(now + 7 * 3600000).toISOString().slice(0, 10);
  return startOfDay(day) + techLeagueFees.payment.windowDays * 86400000 - 1;
}

/**
 * A registered team's deadline to pay: the one stored when it registered, else, for a team that registered before
 * payment opened, the end of `payment.payByBeforeOpen`, WIB.
 */
export function payByOf(lock: { payBy?: number }) {
  return lock.payBy ?? endOfDay(techLeagueFees.payment.payByBeforeOpen);
}

/** The competition as one `Event`, from registration opening to the awarding, the last timeline item. */
export function techLeagueJsonLd() {
  const url = techLeague.url;
  const last = techLeague.timeline[techLeague.timeline.length - 1];
  return {
    "@context": "https://schema.org",
    "@type": "Event",
    "@id": `${url}#event`,
    name: "Tech League GDGoC IPB 2026/27",
    description: techLeague.description,
    url,
    image: `${siteUrl}/brand/og-image.jpg`,
    inLanguage: "id",
    startDate: techLeague.registration.opensAt,
    endDate: "end" in last ? last.end : last.start,
    eventStatus: "https://schema.org/EventScheduled",
    // Online until the awarding venue is confirmed. Then switch to MixedEventAttendanceMode and add a `Place` with the
    // venue's address next to the VirtualLocation.
    eventAttendanceMode: "https://schema.org/OnlineEventAttendanceMode",
    location: { "@type": "VirtualLocation", url },
    organizer: { "@type": "Organization", "@id": organizationId, name: "GDGoC IPB University", url: `${siteUrl}/` },
  };
}
