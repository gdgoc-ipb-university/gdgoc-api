import { bankLabel, vaBanks } from "./league-payment";
import { leagueTracks, priceLabel } from "./league-team";
import { startOfDay } from "./schedule";
import { techLeagueFees } from "./tech-league";

// The Tech League payment log for staff (#838): its two views and the filters both share, as the URL and
// `convex/leaguePaymentLog.ts` read them.

export const logKinds = ["locked", "claimed", "created", "failed", "timedOut", "webhook", "paid", "expired", "markedPaid", "payByExtended", "withdrawn"] as const;
export type LogKind = (typeof logKinds)[number];
export const logKindLabels: Record<LogKind, string> = {
  locked: "Daftar", claimed: "Mulai bayar", created: "Kode dibuat", failed: "Gagal", timedOut: "Tanpa jawaban", webhook: "Webhook",
  paid: "Lunas", expired: "Kedaluwarsa", markedPaid: "Tandai lunas", payByExtended: "Batas bayar diperpanjang", withdrawn: "Tim mundur",
};

/** Grouped by team, the default, or every event in time order. */
export const logViews = ["tim", "semua"] as const;
export type LogView = (typeof logViews)[number];
export const logViewLabels: Record<LogView, string> = { tim: "Per tim", semua: "Semua kejadian" };

/** A team's payment now: paid (an attempt or the import), waiting, its latest attempt expired or failed, or none yet. */
export const logStatuses = ["all", "paid", "waiting", "expired", "failed", "none"] as const;
export type LogStatus = (typeof logStatuses)[number];
export const logStatusLabels: Record<LogStatus, string> = { all: "Semua", paid: "Lunas", waiting: "Menunggu", expired: "Kedaluwarsa", failed: "Gagal", none: "Belum bayar" };

/** How an event's attempt is paid: QRIS, a virtual account at any or one bank, or staff's transfer. */
export const logMethods = ["all", "qris", "va", ...vaBanks.map((bank) => `va:${bank.code}`), "transfer"] as readonly string[];
export const logMethodLabel = (method: string) =>
  method === "all" ? "Semua cara" : method === "qris" ? "QRIS" : method === "va" ? "Virtual account" : method === "transfer" ? "Transfer manual"
    : `VA ${vaBanks.find((bank) => `va:${bank.code}` === method)?.label ?? method.slice(3).toUpperCase()}`;

export const logWaves = ["all", ...techLeagueFees.waves.map((wave) => wave.key)] as readonly string[];
export const logTracks = ["all", ...leagueTracks.map((track) => track.key)] as readonly string[];
/** "Hanya masalah": failures, mismatches, webhooks no attempt knows, second payments, and expiries no payment followed. */
export const logProblemFilters = ["all", "only"] as const;

export const logProblems = ["failed", "mismatch", "unmatched", "twice", "expired"] as const;
export type LogProblem = (typeof logProblems)[number];
export const logProblemLabels: Record<LogProblem, string> = {
  failed: "Gagal", mismatch: "Jumlah berbeda", unmatched: "Tanpa percobaan", twice: "Dibayar dua kali", expired: "Kedaluwarsa, belum bayar",
};

/** Every WIB day the date filter takes, "" for none, from payment opening to well past the last deadline. */
export const logDays: readonly string[] = ["", ...Array.from({ length: 84 }, (_, index) => new Date(Date.UTC(2026, 11, 7 + index)).toISOString().slice(0, 10))];

export type LogFilters = {
  search: string; kind: "all" | LogKind; status: LogStatus; method: string; wave: string; track: string; from: string; to: string; problems: (typeof logProblemFilters)[number];
};
export const noLogFilters: LogFilters = { search: "", kind: "all", status: "all", method: "all", wave: "all", track: "all", from: "", to: "", problems: "all" };

const oneOf = <T extends string>(values: readonly T[], value: string): T => (values.includes(value as T) ? value : values[0]) as T;

/** Filters as the server takes them: anything it doesn't know reads as no filter. */
export function logFiltersFrom(raw: Record<keyof LogFilters, string>): LogFilters {
  return {
    search: raw.search.trim().slice(0, 80), kind: oneOf(["all", ...logKinds], raw.kind), status: oneOf(logStatuses, raw.status), method: oneOf(logMethods, raw.method),
    wave: oneOf(logWaves, raw.wave), track: oneOf(logTracks, raw.track), from: oneOf(logDays, raw.from), to: oneOf(logDays, raw.to), problems: oneOf(logProblemFilters, raw.problems),
  };
}

/** The filters that pick events rather than teams: what happened, how it was paid, and when. */
export const filtersEvents = (filters: LogFilters) => filters.kind !== "all" || filters.method !== "all" || Boolean(filters.from || filters.to);

/** The WIB days `from` and `to` as a time range, end exclusive; either may be open. Swapped when given backwards. */
export function dayRange(from: string, to: string) {
  const [first, last] = from && to && from > to ? [to, from] : [from, to];
  return { start: first ? startOfDay(first) : 0, end: last ? startOfDay(last) + 86_400_000 : 8.64e15 };
}

/** Whether an event's attempt was paid by `method`, as the filter writes it. */
export function paidBy(event: { method?: string; bank?: string }, method: string) {
  if (method === "all") return true;
  if (method.startsWith("va:")) return event.method === "va" && event.bank === method.slice(3);
  return event.method === method;
}

// ——— How the log reads to staff ———

