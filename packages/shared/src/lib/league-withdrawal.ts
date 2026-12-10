import { berkasFolder } from "./league-categories";
import { maxReasonLength } from "./league-document";
import type { FileField } from "./league-submission";
import { registrationState } from "./league-team";

// Withdrawing from Tech League once a team is registered (#589): a member leaves their team, or the captain withdraws
// the whole team, each with a signed statement the committee confirms. Before a team is registered, "Keluar dari tim"
// needs none of this. Since #672 (D28) the captain may also ask the committee to remove a member, with a reason and a
// signed statement. The requests, the upload and the staff decision are `convex/leagueWithdrawals.ts`.

export type WithdrawalKind = "member" | "team" | "removal";
/** A withdrawal the participant asks for themselves: leaving, or the captain withdrawing the team. */
export type OwnWithdrawalKind = Exclude<WithdrawalKind, "removal">;
/** Where a request stands: its statement still uploading, waiting for the committee, decided, or taken back. */
export type WithdrawalState = "pending" | "rejected" | "waiting" | "confirmed" | "refused" | "cancelled";

/**
 * The two withdrawals: the button's words, and Program & Development's template for the statement with the title they
 * give it. The templates are in P&D's view-only berkas folder (ipb.link/berkas-tech-league, "Surat Pernyataan"), which
 * both link to, so P&D can replace a document there without a change here (#656).
 */
export const leagueWithdrawals: Record<OwnWithdrawalKind, { label: string; template: string; templateTitle: string; who: string }> = {
  member: { label: "Mengundurkan diri dari tim", template: berkasFolder, templateTitle: "Template Surat Pernyataan Pengunduran Diri Anggota Tim", who: "anggota" },
  team: { label: "Tim mengundurkan diri", template: berkasFolder, templateTitle: "Template Surat Pernyataan Pengunduran Tim", who: "tim" },
};

/** The signed statement: one PDF, at most 2 MB, from the template. */
export const withdrawalStatement: FileField = {
  key: "pernyataan", kind: "file", label: "Surat pernyataan pengunduran diri", hint: "Isi template panitia, tanda tangani, lalu simpan sebagai PDF.", required: true, formats: ["pdf"], maxBytes: 2 * 1024 * 1024,
};

/**
 * Program & Development's template for the captain's statement asking to remove a member (#672, D28). P&D has not
 * published one yet: set its link here once they do. Until then the form says what the statement must hold.
 */
export const removalTemplate: string | null = null;
/** The captain asking the committee to remove a member of a registered team: the words, and the statement's rule. */
export const captainRemoval = {
  label: "Keluarkan", title: "Pengeluaran anggota", templateTitle: "Template Surat Pernyataan Pengeluaran Anggota Tim", template: removalTemplate,
  statement: {
    ...withdrawalStatement, label: "Surat pernyataan pengeluaran anggota",
    hint: removalTemplate ? withdrawalStatement.hint : "Tulis nama anggota yang dikeluarkan, alasannya, dan tanda tanganmu sebagai kapten, lalu simpan sebagai PDF.",
  } satisfies FileField,
};

export const withdrawalLabels: Record<Exclude<WithdrawalState, "pending" | "rejected">, string> = {
  waiting: "Menunggu konfirmasi panitia", confirmed: "Dikonfirmasi", refused: "Ditolak", cancelled: "Dibatalkan",
};
/** What a withdrawn team is called, on Dashboard Peserta and for staff. */
export const withdrawnLabel = "Mengundurkan diri";
/** The fee rule the guidebooks state, said in both forms. */
export const noRefund = "Biaya pendaftaran dan biaya layanan pembayaran tidak dikembalikan.";
/** The longest reason staff write when refusing a request, as for a document asked again. */
export const maxRefusalLength = maxReasonLength;
/** How many statements one team may start uploading in an hour. */
export const withdrawalLimits = { uploadsPerHour: 10, windowMs: 3_600_000 } as const;

/**
 * Whether a team is locked: "Daftar" pressed and its deadline to pay not passed, or paid. A locked team's members leave
 * only through a withdrawal the committee confirms; before that, "Keluar dari tim" and the captain's "Keluarkan" work.
 */
export function teamLocked(team: Parameters<typeof registrationState>[0], now: number) {
  const state = registrationState(team, now);
  return state === "pending" || state === "paid";
}

/** The name staff download a statement under: the team's internal code, the kind, and who asked or who is removed. */
export const withdrawalFileName = (code: string, kind: WithdrawalKind, member: string) =>
  `${code}_${{ team: "PENGUNDURAN-TIM", member: "PENGUNDURAN-ANGGOTA", removal: "PENGELUARAN-ANGGOTA" }[kind]}_${member.trim().replace(/\s+/g, "-")}.pdf`;
