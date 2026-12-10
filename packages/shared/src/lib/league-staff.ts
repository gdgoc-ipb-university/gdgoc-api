import type { PaymentStatus } from "./league-payment";
import { registrationLabels, standingLabels, type RegistrationState, type TeamStanding } from "./league-team";

// The Tech League staff page (#684): its tabs, the Tim tab's filters and its order, shared by the page and
// `convex/leagueStaff.ts`.

/** The page's tabs, as `?tab=` holds them; the first is the default. */
export const staffTabs = ["tim", "pembayaran", "log", "karya", "pengunduran"] as const;
export type StaffTab = (typeof staffTabs)[number];
export const staffTabLabels: Record<StaffTab, string> = { tim: "Tim", pembayaran: "Pembayaran", log: "Log pembayaran", karya: "Karya", pengunduran: "Pengunduran diri" };

/** The Tim tab's registration filter, every team first, then the states in the order a team moves through them. */
export const registrationFilters = ["all", "pending", "lapsed", "paid", "none"] as const satisfies readonly ("all" | RegistrationState)[];
export type RegistrationFilter = (typeof registrationFilters)[number];
export const registrationFilterLabels: Record<RegistrationFilter, string> = { all: "Semua tim", ...registrationLabels };

/** The Pembayaran tab's status filter (#787): every attempt, then paid, waiting (made or waiting to be paid), expired and failed. */
export const paymentFilters = ["all", "paid", "waiting", "expired", "failed"] as const;
export type PaymentFilter = (typeof paymentFilters)[number];
export const paymentFilterLabels: Record<PaymentFilter, string> = { all: "Semua", paid: "Lunas", waiting: "Menunggu", expired: "Kedaluwarsa", failed: "Gagal" };
export const inPaymentFilter = (status: PaymentStatus, filter: PaymentFilter) =>
  filter === "all" || (filter === "waiting" ? status === "claimed" || status === "pending" : status === filter);

/** The Pengunduran diri tab's filter (#685): every request first, then each state a request moves through. */
export const withdrawalFilters = ["all", "waiting", "confirmed", "refused"] as const;
export type WithdrawalFilter = (typeof withdrawalFilters)[number];
export const withdrawalFilterLabels: Record<WithdrawalFilter, string> = { all: "Semua", waiting: "Menunggu", confirmed: "Dikonfirmasi", refused: "Ditolak" };

export const standingFilters = ["all", "complete", "forming", "flagged"] as const satisfies readonly ("all" | TeamStanding)[];
export type StandingFilter = (typeof standingFilters)[number];
export const standingFilterLabels: Record<StandingFilter, string> = { all: "Semua", ...standingLabels };

/**
 * The Tim tab's order: a team whose captain asked to remove a member first, the oldest request at the top, since staff
 * decide those; then by track and name.
 */
export function compareStaffTeams(a: StaffTeamOrder, b: StaffTeamOrder) {
  if (a.removalSince !== b.removalSince) return a.removalSince === null ? 1 : b.removalSince === null ? -1 : a.removalSince - b.removalSince;
  return a.trackName.localeCompare(b.trackName) || a.name.localeCompare(b.name, "id", { numeric: true });
}
export type StaffTeamOrder = { name: string; trackName: string; removalSince: number | null };
