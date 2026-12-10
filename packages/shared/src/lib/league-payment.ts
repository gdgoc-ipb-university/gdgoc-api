import { teamCodeFrom } from "./league-team";
import { techLeagueFees, waveOf, type LeagueWave } from "./tech-league";

// Registration payment for Tech League teams (#461, PRD 8.4): one row per attempt in `leaguePayments`, and the team's
// paid state read from those rows. Ngonlenin's API is `ngonlenin.ts`; the claim and the calls are `convex/leaguePayments.ts`.

export type PaymentMethod = "qris" | "va";
/** Every attempt's method: QRIS or a virtual account through Ngonlenin, or a backup bank transfer staff mark paid. */
export type AttemptMethod = PaymentMethod | "transfer";
export type PaymentStatus = "claimed" | "pending" | "paid" | "expired" | "failed";
export type PaymentVia = "webhook" | "poll" | "staff";

/**
 * The virtual account banks offered on Ngonlenin's old API. Ngonlenin lists bjb and BSI as well, but its gateway,
 * AsteriPay, has no virtual account channel for either, so a payment with them would fail. The merchant API takes
 * only `merchantApiBanks` (#755).
 */
export const vaBanks = [
  { code: "bca", label: "BCA" },
  { code: "bni", label: "BNI" },
  { code: "bri", label: "BRI" },
  { code: "mandiri", label: "Mandiri" },
  { code: "permata", label: "Permata" },
  { code: "cimb", label: "CIMB Niaga" },
] as const;
export type VaBank = (typeof vaBanks)[number]["code"];

export const merchantApiBanks: readonly VaBank[] = ["bni", "bri", "mandiri", "permata"];
/** The banks Ngonlenin's API takes: all of `vaBanks` on the old API, `merchantApiBanks` on the merchant API. */
export const vaBanksFor = (api: "v1" | "merchant"): readonly VaBank[] => api === "merchant" ? merchantApiBanks : vaBanks.map((bank) => bank.code);
export const isVaBank = (code: string, api: "v1" | "merchant" = "v1"): code is VaBank => (vaBanksFor(api) as readonly string[]).includes(code);
export const bankLabel = (code: string | null | undefined) => vaBanks.find((bank) => bank.code === code)?.label ?? code?.toUpperCase() ?? "";

export const methodLabels: Record<AttemptMethod, string> = { qris: "QRIS", va: "Virtual account", transfer: "Transfer bank (manual)" };
export const statusLabels: Record<PaymentStatus, string> = { claimed: "Dibuat", pending: "Menunggu dibayar", paid: "Lunas", expired: "Kedaluwarsa", failed: "Gagal" };
export const viaLabels: Record<PaymentVia, string> = { webhook: "Webhook", poll: "Cek berkala", staff: "Panitia" };

/**
 * How long a claim may wait for Ngonlenin's answer. The call itself gives up after 30 seconds; a claim still waiting
 * after this means the action died, so its outcome is unknown. It blocks a new attempt only this long.
 */
export const claimTimeoutMs = 2 * 60_000;
/** Ngonlenin's default expiry, for a virtual account whose answer leaves `expiresAt` out. */
export const defaultExpiryMs = 60 * 60_000;
/**
 * How long a QRIS code can be paid (#675, #834). Neither of Ngonlenin's APIs says: both read AsteriPay's
 * `TransactionExpiryDate`, which QRIS lacks. AsteriPay's QRIS code lives 5 minutes, as Ngonlenin (Kirana) confirmed on
 * 9 December 2026 (2.5 minutes before, from Aldio's reading on 7 December), so the team home counts down from
 * Ngonlenin's answer; an expiry Ngonlenin does send wins.
 */
export const qrisLifetimeMs = 300_000;

/**
 * "Perpanjang batas bayar" (#835): staff move a team's deadline to pay by whole days, at most `maxDays` at a time, and
 * "Perpanjang semua" sends the teams it extends `batch` at a time.
 */
export const payByExtension = { maxDays: 14, batch: 100 } as const;
/**
 * After a payment expires it is still read each minute for this long, then marked expired, so a payment the gateway
 * confirms late, after the captain already has a new code, still counts (#675).
 */
