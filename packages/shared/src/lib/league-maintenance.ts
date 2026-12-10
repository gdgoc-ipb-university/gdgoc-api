import { closeOverride, wibAtLabel, wibLabel, wibTimeLabel } from "./league-time";

// Tech League maintenance: a switch on the Convex deployment that pauses team registration, payment, or both, for a
// while, without a release. `convex/league.ts` reads it and refuses the paused mutations; the league pages show it in
// a popup (`components/league/maintenance.tsx`), and a notice before it starts.

export const maintenanceParts = ["registration", "payment"] as const;
export type MaintenancePart = (typeof maintenanceParts)[number];

/** How the pause is described (#826): maintenance (the default), or a break the committee planned. */
export const maintenanceKinds = ["pemeliharaan", "jeda"] as const;
export type MaintenanceKind = (typeof maintenanceKinds)[number];

/** What is paused, from when (null: now) until when (null: until the switch is turned off), and its wording. */
export type LeagueMaintenance = { parts: MaintenancePart[]; from: number | null; until: number | null; kind: MaintenanceKind };

/**
 * Reads the switch from the deployment's variables:
 * - `LEAGUE_MAINTENANCE`: the paused parts, comma-separated: `registration`, `payment`, or `all` for both. Unset or
 *   empty means nothing is paused; unknown words are ignored.
 * - `LEAGUE_MAINTENANCE_FROM` (#826): when the pause starts by itself, an ISO date-time with its offset
 *   ("2026-12-10T01:00:00+07:00"). Unset or not a date-time: it starts now.
 * - `LEAGUE_MAINTENANCE_UNTIL`: when the pause ends by itself, read the same way. Unset or not a date-time: until
 *   `LEAGUE_MAINTENANCE` is removed.
 * - `LEAGUE_MAINTENANCE_KIND` (#826): `pemeliharaan` (the default) or `jeda`, how the pages and the refusal word it.
 * Null when nothing is paused.
 */
export function maintenanceFrom(env: { LEAGUE_MAINTENANCE?: string; LEAGUE_MAINTENANCE_FROM?: string; LEAGUE_MAINTENANCE_UNTIL?: string; LEAGUE_MAINTENANCE_KIND?: string }): LeagueMaintenance | null {
  const words = (env.LEAGUE_MAINTENANCE ?? "").split(",").map((word) => word.trim().toLowerCase()).filter(Boolean);
  const parts = words.includes("all") ? [...maintenanceParts] : maintenanceParts.filter((part) => words.includes(part));
  const kind = maintenanceKinds.find((item) => item === env.LEAGUE_MAINTENANCE_KIND?.trim().toLowerCase()) ?? "pemeliharaan";
  return parts.length ? { parts, from: closeOverride(env.LEAGUE_MAINTENANCE_FROM), until: closeOverride(env.LEAGUE_MAINTENANCE_UNTIL), kind } : null;
}

/** The parts paused at `now`: none before `from` or once `until` has passed. */
export function pausedAt(maintenance: LeagueMaintenance | null, now: number): MaintenancePart[] {
  if (!maintenance || ((maintenance.from ?? null) !== null && now < maintenance.from!) || (maintenance.until !== null && now >= maintenance.until)) return [];
  return maintenance.parts;
}

/** The parts a pause will hold once `from` comes, at `now` before it (#826); none otherwise, or when it would end first. */
export function upcomingAt(maintenance: LeagueMaintenance | null, now: number): MaintenancePart[] {
  if (!maintenance || (maintenance.from ?? null) === null || now >= maintenance.from! || (maintenance.until !== null && maintenance.until <= maintenance.from!)) return [];
  return maintenance.parts;
}

const partLabel: Record<MaintenancePart, string> = { registration: "pendaftaran tim", payment: "pembayaran" };

/** "pendaftaran tim dan pembayaran" */
export function pausedLabel(parts: MaintenancePart[]) {
  return parts.map((part) => partLabel[part]).join(" dan ");
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The popup's words for each kind: its title and what it says is paused. */
export function maintenanceWording(parts: MaintenancePart[], kind: MaintenanceKind = "pemeliharaan") {
  const what = `${capital(pausedLabel(parts))} Tech League`;
  return kind === "jeda"
    ? { title: "Jeda terjadwal", body: `${what} dijeda sesuai jadwal panitia. Bagian lain tetap bisa dibuka seperti biasa.` }
    : { title: "Sedang pemeliharaan", body: `${what} dijeda sebentar selama kami merapikan sistem. Bagian lain tetap bisa dibuka seperti biasa.` };
}

/** What a refused mutation says: what is paused, in the switch's wording, and when it comes back. */
export function maintenanceMessage(parts: MaintenancePart[], until: number | null, kind: MaintenanceKind = "pemeliharaan") {
  const state = `${capital(pausedLabel(parts))} Tech League sedang ${kind === "jeda" ? "dijeda" : "dalam pemeliharaan"}`;
  return until !== null ? `${state} sampai ${wibLabel(until)}. Coba lagi setelah itu.` : `${state}. Coba lagi nanti.`;
}

/**
 * The notice before a pause starts (#826): "Pembayaran akan dijeda mulai Kamis, 10 Desember 2026, pukul 01.00 WIB
 * sampai pukul 03.00 WIB.", naming the end's day only when it is another.
 */
export function upcomingMessage(maintenance: LeagueMaintenance) {
  const what = capital(pausedLabel(maintenance.parts));
  const why = maintenance.kind === "jeda" ? "" : " untuk pemeliharaan";
  const { from, until } = maintenance;
  const sameDay = until !== null && wibTimeLabel(until, from!) !== wibLabel(until);
  const end = until === null ? "" : ` sampai ${sameDay ? `pukul ${wibTimeLabel(until, from!)}` : wibAtLabel(until)}`;
  return `${what} akan dijeda${why} mulai ${wibAtLabel(maintenance.from!)}${end}.`;
}
