import { wibLabel } from "./league-time";
import { memberTagLabel, type MemberType } from "./onboarding";
import { isPermission, permissionCatalog } from "./permissions";
import { profileFieldsLabel } from "./profile-edit";

export type AccessEntry = {
  change: "role" | "reviewer" | "active" | "memberType" | "assignmentReviewer" | "deleted" | "tagConfirmed" | "tagSelfChanged" | "enrolmentRole" | "enrolmentStatus" | "enrolmentEmail" | "card" | "gatheringHelper" | "techSupportHandler" | "photo" | "cohortMentor" | "cardIssued" | "profile" | "memberOprec" | "memberOprecMessage" | "leaguePaid" | "leaguePaymentsExport" | "leaguePayBy" | "leagueFileDownload" | "leagueDocumentReviewer" | "leagueDocumentReview" | "leagueDocumentDownload" | "leagueWithdrawalDecision" | "leagueWithdrawalDownload" | "gogoModerator"
    | "roleCreated" | "roleUpdated" | "roleDeleted" | "roleAssigned" | "roleRemoved" | "viewAsStarted" | "viewAsEnded";
  from: string; to: string; detail?: string | null; actor: string | null; target: string | null; assignment: { title: string | null } | null;
  cohort?: { name: string | null; roles: { key: string; name: string }[] } | null;
  gathering?: { title: string | null } | null;
  /** The "Lihat sebagai" view a file was opened in (#810): its `detail` and the member's name. */
  viewing?: { detail: string; target: string | null } | null;
};

/** A community tag as the log stores it ("core:Technical") in words ("Core Team · Technical"). */
export function tagLabel(value: string) {
  const [type, ...division] = value.split(":");
  return memberTagLabel((["member", "core", "bod"].includes(type) ? type : "member") as MemberType, division.join(":") || null);
}

/** A list in words: "A", "A dan B", "A, B, dan C". */
function listLabel(items: string[]) {
  return items.length < 3 ? items.join(" dan ") : `${items.slice(0, -1).join(", ")}, dan ${items.at(-1)}`;
}

const permissionLabel = (key: string) => (isPermission(key) ? permissionCatalog[key].label : key);

/** What a role update changed besides its name, from `detail` ("+members.view,-league.view,description,tag:Technical"). */
export function roleChanges(from: string, to: string, detail: string | null | undefined) {
  const tokens = (detail ?? "").split(",").filter(Boolean);
  const added = tokens.filter((token) => token.startsWith("+")).map((token) => permissionLabel(token.slice(1)));
  const removed = tokens.filter((token) => token.startsWith("-")).map((token) => permissionLabel(token.slice(1)));
  const tag = tokens.find((token) => token.startsWith("tag:"))?.slice(4);
  return [
    ...(from !== to ? [`mengganti namanya menjadi “${to}”`] : []),
    ...(added.length ? [`menambah izin ${listLabel(added)}`] : []),
    ...(removed.length ? [`mencabut izin ${listLabel(removed)}`] : []),
    ...(tokens.includes("description") ? ["mengubah deskripsinya"] : []),
    ...(tag === undefined ? [] : [tag ? `membuatnya otomatis untuk Core Team dan BoD ${tag}` : "membuatnya tidak lagi otomatis untuk tag"]),
  ];
}

/** Whom a "Lihat sebagai" view showed (#801), from the log's `detail`: the member, a role by name, or no role. */
function viewedAs(entry: { detail?: string | null; target: string | null }) {
  if (!entry.detail?.startsWith("role:")) return entry.target ?? "anggota yang akunnya sudah dihapus";
  const role = entry.detail.slice(5);
  return role ? `peran “${role}”` : "member tanpa peran";
}

/** Why a view ended, after "selesai melihat situs sebagai …". */
const viewEnds: Record<string, string> = { expired: " karena waktunya habis", revoked: " karena aksesnya berubah" };

/**
 * The tabs of Riwayat akses (#685), each with the changes in it; every change is in one area (a test checks it against
 * the schema). The area lives in the URL (`?area=`).
 */