export const lateReadsMs = 10 * 60_000;
/** The most Ngonlenin payments a team may start in any hour, a new code included (#675). */
export const maxAttemptsPerHour = 8;

/**
 * Every team's registration fee on staging, with `LEAGUE_PAYMENT_TEST` set on the development deployment, so payments
 * can be tried there. Ngonlenin has no sandbox: staging has its own live merchant, so these are real payments, kept to
 * the minimum whatever the wave's price. The payment service fee comes on top, as in production, so staging runs the
 * same breakdown and the same paid check.
 */
export const testAmount = 1_000;

/**
 * The team's registration fee (D22): the price "Daftar" locked, or, when it locked a null price, that wave's price once
 * set. Under `test` (`LEAGUE_PAYMENT_TEST`), every team's is `testAmount` instead, whatever its price, and pages mark it
 * as the test price. The payment service fee is on top of it (`chargeFor`).
 */
export function amountDue(lock: { wave: LeagueWave; price: number | null }, test = false) {
  return test ? testAmount : lock.price ?? waveOf(lock.wave).price;
}

/** A payment's three amounts: the registration fee, the payment service fee on top of it, and the total paid. */
export type Charge = { price: number; fee: number; total: number };

/**
 * What reaches the chapter from a payment of `total` by `method`: the total less Ngonlenin's platform fee and the
 * gateway's fee, each worked out as Ngonlenin works it out when the payment is paid (`techLeagueFees.service`).
 */
export function netOf(total: number, method: PaymentMethod) {
  const { platformPercent, gateway } = techLeagueFees.service;
  const fee = gateway[method];
  const gatewayFee = fee.type === "fixed" ? fee.amount : Math.round(total * fee.amount);
  return total - Math.round((total * platformPercent) / 100) - gatewayFee;
}

/**
 * What a team pays for a registration fee of `price` by `method` (#611): the smallest total that nets the price, the
 * difference being the payment service fee. Rounding moves each fee by at most half a rupiah, so no total below the
 * rates' own estimate less a rupiah can net the price; the search starts there and goes up a rupiah at a time. The net
 * grows by at most a rupiah per rupiah of total, so the first total to reach the price nets the price exactly.
 */
export function chargeFor(price: number, method: PaymentMethod): Charge {
  const { platformPercent, gateway } = techLeagueFees.service;
  const fee = gateway[method];
  const [rate, fixed] = fee.type === "fixed" ? [0, fee.amount] : [fee.amount, 0];
  let total = Math.floor((price + fixed - 1) / (1 - platformPercent / 100 - rate));
  while (netOf(total, method) < price) total += 1;
  return { price, fee: total - price, total };
}

/**
 * A stored attempt's amounts. `amount` is the total, what Ngonlenin was asked for; staff's "Tandai lunas" and an
 * attempt from before the service fee have no fee, so their whole amount is the registration fee.
 */
export function chargeOf(row: { amount: number; price?: number; fee?: number }): Charge {
  return { price: row.price ?? row.amount, fee: row.fee ?? 0, total: row.amount };
}

/**
 * Whether an attempt still holds the team's one active payment at `now`: a claim waiting for Ngonlenin, until it times
 * out, or a payment to pay until it expires.
 */
export function isLive(attempt: { status: PaymentStatus; createdAt: number; expiresAt?: number | null }, now: number) {
  if (attempt.status === "claimed") return now < attempt.createdAt + claimTimeoutMs;
  return attempt.status === "pending" && attempt.expiresAt != null && now < attempt.expiresAt;
}

/** Our reference for an attempt: "TL" and 18 letters and digits without look-alikes, about 89 bits, from `bytes`. */
export function paymentReferenceFrom(bytes: Uint8Array) {
  const code = teamCodeFrom(bytes, 18);
  return code && `TL${code}`;
}

/**
 * A new reference. It goes to Ngonlenin as `externalId`, which becomes the gateway's `RefNo` (at most 30 characters,
 * dashes removed) and is how Ngonlenin matches the gateway's callback, so it must never repeat or be guessable, and it
 * is never the team code (#192).
 */
export function newPaymentReference() {
  for (;;) {
    const reference = paymentReferenceFrom(crypto.getRandomValues(new Uint8Array(36)));
    if (reference) return reference;
  }
}

export const paymentReferencePattern = /^TL[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{18}$/;
