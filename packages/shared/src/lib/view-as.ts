/**
 * "Lihat sebagai" (#801, ADR 0024): staff holding `impersonate.view` see the site as a member, a Tech League participant
 * or a role, read-only, for a limited time, with a reason kept in the access log. Shared by the server and the start
 * dialog, so both check the reason the same way.
 */

/** How long a view may last before it ends by itself, in minutes; the start dialog offers these, 30 first chosen. No extending: for more time, end the view and start a new one with a new reason. */
export const viewAsLengths = [15, 30, 60] as const;
export type ViewAsLength = (typeof viewAsLengths)[number];
export const defaultViewAsLength: ViewAsLength = 30;

/** A reason is an incident or ticket note: long enough to mean something, short enough for one log line. */
export const reasonLimits = { min: 10, max: 300 } as const;

/** A reason as it is kept: one line, spaces collapsed. */
export function cleanReason(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

/** Why a reason can't be used yet, or null. */
export function reasonProblem(text: string) {
  const length = cleanReason(text).length;
  if (length < reasonLimits.min) return `Tulis alasannya, paling sedikit ${reasonLimits.min} karakter, misalnya nomor tiket atau masalah yang dilaporkan.`;
  if (length > reasonLimits.max) return `Alasan paling panjang ${reasonLimits.max} karakter.`;
  return null;
}

/**
 * The one exception to read-only (#810, ADR 0024): opening a Tech League file the viewed account can open. The server
 * checks it as that account and logs it under the staff account; the browser lets these through during a view.
 */
export const fileOpens = ["leagueUploads:download", "leagueDocuments:download", "leagueWithdrawals:download"] as const;