export const accessAreas = ["all", "access", "members", "programs", "league"] as const;
export type AccessArea = (typeof accessAreas)[number];
export const accessAreaLabels: Record<AccessArea, string> = { all: "Semua", access: "Peran dan izin", members: "Anggota", programs: "Program", league: "Tech League" };
export const accessAreaChanges: Record<Exclude<AccessArea, "all">, readonly AccessEntry["change"][]> = {
  access: ["role", "reviewer", "assignmentReviewer", "techSupportHandler", "leagueDocumentReviewer", "gogoModerator", "gatheringHelper", "roleCreated", "roleUpdated", "roleDeleted", "roleAssigned", "roleRemoved", "viewAsStarted", "viewAsEnded"],
  members: ["active", "deleted", "memberType", "tagConfirmed", "tagSelfChanged", "profile", "photo", "card", "cardIssued", "memberOprec", "memberOprecMessage"],
  programs: ["enrolmentRole", "enrolmentStatus", "enrolmentEmail", "cohortMentor"],
  league: ["leaguePaid", "leaguePayBy", "leaguePaymentsExport", "leagueFileDownload", "leagueDocumentReview", "leagueDocumentDownload", "leagueWithdrawalDecision", "leagueWithdrawalDownload"],
};

/** One log row as a sentence, e.g. "Aldio Lisafron menjadikan Rania Putri admin." Deleted accounts have no name left. */
export function accessSentence(entry: AccessEntry) {
  const sentence = changeSentence(entry);
  // A file opened while viewing the site as someone (#810) says so; the view's own start and end already do.
  const during = entry.viewing && entry.change !== "viewAsStarted" && entry.change !== "viewAsEnded";
  return during ? `${sentence.slice(0, -1)}, saat melihat sebagai ${viewedAs(entry.viewing!)}.` : sentence;
}

