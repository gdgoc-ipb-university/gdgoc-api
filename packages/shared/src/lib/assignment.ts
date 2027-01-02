import type { FlagInput } from "./flag-task";
import { richField } from "./rich-text";

export const assignmentLimits = { title: 160, description: 6000, answer: 5000, fileName: 120, feedback: 2000, maxScore: 1000, rubricCriteria: 8, rubricName: 80 } as const;
/** Assignments created before scores existed have no `maxScore`; they are graded out of this. */
export const defaultMaxScore = 100;
export function assignmentMaxScore(assignment: { maxScore?: number | null }) { return assignment.maxScore ?? defaultMaxScore; }
export const maxSubmissionFiles = 5;
export const maxFileBytes = 10 * 1024 * 1024;
export const pendingFileLifetime = 24 * 60 * 60 * 1000;

// Extension → accepted upload types. Office and ZIP files are often reported
// without a specific type, so those also accept a generic binary type.
const binary = "application/octet-stream";
export const acceptedFiles: Record<string, string[]> = {
  pdf: ["application/pdf"],
  png: ["image/png"],
  jpg: ["image/jpeg"],
  jpeg: ["image/jpeg"],
  webp: ["image/webp"],
  txt: ["text/plain"],
  zip: ["application/zip", "application/x-zip-compressed", binary],
  docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", binary],
  pptx: ["application/vnd.openxmlformats-officedocument.presentationml.presentation", binary],
  xlsx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", binary],
};
export const acceptAttribute = Object.keys(acceptedFiles).map((extension) => `.${extension}`).join(",");

/** A rubric criterion as stored: points for it run from 0 to `max`. */
export type RubricCriterion = { name: string; max: number };
/** A criterion as it was when a submission was scored, with the points given. */
export type RubricScore = RubricCriterion & { points: number };
/** A criterion as typed in the form. */
export type RubricInput = { name: string; max: string };
// `maxScore` and the rubric maxes are the form's text; they become numbers on the server. With a rubric, maxScore is the sum of its maxes.
// A cohort task (`cohortId`) goes to the participants of `cohortRoles` instead of `audience`; null targets community tags again.
// `flag` makes a flag task (#240, src/lib/flag-task.ts); hand-graded tasks have none.
// `noDue` saves the task without a deadline (#276); `dueAt` keeps the typed date meanwhile, so turning it back on restores it.
// `descriptionDoc` is the instructions' rich-text JSON (#288); `description` is then its plain-text copy. Without it the
// instructions are plain text, as from a tab loaded before the editor.
export type AssignmentValues = { title: string; slug: string; description: string; descriptionDoc?: string; dueAt: string; noDue?: boolean; maxScore: string; rubric?: RubricInput[]; audience?: AudienceGroup[]; cohortId?: string | null; cohortRoles?: string[]; flag?: FlagInput };
export type AssignmentErrors = Partial<Record<keyof AssignmentValues, string>>;

/** The community tags an assignment can be given to, in display order. Ticking all three gives it to everyone. Staff are never in an audience. */
export const audienceGroups = ["member", "core", "bod"] as const;
export type AudienceGroup = (typeof audienceGroups)[number];
export const audienceLabels: Record<AudienceGroup, string> = { member: "Member", core: "Core Team", bod: "BoD" };
export const defaultAudience: AudienceGroup[] = ["member"];
/** Assignments from before audiences existed (all of production on 9 Oct 2026) were for the core team. */
export const legacyAudience: AudienceGroup[] = ["core"];

export function assignmentAudience(assignment: { audience?: AudienceGroup[] | null }) { return assignment.audience ?? legacyAudience; }

/** Whether a member with this community tag is given the assignment. A profile without a tag is in no audience. */
export function inAudience(assignment: { audience?: AudienceGroup[] | null }, memberType: string | undefined) {
  return assignmentAudience(assignment).some((group) => group === memberType);
}

export function audienceLabel(audience: readonly AudienceGroup[]) {
  return audienceGroups.every((group) => audience.includes(group)) ? "Semua member" : audienceGroups.filter((group) => audience.includes(group)).map((group) => audienceLabels[group]).join(" · ");
}

const wholeNumber = (value: string) => /^\d+$/.test(value);

/** The sum of the criteria maxes, or null while any of them is not a whole number of at least 1. */
export function rubricTotal(rubric: { max: string }[]) {
  if (rubric.some((criterion) => !wholeNumber(criterion.max) || Number(criterion.max) < 1)) return null;
  return rubric.reduce((sum, criterion) => sum + Number(criterion.max), 0);
}

export function parseRubric(rubric: RubricInput[]): RubricCriterion[] {
  return rubric.map((criterion) => ({ name: criterion.name, max: Number(criterion.max) }));
}

