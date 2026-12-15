import { paymentOpen } from "./tech-league";

// Where a team stands with registration, apart from the rest of `league-team.ts` so the league landing's button (#460)
// reads it without the staff spreadsheet code. `league-team.ts` re-exports it.

export type RegistrationState = "none" | "pending" | "lapsed" | "paid";

/**
 * Where a team stands with registration (PRD 8.4): "Terdaftar" once paid, through a paid payment attempt (`paid`, #461)
 * or staff's import; "Menunggu pembayaran" while the lock from "Daftar" holds, or for an unpaid registration staff
 * imported from Program & Development's form (#183); "Batas bayar lewat" once the lock's deadline passed unpaid; else
 * "Belum terdaftar". Read on the caller's clock, so a lapse shows without a write.
 */
export function registrationState(team: { registration: { paid: boolean } | null; lock: { payBy: number } | null; paid?: object | null }, now: number): RegistrationState {
  if (team.paid || team.registration?.paid) return "paid";
  if (team.lock) return now <= team.lock.payBy ? "pending" : "lapsed";
  return team.registration ? "pending" : "none";
}

/**
 * Whether a team can pay on the league at `now` (#461): payment has opened (`techLeagueFees.payment.opensAt`) and the
 * deployment has Ngonlenin's API key, which `league.mine` gives as `paymentConfigured`. The key is the server's to know;
 * the day is read on the reader's clock, like the rest of the team home, since a Convex query that read the clock
 * would keep answering "not yet" after payment opens until something else changed. `test` is `league.mine`'s
 * `paymentTest` (`LEAGUE_PAYMENT_TEST` on staging's development deployment), which opens payment early.
 */
export function paymentReady(configured: boolean, now: number, test = false) {
  return configured && paymentOpen(now, test);
}
