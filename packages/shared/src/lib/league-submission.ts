import { teamCodeFrom, type LeagueTrack } from "./league-team";
import { endOfDay, wibLabel } from "./league-time";
import { startOfDay } from "./schedule";
import { techLeague } from "./tech-league";

// What a Tech League team hands in on Dashboard Peserta's Karya section (#180, PRD 8.6, D11), beside `techLeague`.
// Program & Development decide it: `leagueWorks` follows their guidebook drafts as read on 6 December 2026, one list per
// category, so a change from them is an edit to that list. The draft, "Kumpulkan" and the uploads are
// `convex/leagueSubmissions.ts`.

/** The file types a field can take, each with the MIME type the browser sends and the bytes a real file starts with. */
export const fileFormats = {
  pdf: { label: "PDF", extension: "pdf", type: "application/pdf", magic: [0x25, 0x50, 0x44, 0x46, 0x2d] },
  jpg: { label: "JPG", extension: "jpg", type: "image/jpeg", magic: [0xff, 0xd8, 0xff] },
  png: { label: "PNG", extension: "png", type: "image/png", magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  // An .xlsx is a ZIP archive, so its first bytes say only that; the declared type says the rest.
  xlsx: { label: "Excel (.xlsx)", extension: "xlsx", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", magic: [0x50, 0x4b, 0x03, 0x04] },
} as const;
export type FileFormat = keyof typeof fileFormats;

const MB = 1024 * 1024;

type Field = { key: string; label: string; hint: string; required: boolean };
/** `image` is a picture's orientation and smallest size in pixels, read from the uploaded file itself. */
export type FileField = Field & { kind: "file"; formats: readonly FileFormat[]; maxBytes: number; image?: { ratio: readonly [number, number]; minWidth: number; minHeight: number } };
/** `hosts` limits a link to those sites and their subdomains; without it any https address is taken. */
export type LinkField = Field & { kind: "link"; hosts?: readonly string[]; placeholder: string };
export type WorkField = FileField | LinkField;

const file = (key: string, label: string, formats: readonly FileFormat[], megabytes: number, hint: string, required = true): FileField =>
  ({ key, kind: "file", label, hint, required, formats, maxBytes: megabytes * MB });
const link = (key: string, label: string, placeholder: string, hint: string, options: { hosts?: readonly string[]; required?: boolean } = {}): LinkField =>
  ({ key, kind: "link", label, hint, placeholder, required: options.required ?? true, ...(options.hosts ? { hosts: options.hosts } : {}) });

// The three items every category hands in. Software Development's and Business Plan's guidebooks give the format and
// size of each; UI/UX Design's gives them only for the poster, so its proposal and statement take the others' limits.
const poster: FileField = { ...file("poster", "Poster karya", ["jpg", "png"], 5, "Potret rasio 4:5, minimal 1080 × 1350 piksel."), image: { ratio: [4, 5], minWidth: 1080, minHeight: 1350 } };
const originality = file("orisinalitas", "Surat Pernyataan Orisinalitas", ["pdf"], 2, "Memakai template panitia, ditandatangani ketua tim.");

/**
 * Each category's items, in the order the form shows them. Where a guidebook leaves something out, the comment says
 * which reading this takes; those are questions for Program & Development.
 */
export const leagueWorks: Record<LeagueTrack, readonly WorkField[]> = {
  // Guidebook Software Development, "Ketentuan Karya Tahap Preliminary": three files and three links.
  software: [
    file("proposal", "Proposal Teknis", ["pdf"], 10, "Maksimal 10 halaman isi, di luar sampul, daftar pustaka, dan lampiran."),
    poster, originality,
    link("repositori", "Tautan repositori kode", "https://github.com/tim/proyek", "Repositori publik di GitHub atau GitLab.", { hosts: ["github.com", "gitlab.com"] }),
    link("aplikasi", "Tautan aplikasi berjalan", "https://", "Alamat aplikasi yang sudah di-deploy atau halaman rilisnya, aktif sampai 19 Januari 2027."),
    link("video", "Tautan video demonstrasi", "https://youtu.be/…", "90 detik sampai 3 menit, di YouTube (Unlisted) atau Google Drive yang bisa dibuka siapa pun.", { hosts: ["youtube.com", "youtu.be", "drive.google.com"] }),
  ],
  // Guidebook UI/UX, "Ketentuan Karya Tahap Preliminary", items 2, 4, 5, 8, 10 and 13. It prefers Figma but does not
  // require it, so the design link takes any address. It gives no format for the work-history proof (taken as an image
  // or a PDF, 5 MB) and does not say how the design system is handed in (taken as an optional link of its own).
  uiux: [
    file("proposal", "Proposal", ["pdf"], 10, "Memakai template proposal panitia."),
    link("desain", "Tautan rancangan UI/UX", "https://www.figma.com/…", "Diutamakan Figma, dengan akses lihat untuk siapa pun yang punya tautan."),
    file("riwayat", "Bukti riwayat pengerjaan terakhir", ["jpg", "png", "pdf"], 5, "Tangkapan layar riwayat versi berkas desainmu."),
    link("design-system", "Tautan design system", "https://www.figma.com/…", "Kosongkan kalau design system ada di berkas rancangan yang sama.", { required: false }),
    poster, originality,
  ],
  // Guidebook Business Plan, "Ketentuan Karya Tahap Preliminary": four works and one statement.
  business: [
    file("proposal", "Proposal", ["pdf"], 10, "Maksimal 20 halaman A4, di luar sampul, daftar isi, daftar pustaka, dan lampiran."),
    file("bmc", "Business Model Canvas", ["pdf"], 5, "Satu halaman berisi sembilan blok."),
    file("keuangan", "Model Keuangan", ["xlsx"], 5, "Memakai template panitia, proyeksi tiga tahun."),
    poster, originality,
  ],
};

export const workField = (track: LeagueTrack, key: string) => leagueWorks[track].find((field) => field.key === key) ?? null;

/** A size as people read it: megabytes with one decimal, or kilobytes below 0,1 MB so a small file never reads "0 MB". */
export const megabytes = (bytes: number) => bytes > 0 && bytes < MB / 10 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / MB).toLocaleString("id-ID", { maximumFractionDigits: 1 })} MB`;
/** The formats a field takes as people read them: "PDF", "JPG atau PNG", "JPG, PNG, atau PDF". */
export function formatsLabel(field: FileField) {
  const names = field.formats.map((format) => fileFormats[format].label);
  return names.length > 2 ? `${names.slice(0, -1).join(", ")}, atau ${names[names.length - 1]}` : names.join(" atau ");
}
/** "PDF, maksimal 10 MB". */
export const fileRule = (field: FileField) => `${formatsLabel(field)}, maksimal ${megabytes(field.maxBytes)}`;

/** The format a field takes for a declared MIME type, or null. */
export function formatOf(field: FileField, type: string): FileFormat | null {
  return field.formats.find((format) => fileFormats[format].type === type) ?? null;
}

/**
 * The MIME type to declare for a chosen file: the browser's when the field takes it, else the one its extension names,
 * since some phones give no type for an .xlsx. Whatever is declared, the server checks the file's own bytes.
 */
export function declaredType(field: FileField, name: string, type: string) {
  if (formatOf(field, type)) return type;
  const extension = name.toLowerCase().split(".").pop()?.replace("jpeg", "jpg");
  const format = field.formats.find((item) => fileFormats[item].extension === extension);
  return format ? fileFormats[format].type : type;
}

/** What a file input's `accept` lists for a field. */
export const acceptOf = (field: FileField) => field.formats.flatMap((format) => [`.${fileFormats[format].extension}`, fileFormats[format].type]).join(",");

/** Why a file of this type and size cannot go in this field, or null. The browser checks it first; the server always does. */
export function fileProblem(field: FileField, type: string, size: number): string | null {
  if (!formatOf(field, type)) return `${field.label} harus berupa ${formatsLabel(field)}.`;
  if (!Number.isInteger(size) || size < 1) return "Berkas ini kosong.";
  if (size > field.maxBytes) return `${field.label} berukuran ${megabytes(size)}. Maksimal ${megabytes(field.maxBytes)}.`;
  return null;
}

/** Whether a file's first bytes are those of the format it claims, so a renamed file is caught. */
export function matchesFormat(format: FileFormat, head: Uint8Array) {
  return fileFormats[format].magic.every((byte, index) => head[index] === byte);
}

/** Why a picture of this pixel size cannot go in this field, or null: too small, or not the field's ratio (within 1%). */
export function imageProblem(field: FileField, size: { width: number; height: number } | null): string | null {
  if (!field.image) return null;
  if (!size) return `${field.label} tidak terbaca sebagai gambar. Simpan ulang sebagai ${formatsLabel(field)}.`;
  const { ratio: [across, down], minWidth, minHeight } = field.image;
  const measured = `${field.label} berukuran ${size.width} × ${size.height} piksel.`;
  if (size.width < minWidth || size.height < minHeight) return `${measured} Minimal ${minWidth} × ${minHeight}.`;
  if (Math.abs(size.width / size.height - across / down) > 0.01 * (across / down)) return `${measured} Rasionya harus ${across}:${down}.`;
  return null;
}

export const maxLinkLength = 500;

/** A link as it is stored: trimmed, https, without credentials. Null when it is not an address. */
export function normalizeLink(input: string): string | null {
  const text = input.trim();
  if (!text || text.length > maxLinkLength || /\s/.test(text)) return null;
  let url: URL;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname.includes(".")) return null;
  return url.href;
}

/** Why a link cannot go in this field, or null; an empty link is no problem here, a required one is checked on "Kumpulkan". */
export function linkProblem(field: LinkField, input: string): string | null {
  if (!input.trim()) return null;
  const href = normalizeLink(input);
  if (!href) return "Tulis alamat lengkap yang diawali https://.";
  const host = new URL(href).hostname.toLowerCase();
  if (field.hosts && !field.hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) return `${field.label} harus beralamat di ${field.hosts.join(", ")}.`;
  return null;
}

/** The labels of the required items a draft still lacks. */
export function missingWorks(track: LeagueTrack, draft: { links: readonly { field: string }[]; files: readonly { field: string }[] }) {
  const have = new Set([...draft.links, ...draft.files].map((item) => item.field));
  return leagueWorks[track].filter((field) => field.required && !have.has(field.key)).map((field) => field.label);
}

/**
 * The file items that hold the very same file, by SHA-256, as groups of item keys: a team that put one PDF in three
 * items gets one group of three. A file without a hash yet is never counted.
 */
export function duplicateFiles(files: readonly { field: string; sha256: string }[]): string[][] {
  const groups = new Map<string, string[]>();
  for (const file of files) if (file.sha256) groups.set(file.sha256, [...(groups.get(file.sha256) ?? []), file.field]);
  return [...groups.values()].filter((group) => group.length > 1);
}

type WorksContent = { links: readonly { field: string; url: string }[]; files: readonly { field: string; sha256: string }[] };
const contentOf = (works: WorksContent) => JSON.stringify([works.links.map((item) => `${item.field} ${item.url}`).sort(), works.files.map((item) => `${item.field} ${item.sha256}`).sort()]);
/**
 * Whether two sets of works hold the same thing: the same address in each link item and the same file, by SHA-256, in
 * each file item. A draft is compared with the last submitted version this way, so putting a file back, or saving again
 * under a newer revision, is not a change.
 */
export const sameWorks = (a: WorksContent, b: WorksContent) => contentOf(a) === contentOf(b);

const listed = new Intl.ListFormat("id-ID", { type: "conjunction" });
/** The items' labels as a list: "Proposal, Business Model Canvas, dan Surat Pernyataan Orisinalitas". */
export const workLabels = (track: LeagueTrack, keys: readonly string[]) => listed.format(keys.map((key) => workField(track, key)?.label ?? key));
/** Why "Kumpulkan" refuses a draft whose items hold one file, naming them. */
export const duplicateProblem = (track: LeagueTrack, group: readonly string[]) => `${workLabels(track, group)} berisi berkas yang sama persis. Unggah berkas yang benar untuk tiap butir, lalu kumpulkan.`;

/** Why "Kumpulkan" waits while registration documents are missing (#520): the documents come before the works. */
export const documentsFirst = (missing: number) => `Dokumen pendaftaran timmu belum lengkap: ${missing} dokumen belum diunggah. Unggah dulu di menu Dokumen, lalu kumpulkan karya.`;

export type SubmissionWindow = "upcoming" | "open" | "closed";
export const submissionOpensAt = startOfDay(techLeague.submission.opensAt);
/** The works deadline: the last millisecond of 6 January 2027, WIB, with no grace (D9). */
export const submissionClosesAt = endOfDay(techLeague.submission.closesAt);

/**
 * Whether teams can hand in work at `now`: "open" from 00.00 WIB on `techLeague.submission.opensAt` to 23.59 WIB on its
 * last day. `early` counts the days before as open, and `closesAt` is another close; both come only from the Convex
 * development deployment behind staging (`LEAGUE_SUBMISSIONS_OPEN` and `LEAGUE_SUBMISSIONS_CLOSES_AT`, see the README),
 * and production never sets them. The close applies either way.
 */
export function submissionWindow(now: number, early = false, closesAt = submissionClosesAt): SubmissionWindow {
  if (now > closesAt) return "closed";
  return early || now >= submissionOpensAt ? "open" : "upcoming";
}

/** What the server and Karya say while nothing can be saved or handed in, naming the moment. */
export const submissionClosed = (state: Exclude<SubmissionWindow, "open">, closesAt = submissionClosesAt) =>
  state === "upcoming" ? `Pengumpulan karya dibuka ${wibLabel(submissionOpensAt)}.` : `Pengumpulan karya sudah ditutup pada ${wibLabel(closesAt)}.`;

/** A receipt number for one "Kumpulkan": "KR" and 10 letters and digits without look-alikes. Never the team code (#192). */
export function newReceipt() {
  for (;;) {
    const code = teamCodeFrom(crypto.getRandomValues(new Uint8Array(24)), 10);
    if (code) return `KR${code}`;
  }
}
export const receiptPattern = /^KR[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{10}$/;

/** The name staff and judges download a file under: the team's internal code, its category and the item (#180). */
export function storedFileName(code: string, track: LeagueTrack, field: string, format: FileFormat) {
  return `${code}_${track.toUpperCase()}_${field.toUpperCase()}.${fileFormats[format].extension}`;
}

/** How many upload links one team may ask for in an hour, and how many times it may press "Kumpulkan" in one. */
export const submissionLimits = { uploadsPerHour: 40, submitsPerHour: 12, windowMs: 3_600_000 } as const;
/** How long an upload link works, and a download link for staff or the team. */
export const signedUrlSeconds = 300;