function changeSentence(entry: AccessEntry) {
  const actor = entry.actor ?? "Pengurus yang akunnya sudah dihapus";
  const target = entry.target ?? "anggota yang akunnya sudah dihapus";
  const task = entry.assignment?.title ? `tugas “${entry.assignment.title}”` : "tugas yang sudah dihapus";
  const cohort = entry.cohort?.name ?? "program yang sudah dihapus";
  const participant = entry.target ?? "peserta yang datanya sudah dihapus";
  const role = (key: string) => entry.cohort?.roles.find((item) => item.key === key)?.name ?? key;
  switch (entry.change) {
    case "role": return entry.to === "admin" ? `${actor} menjadikan ${target} admin.` : `${actor} menurunkan ${target} dari admin menjadi member.`;
    case "reviewer": return entry.to === "on" ? `${actor} memberi ${target} akses peninjau Apresiasi.` : `${actor} mencabut akses peninjau Apresiasi dari ${target}.`;
    case "active": return entry.to === "deactivated" ? `${actor} menonaktifkan akun ${target}.` : `${actor} mengaktifkan kembali akun ${target}.`;
    case "memberType": return `${actor} mengubah peran komunitas ${target} dari ${tagLabel(entry.from)} menjadi ${tagLabel(entry.to)}.`;
    case "assignmentReviewer": return entry.to === "on" ? `${actor} menunjuk ${target} sebagai penilai ${task}.` : `${actor} mencabut ${target} dari penilai ${task}.`;
    case "tagConfirmed": return `${actor} mengonfirmasi peran komunitas ${target}: ${tagLabel(entry.to)}.`;
    case "tagSelfChanged": return `${target} mengubah peran komunitasnya sendiri dari ${tagLabel(entry.from)} menjadi ${tagLabel(entry.to)}, jadi perlu dikonfirmasi lagi.`;
    case "deleted": return `${actor} menghapus akun ${entry.from === "admin" ? "seorang admin" : "seorang member"} atas permintaannya.`;
    case "enrolmentRole": return `${actor} mengubah peran ${participant} di ${cohort} dari ${role(entry.from)} menjadi ${role(entry.to)}.`;
    case "enrolmentStatus": return entry.to === "withdrawn" ? `${actor} mencatat ${participant} mengundurkan diri dari ${cohort}.` : `${actor} mengaktifkan kembali ${participant} sebagai peserta ${cohort}.`;
    case "enrolmentEmail": return `${actor} memperbaiki email pendaftaran ${participant} di ${cohort}.`;
    case "cohortMentor": return entry.to === "off" ? `${actor} mencabut ${target} dari mentor ${role(entry.from)} di ${cohort}.` : `${actor} menjadikan ${target} mentor ${role(entry.to)} di ${cohort}.`;
    case "gatheringHelper": {
      const gathering = entry.gathering?.title ? `kegiatan “${entry.gathering.title}”` : "kegiatan yang sudah dihapus";
      return entry.to === "on" ? `${actor} menunjuk ${target} sebagai penjaga pintu ${gathering}.` : `${actor} mencabut ${target} dari penjaga pintu ${gathering}.`;
    }
    case "techSupportHandler": return entry.to === "on" ? `${actor} memberi ${target} akses antrean Tech Support.` : `${actor} mencabut akses antrean Tech Support dari ${target}.`;
    case "photo": return `${actor} menghapus foto profil ${target}.`;
    case "profile": return `${actor} mengoreksi ${profileFieldsLabel(entry.to)} di profil ${target}.`;
    case "cardIssued": return entry.from === "none" ? `${actor} menerbitkan kartu anggota ${target} dengan nomor ${entry.to}.` : `${actor} menerbitkan kartu anggota ${target} untuk tahun chapter ini dengan nomor ${entry.to} (sebelumnya ${entry.from}).`;
    case "card": return entry.to === "revoked" ? `${actor} memblokir kartu anggota ${target}.` : `${actor} membuka blokir kartu anggota ${target}.`;
    case "memberOprec": return entry.to === "open" ? `${actor} membuka oprec member.` : `${actor} menutup oprec member.`;
    case "memberOprecMessage": return entry.to ? `${actor} mengubah pesan oprec member menjadi “${entry.to}”.` : `${actor} menghapus pesan oprec member.`;
    case "leaguePaid": return `${actor} menandai tim Tech League “${entry.from}” lunas lewat transfer bank, dengan alasan “${entry.to}”.`;
    case "leaguePayBy": {
      const [from, to] = (entry.detail ?? "").split(",").map(Number);
      const moved = from && to ? ` dari ${wibLabel(from)} menjadi ${wibLabel(to)}` : "";
      return `${actor} memperpanjang batas bayar tim Tech League “${entry.from}”${moved}, dengan alasan “${entry.to}”.`;
    }
    case "leaguePaymentsExport": return `${actor} mengunduh CSV pembayaran Tech League (${entry.to} baris).`;
    case "leagueFileDownload": return `${actor} mengunduh berkas karya tim Tech League “${entry.from}” (${entry.to}).`;
    case "leagueDocumentReviewer": return entry.to === "on" ? `${actor} memberi ${target} akses pemeriksa dokumen Tech League.` : `${actor} mencabut akses pemeriksa dokumen Tech League dari ${target}.`;
    case "leagueDocumentReview": return entry.to === "accepted" ? `${actor} menerima dokumen Tech League: ${entry.from}.` : `${actor} meminta ulang dokumen Tech League: ${entry.from}, dengan alasan “${entry.to.replace(/^again: /, "")}”.`;
    case "leagueDocumentDownload": return `${actor} membuka dokumen Tech League: ${entry.from} (${entry.to}).`;
    case "leagueWithdrawalDecision": return entry.to === "confirmed" ? `${actor} mengonfirmasi pengunduran diri Tech League: ${entry.from}.` : `${actor} menolak pengunduran diri Tech League: ${entry.from}, dengan alasan “${entry.to.replace(/^refused: /, "")}”.`;
    case "leagueWithdrawalDownload": return `${actor} membuka surat pengunduran diri Tech League: ${entry.from} (${entry.to}).`;
    case "roleCreated": return `${actor} membuat peran “${entry.to}”.`;
    case "roleUpdated": {
      const changes = roleChanges(entry.from, entry.to, entry.detail);
      return changes.length ? `${actor} mengubah peran “${entry.from}”: ${listLabel(changes)}.` : `${actor} menyimpan peran “${entry.from}” tanpa perubahan.`;
    }
    case "roleDeleted": return `${actor} menghapus peran “${entry.from}”${Number(entry.to) > 0 ? `, yang dipegang ${entry.to} anggota` : ""}.`;
    case "roleAssigned": return `${actor} memberi ${target} peran “${entry.to}”.`;
    case "roleRemoved": return `${actor} mencabut peran “${entry.from}” dari ${target}.`;
    case "viewAsStarted": return `${actor} melihat situs sebagai ${viewedAs(entry)}${entry.from ? ` selama ${entry.from} menit` : ""}, dengan alasan “${entry.to}”.`;
    case "viewAsEnded": return `${actor} selesai melihat situs sebagai ${viewedAs(entry)}${viewEnds[entry.to] ?? ""}.`;
    case "gogoModerator": return entry.to === "on" ? `${actor} menjadikan ${target} moderator Discord, yang mengelola Gogo.` : `${actor} mencabut akses moderator Discord dari ${target}.`;
  }
}