/** Whether a breakdown was scored against these exact criteria (same names and maxes, same order). */
export function matchesRubric(breakdown: RubricScore[], rubric: RubricCriterion[]) {
  return breakdown.length === rubric.length && breakdown.every((entry, index) => entry.name === rubric[index].name && entry.max === rubric[index].max);
}

export function cleanFileName(name: string) {
  const clean = name.replace(/[\\/\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  if (clean.length <= assignmentLimits.fileName) return clean;
  const dot = clean.lastIndexOf(".");
  const extension = dot > 0 ? clean.slice(dot) : "";
  return clean.slice(0, assignmentLimits.fileName - extension.length) + extension;
}

export function fileProblem(name: string, contentType: string | undefined, size: number) {
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  const types = acceptedFiles[extension];
  if (!name.includes(".") || !types) return "Gunakan PDF, gambar (PNG/JPG/WebP), TXT, ZIP, atau dokumen Office (DOCX/PPTX/XLSX).";
  if (contentType && !types.includes(contentType.split(";")[0].trim().toLowerCase())) return "Jenis file tidak sesuai dengan ekstensinya.";
  if (size <= 0) return "File kosong tidak bisa dikirim.";
  if (size > maxFileBytes) return "Ukuran file maksimal 10 MB.";
  return null;
}

export function fileSizeLabel(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} MB`;
}

/** `datetime-local` values are always read and written in WIB (UTC+7, no DST). */
export function toJakartaInput(timestamp: number) {
  return new Date(timestamp + 7 * 60 * 60 * 1000).toISOString().slice(0, 16);
}

export function fromJakartaInput(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return NaN;
  const timestamp = Date.parse(`${value}:00+07:00`);
  return Number.isNaN(timestamp) || toJakartaInput(timestamp) !== value ? NaN : timestamp;
}

export const maxSlugLength = 60;
// Static segments under /dashboard/tugas that a slug must not shadow.
export const reservedSlugs = ["baru"];

/** Lowercase ASCII words joined by hyphens, e.g. "Proyek Akhir: Web & AI" → "proyek-akhir-web-dan-ai". */
export function slugify(value: string) {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/&/g, " dan ")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, maxSlugLength).replace(/-+$/, "");
}

export function assignmentPath(assignment: { id: string; slug?: string | null }) {
  return `/dashboard/tugas/${assignment.slug ?? assignment.id}`;
}

export function normalizeAssignment(values: AssignmentValues): AssignmentValues {
  const title = values.title.trim().replace(/\s+/g, " ");
  // Blank rows are dropped so an abandoned "Tambah kriteria" does not block saving.
  const rubric = (values.rubric ?? []).map((criterion) => ({ name: criterion.name.trim().replace(/\s+/g, " "), max: criterion.max.trim() })).filter((criterion) => criterion.name || criterion.max);
  const total = rubric.length ? rubricTotal(rubric) : null;
  // The document wins over the plain text sent with it; one outside the allowlist is kept for validateAssignment to refuse.
  const rich = values.descriptionDoc === undefined ? undefined : richField(values.descriptionDoc);
  return {
    title, slug: slugify(values.slug) || slugify(title) || "tugas", description: rich ? rich.text : values.description.trim(),
    ...(rich === undefined ? {} : { descriptionDoc: rich ? rich.json : values.descriptionDoc }),
    dueAt: values.dueAt.trim(), ...(values.noDue ? { noDue: true } : {}),
    maxScore: total !== null ? String(total) : (values.maxScore ?? "").trim() || String(defaultMaxScore), rubric,
    audience: audienceGroups.filter((group) => (values.audience ?? defaultAudience).includes(group)),
    ...(values.cohortId === undefined ? {} : { cohortId: values.cohortId, cohortRoles: values.cohortId ? [...new Set(values.cohortRoles ?? [])] : [] }),
  };
}

export function validateAssignment(values: AssignmentValues): AssignmentErrors {
  const v = normalizeAssignment(values);
  const errors: AssignmentErrors = {};
  if (!v.title) errors.title = "Isi judul tugas.";
  else if (v.title.length > assignmentLimits.title) errors.title = `Maksimal ${assignmentLimits.title} karakter.`;
  // Rich instructions count characters as the editor does, without the line breaks their plain-text copy adds between blocks.
  const rich = values.descriptionDoc === undefined ? undefined : richField(values.descriptionDoc);
  if (rich === null) errors.description = "Format instruksi tidak dikenali. Muat ulang halaman, lalu coba lagi.";
  else if (!v.description) errors.description = "Jelaskan apa yang perlu dikerjakan.";
  else if ((rich?.length ?? v.description.length) > assignmentLimits.description) errors.description = `Maksimal ${assignmentLimits.description} karakter.`;
  if (!v.noDue && Number.isNaN(fromJakartaInput(v.dueAt))) errors.dueAt = "Pilih tanggal dan jam tenggat.";
  if (!wholeNumber(v.maxScore) || Number(v.maxScore) < 1 || Number(v.maxScore) > assignmentLimits.maxScore) errors.maxScore = `Isi nilai maksimal berupa bilangan bulat 1 sampai ${assignmentLimits.maxScore}.`;
  const rubric = v.rubric ?? [];
  if (rubric.length > assignmentLimits.rubricCriteria) errors.rubric = `Maksimal ${assignmentLimits.rubricCriteria} kriteria.`;
  else if (rubric.some((criterion) => !criterion.name)) errors.rubric = "Beri nama setiap kriteria.";
  else if (rubric.some((criterion) => criterion.name.length > assignmentLimits.rubricName)) errors.rubric = `Nama kriteria maksimal ${assignmentLimits.rubricName} karakter.`;
  else if (rubric.length && rubricTotal(rubric) === null) errors.rubric = "Poin maksimal tiap kriteria harus bilangan bulat, minimal 1.";
  else if (rubric.length && rubricTotal(rubric)! > assignmentLimits.maxScore) errors.rubric = `Jumlah poin seluruh kriteria maksimal ${assignmentLimits.maxScore}.`;
  if (v.cohortId) { if (!v.cohortRoles!.length) errors.cohortRoles = "Pilih setidaknya satu peran."; }
  else if (!v.audience!.length) errors.audience = "Pilih setidaknya satu kelompok.";
  if (errors.rubric && rubric.length) delete errors.maxScore; // the total is derived, so the rubric message is the one to fix
  return errors;
}

/** What a task without a deadline shows where a date would be (#276). */
export const noDeadlineLabel = "Tanpa tenggat";

/** Work is late only after a deadline; a task without one (#276) never marks it late. */
export function isLate(submittedAt: number, dueAt: number | null | undefined) { return dueAt != null && submittedAt > dueAt; }

/** Soonest deadline first, then tasks without one (#276). For `Array.prototype.sort`. */
export function byDeadline(a: { dueAt?: number | null }, b: { dueAt?: number | null }) {
  if (a.dueAt == null || b.dueAt == null) return Number(a.dueAt == null) - Number(b.dueAt == null);
  return a.dueAt - b.dueAt;
}

/** A submission edited after it was reviewed: the score still shows, but the reviewer should look again. */
export function isStaleReview(submission: { submittedAt: number; reviewedAt?: number | null }) {
  return submission.reviewedAt != null && submission.submittedAt > submission.reviewedAt;
}

export function scoreLabel(score: number, maxScore: number) { return `${score}/${maxScore}`; }

export const assignmentStatusLabels = { draft: "Draft", published: "Dibuka", closed: "Ditutup" } as const;

/** The tabs of Kelola tugas (#685), "all" first as the default. */
export const assignmentListFilters = ["all", "draft", "published", "closed"] as const;
export type AssignmentListFilter = (typeof assignmentListFilters)[number];
export const assignmentListFilterLabels: Record<AssignmentListFilter, string> = { all: "Semua", ...assignmentStatusLabels };

/** A member's Tugas tabs (#787): the tasks open now, soonest deadline first, and those closed, latest first. */
export const memberTaskTabs = ["published", "closed"] as const;
export type MemberTaskTab = (typeof memberTaskTabs)[number];
export const memberTaskTabLabels: Record<MemberTaskTab, string> = { published: "Sedang dibuka", closed: "Sudah ditutup" };

/** Whether a task matches a staff search, in its title or slug, ignoring case. */
export function matchesAssignment(assignment: { title: string; slug?: string }, search: string) {
  const term = search.trim().toLowerCase();
  return !term || assignment.title.toLowerCase().includes(term) || (assignment.slug ?? "").toLowerCase().includes(term);
}

/** The tabs on a task's submissions (#685): all, waiting for a review, reviewed, or sent back for a revision. */
export const submissionFilters = ["all", "waiting", "reviewed", "revision"] as const;
export type SubmissionFilter = (typeof submissionFilters)[number];
export const submissionFilterLabels: Record<SubmissionFilter, string> = { all: "Semua", waiting: "Belum dinilai", reviewed: "Dinilai", revision: "Revisi diminta" };

/** Where a submission stands for its reviewers. One changed after its review waits for a new one. */
export function submissionState(submission: { submittedAt: number; reviewedAt?: number | null; revisionRequestedAt?: number | null }): Exclude<SubmissionFilter, "all"> {
  if (submission.revisionRequestedAt != null) return "revision";
  return submission.reviewedAt != null && !isStaleReview(submission) ? "reviewed" : "waiting";
}
export const roleLabels = { owner: "Pemilik", admin: "Admin", member: "Member" } as const;