export type LogActor = "captain" | "staff" | "ngonlenin" | "system";
export type LogSource = "captain" | "staff" | "api" | "webhook" | "poll" | "backfill";
export const logActorLabels: Record<LogActor, string> = { captain: "Kapten", staff: "Panitia", ngonlenin: "Ngonlenin", system: "Sistem" };
/** Where an event came from: the captain's or staff's own press, Ngonlenin's answer, its webhook, the minute check, or stored rows. */
export const logSourceLabels: Record<LogSource, string> = {
  captain: "Dashboard Peserta", staff: "Dasbor panitia", api: "Jawaban API", webhook: "Webhook", poll: "Cek berkala", backfill: "Data tersimpan",
};
export const webhookOutcomeLabels: Record<string, string> = {
  received: "diterima", paid: "lunas", unconfirmed: "belum terkonfirmasi", mismatch: "jumlah berbeda", unmatched: "tidak cocok dengan percobaan mana pun",
  ignored: "bukan untuk Tech League", duplicate: "kiriman ulang",
};

/** The facts an event's sentence reads, as `leaguePaymentLog.events` and `.timeline` give them. */
export type LogEventFacts = {
  kind: LogKind; at: number; actor: LogActor; source: LogSource; amount: number | null; price: number | null; amountRead: number | null; method: string | null;
  bank: string | null; wave: string | null; vaNumber: string | null; expiresAt: number | null; payBy: number | null; payByBefore: number | null;
  webhookOutcome: string | null; problem: LogProblem | null;
};

const wibShort = new Intl.DateTimeFormat("id-ID", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Asia/Jakarta" });
const wibClock = new Intl.DateTimeFormat("id-ID", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Asia/Jakarta" });
const wibDay = new Intl.DateTimeFormat("id-ID", { day: "numeric", month: "numeric", year: "numeric", timeZone: "Asia/Jakarta" });
/** "9 Des 2026 20.00 WIB". */
export const logTimeLabel = (time: number) => `${wibShort.format(time).replace(",", "")} WIB`;
/** "21.05 WIB" on the same WIB day as `from`, else with its day. */
const laterLabel = (time: number, from: number) => wibDay.format(time) === wibDay.format(from) ? `${wibClock.format(time)} WIB` : logTimeLabel(time);
/** A wave's name; the extension wave has no fee of its own. */
export const logWaveLabel = (key: string) => techLeagueFees.waves.find((wave) => wave.key === key)?.label ?? (key === "extension" ? "Gelombang perpanjangan" : key);
const methodName = (event: Pick<LogEventFacts, "method" | "bank">) =>
  event.method === "qris" ? "QRIS" : event.method === "va" ? `VA ${bankLabel(event.bank)}` : event.method === "transfer" ? "transfer bank" : null;
const line = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" · ");

/**
 * What happened, in a line staff read at a glance: "Ngonlenin membuat kode QRIS · Rp71.281 · kedaluwarsa 21.05 WIB".
 * The reason, the problem and who acted are shown beside it.
 */
export function logEventText(event: LogEventFacts) {
  const amount = event.amount !== null && priceLabel(event.amount);
  const read = event.amountRead !== null && `terbaca ${priceLabel(event.amountRead)}`;
  const method = methodName(event);
  switch (event.kind) {
    case "locked":
      return line("Kapten menekan Daftar", event.wave && logWaveLabel(event.wave), event.price !== null && priceLabel(event.price), event.payBy !== null && `bayar paling lambat ${logTimeLabel(event.payBy)}`);
    case "claimed": return line(method ? `Kapten mulai membayar lewat ${method}` : "Kapten mulai membayar", amount);
    case "created":
      return line(`Ngonlenin membuat ${event.method === "va" ? `${method}${event.vaNumber ? ` ${event.vaNumber}` : ""}` : `kode ${method ?? "pembayaran"}`}`, amount, event.expiresAt !== null && `kedaluwarsa ${laterLabel(event.expiresAt, event.at)}`);
    case "failed":
      return event.problem === "mismatch" ? line("Ngonlenin mencatat jumlah yang berbeda", read, amount && `seharusnya ${amount}`)
        : event.actor === "system" ? "Pembayaran tidak dibuat" : event.source === "api" ? "Ngonlenin gagal membuat pembayaran" : "Ngonlenin menyatakan pembayaran gagal";
    case "timedOut": return "Ngonlenin tidak menjawab; percobaan ditandai gagal";
    case "webhook": return line(`Webhook Ngonlenin: ${webhookOutcomeLabels[event.webhookOutcome ?? ""] ?? "diterima"}`, read);
    case "paid": return line("Lunas", amount, method, event.source === "webhook" ? "dikonfirmasi webhook" : event.source === "poll" ? "dikonfirmasi cek berkala" : null);
    case "expired": return line(event.actor === "ngonlenin" ? "Ngonlenin menyatakan kode kedaluwarsa" : "Kode kedaluwarsa tanpa dibayar", method);
    case "markedPaid": return line("Panitia menandai lunas", amount, method);
    case "payByExtended":
      return event.payByBefore !== null && event.payBy !== null ? `Batas bayar diperpanjang dari ${logTimeLabel(event.payByBefore)} menjadi ${logTimeLabel(event.payBy)}` : "Batas bayar diperpanjang";
    case "withdrawn": return "Pengunduran diri tim dikonfirmasi panitia";
  }
}
