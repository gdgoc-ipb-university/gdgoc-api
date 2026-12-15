import { endOfDay } from "./league-time";
import { rangeLabel, startOfDay, windowState } from "./schedule";
import { techLeagueFees, waveOpensAt, type LeagueWaveFee } from "./tech-league";

// The landing's price block (#463, PRD 8.1): every wave's fee per team, and the wave a team that registers now locks.
// It reads `techLeagueFees`, which Program & Development fill in; this file only shows them.

const wibDay = new Intl.DateTimeFormat("id-ID", { weekday: "long", day: "numeric", month: "long", timeZone: "Asia/Jakarta" });
const amount = new Intl.NumberFormat("id-ID");

/** A fee per team in rupiah, as Daftar writes it: "Rp150.000". */
export const rupiah = (price: number) => `Rp${amount.format(price)}`;

const lower = (label: string) => label.charAt(0).toLowerCase() + label.slice(1);

export type FeeRow = { key: LeagueWaveFee["key"]; label: string; start: string; dates: string; amount: string | null; state: "past" | "current" | "upcoming" };

/**
 * The price block at `now`, or null while it stays hidden: once the last wave has ended, and while the wave a team would
 * lock now (or the first, before registration opens) has no price yet. A wave runs from 00:00 WIB on its first day (the
 * first from 14.00 WIB, with registration) to 23.59 WIB on its last, the same days `waveAt` gives Daftar. `line` names that wave and when its price ends: "Harga
 * gelombang awal berlaku sampai Rabu, 9 Desember."
 */
export function feeBlock(now: number, waves: LeagueWaveFee[] = techLeagueFees.waves) {
  const index = waves.findIndex((wave) => windowState(now, { opensAt: wave.start, opensTime: wave.opensTime, closesAt: wave.end }) !== "closed");
  const wave = waves[index];
  if (!wave || wave.price === null) return null;
  const open = now >= waveOpensAt(wave);
  const until = wibDay.format(endOfDay(wave.end));
  // A wave that opens at its own time says so, as regular's 10.00 WIB on 10 December after the break (#825).
  const from = `${wibDay.format(startOfDay(wave.start))}${wave.opensTime ? ` pukul ${wave.opensTime.replace(":", ".")} WIB` : ""}`;
  const line = open ? `Harga ${lower(wave.label)} berlaku sampai ${until}.` : `Harga ${lower(wave.label)} berlaku mulai ${from} sampai ${until}.`;
  const rows: FeeRow[] = waves.map((item, at) => ({
    key: item.key, label: item.label, start: item.start, dates: rangeLabel(item.start, item.end),
    amount: item.price === null ? null : rupiah(item.price),
    state: at < index ? "past" : at === index && open ? "current" : "upcoming",
  }));
  return { line, rows };
}

/**
 * The last moment at or before `now` when the price block changed: a wave's start (`waveOpensAt`), or the end of its
 * last day. It stays the same between changes, so the browser can watch it without re-rendering every minute, and
 * `feeBlock(feeStageAt(now))` is `feeBlock(now)`.
 */
export function feeStageAt(now: number, waves: LeagueWaveFee[] = techLeagueFees.waves) {
  const changes = waves.flatMap((wave) => [waveOpensAt(wave), endOfDay(wave.end) + 1]);
  return Math.max(0, ...changes.filter((time) => time <= now));
}

/** The stage as the page renders it; the page is revalidated hourly, and the browser reads its own clock after. */
export function currentFeeStage(waves: LeagueWaveFee[] = techLeagueFees.waves) {
  return feeStageAt(Date.now(), waves);
}
