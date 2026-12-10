import type { FileField, FileFormat } from "./league-submission";
import { fileFormats } from "./league-submission";
import { endOfDay, wibLabel } from "./league-time";
import { opensAtTime } from "./schedule";
import { techLeague } from "./tech-league";

// The registration documents every Tech League team member hands in on Dashboard Peserta's Dokumen section (#520, PRD
// 8.2), beside `leagueWorks`. Program & Development's guidebook drafts name the three documents; the window, the file
// rules and what "Diterima" needs are the maintainer's working answers of 6 December 2026 until Program & Development
// confirm them, so each is one value here. The uploads and the review are `convex/leagueDocuments.ts`.

const MB = 1024 * 1024;
const proof = (key: string, label: string, hint: string): FileField =>
  ({ key, kind: "file", label, hint, required: true, formats: ["jpg", "png", "pdf"], maxBytes: 2 * MB });

export const leagueDocuments = {
  /** Dokumen opens and closes with registration, on the server's clock. */
  window: techLeague.registration,
  /** One file of each kind per member. A screenshot is enough for the two Instagram proofs. */
  kinds: [
    proof("pelajar", "Bukti pelajar atau mahasiswa aktif", "Kartu pelajar, KTM, atau surat keterangan aktif. Foto atau pindaian yang terbaca."),
    proof("instagram", "Bukti mengikuti Instagram @gdgoc.ipb", "Tangkapan layar yang menunjukkan akun anggota mengikuti @gdgoc.ipb."),
    proof("twibbon", "Bukti unggahan twibbon", "Tangkapan layar unggahan twibbon Tech League di Instagram anggota, dengan @gdgoc.ipb ditandai."),
  ],
} as const;

export const documentKind = (key: string) => leagueDocuments.kinds.find((kind) => kind.key === key) ?? null;

/** Where a member's document stands with the committee; a kind with no file yet has none. */
export type DocumentReview = "waiting" | "accepted" | "again";
export const reviewLabels: Record<DocumentReview | "missing", string> = { missing: "Belum diunggah", waiting: "Menunggu pemeriksaan", accepted: "Diterima", again: "Diminta ulang" };
/** The longest reason a reviewer writes when asking for a document again. */
export const maxReasonLength = 300;

export type DocumentsWindow = "upcoming" | "open" | "closed";
export const documentsOpensAt = opensAtTime(leagueDocuments.window);
export const documentsClosesAt = endOfDay(leagueDocuments.window.closesAt);

/**
 * Whether documents can be uploaded at `now`: "open" from the moment registration opens (14.00 WIB on its first day) to
 * 23.59 WIB on its last.
 * `early` counts the days before as open (staging's `LEAGUE_TEAMS_OPEN`, which opens registration early there) and
 * `closesAt` is another close (staging's `LEAGUE_DOCUMENTS_CLOSES_AT`); production sets neither.
 */
export function documentsWindow(now: number, early = false, closesAt = documentsClosesAt): DocumentsWindow {
  if (now > closesAt) return "closed";
  return early || now >= documentsOpensAt ? "open" : "upcoming";
}

/** What the server and Dokumen say while nothing can be uploaded, naming the moment. */
export const documentsClosed = (state: Exclude<DocumentsWindow, "open">, closesAt = documentsClosesAt) =>
  state === "upcoming" ? `Unggahan dokumen dibuka ${wibLabel(documentsOpensAt)}.` : `Unggahan dokumen sudah ditutup pada ${wibLabel(closesAt)}.`;

/**
 * A team's documents in numbers, from each current member's review state per kind (null where nothing is uploaded).
 * `complete` is every document accepted, half of what "Diterima" needs (the other half is payment); `submitted` is
 * every document uploaded, whatever the committee has said about it.
 */
export function documentProgress(members: readonly (readonly (DocumentReview | null)[])[]) {
  const all = members.flat();
  const count = (state: DocumentReview | null) => all.filter((item) => item === state).length;
  const [needed, accepted, waiting, again, missing] = [members.length * leagueDocuments.kinds.length, count("accepted"), count("waiting"), count("again"), count(null)];
  return { needed, accepted, waiting, again, missing, complete: needed > 0 && accepted === needed, submitted: needed > 0 && missing === 0 };
}
export type DocumentProgress = ReturnType<typeof documentProgress>;

/** The name a reviewer downloads a document under: the team's internal code, the kind and the member. */
export function documentFileName(code: string, kind: string, member: string, format: FileFormat) {
  return `${code}_${kind.toUpperCase()}_${member.trim().replace(/\s+/g, "-")}.${fileFormats[format].extension}`;
}

/** How many upload links one team may ask for in an hour: every member's three documents, a few times over. */
export const documentLimits = { uploadsPerHour: 40, windowMs: 3_600_000 } as const;
