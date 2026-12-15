import { opensAtTime, startOfDay } from "./schedule";

// Deadlines on the league's team home (#459), as PRD section 10 writes them: "Rabu, 6 Januari 2027, 20.00 WIB", with
// "21.00 di perangkatmu" when the device is not on WIB. The server's clock decides every deadline; these only show them.

const wibDay = new Intl.DateTimeFormat("id-ID", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Jakarta" });
const clockIn = (timeZone: string) => new Intl.DateTimeFormat("id-ID", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone });
const dayIn = (timeZone: string) => new Intl.DateTimeFormat("id-ID", { weekday: "long", day: "numeric", month: "long", timeZone });

/** The last millisecond of a YYYY-MM-DD day, WIB, which reads as 23.59. */
export const endOfDay = (date: string) => startOfDay(date) + 86400000 - 1;

/** When a page is rendered, for a clock on it to start from until the browser's own takes over (`useMinute`). */
export const renderTime = () => Date.now();

/**
 * A window's close as a staging switch gives it (`LEAGUE_SUBMISSIONS_CLOSES_AT`, see the README): an ISO date-time with
 * its offset, "2026-12-08T15:00:00+07:00", as a time. Null when unset or not exactly that shape, so a typo never moves
 * a deadline.
 */
export function closeOverride(value: string | undefined): number | null {
  const text = value?.trim() ?? "";
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/.test(text)) return null;
  const time = Date.parse(text);
  return Number.isFinite(time) ? time : null;
}

/** "Rabu, 9 Desember 2026, 23.59 WIB". */
export function wibLabel(time: number) {
  return `${wibDay.format(time)}, ${clockIn("Asia/Jakarta").format(time)} WIB`;
}

/** "Kamis, 10 Desember 2026, pukul 10.00 WIB": `wibLabel` inside a sentence. */
export function wibAtLabel(time: number) {
  return `${wibDay.format(time)}, pukul ${clockIn("Asia/Jakarta").format(time)} WIB`;
}

/** "00.44 WIB" when `time` falls on the same WIB day as `now`, as a payment code's expiry mostly does; else `wibLabel`. */
export function wibTimeLabel(time: number, now: number) {
  const day = dayIn("Asia/Jakarta");
  return day.format(time) === day.format(now) ? `${clockIn("Asia/Jakarta").format(time)} WIB` : wibLabel(time);
}

/** When a window of YYYY-MM-DD days opens and when it closes, WIB: "Rabu, 6 Januari 2027, 23.59 WIB" (#460). */
export function windowLabels(window: { opensAt: string; opensTime?: string; closesAt: string }) {
  return { opens: wibLabel(opensAtTime(window)), closes: wibLabel(endOfDay(window.closesAt)) };
}

/** The same moment on a device that is not on WIB: "00.59 di perangkatmu", with the day when it differs. Null on WIB. */
export function deviceLabel(time: number, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const [day, clock] = [dayIn(timeZone).format(time), clockIn(timeZone).format(time)];
  const sameDay = day === dayIn("Asia/Jakarta").format(time);
  if (sameDay && clock === clockIn("Asia/Jakarta").format(time)) return null;
  return `${sameDay ? "" : `${day}, `}${clock} di perangkatmu`;
}

/** "2 hari 5 jam lagi", "3 jam 12 menit lagi", "12 menit lagi" or "kurang dari 1 menit lagi"; null once it has passed. */
export function countdownLabel(target: number, now: number) {
  if (target <= now) return null;
  const minutes = Math.floor((target - now) / 60000);
  const [days, hours, rest] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60), minutes % 60];
  if (days) return `${days} hari${hours ? ` ${hours} jam` : ""} lagi`;
  if (hours) return `${hours} jam${rest ? ` ${rest} menit` : ""} lagi`;
  return rest ? `${rest} menit lagi` : "kurang dari 1 menit lagi";
}
