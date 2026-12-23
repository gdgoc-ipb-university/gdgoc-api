/**
 * The dashboard's permission catalog (#696, ADR 0023): one key per capability the server checks. Roles are kept in the
 * database as sets of these keys (`convex/schema.ts` `roles`); owners hold every key. The server and the Peran page share
 * this list, so a key is added here first, then checked with `requirePermission` (`convex/access.ts`).
 *
 * Viewing personal data and managing it are separate keys: members include SMA and SMK students under 18.
 */

export const permissionGroups = [
  { key: "members", label: "Anggota" },
  { key: "access", label: "Akses" },
  { key: "programs", label: "Tugas & program" },
  { key: "gatherings", label: "Kegiatan & kartu" },
  { key: "appreciations", label: "Apresiasi" },
  { key: "techSupport", label: "Tech Support" },
  { key: "league", label: "Tech League" },
  { key: "discord", label: "Discord & Gogo" },
  { key: "games", label: "Papan skor" },
] as const;

export type PermissionGroup = (typeof permissionGroups)[number]["key"];

type Entry = {
  group: PermissionGroup;
  label: string;
  description: string;
  /** Shows members' or participants' personal data: email, school or campus, contacts, documents. */
  personalData?: true;
  /** Keys this one is useless without, such as the list a "manage" key acts on. Held along with it. */
  requires?: readonly string[];
};

export const permissionCatalog = {
  "members.view": {
    group: "members", label: "Lihat anggota", personalData: true,
    description: "Daftar dan halaman anggota beserta data pribadinya (email, kampus atau sekolah, Instagram, Discord), ringkasan jumlah, dan kesehatan sinkronisasi peran Discord.",
  },
  "members.manage": {
    group: "members", label: "Kelola anggota", requires: ["members.view"],
    description: "Menonaktifkan dan mengaktifkan akun, mengatur dan mengonfirmasi tag komunitas, mengoreksi profil, dan menghapus foto.",
  },
  "members.export": {
    group: "members", label: "Unduh data pribadi", personalData: true, requires: ["members.view"],
    description: "Data yang keluar dari dashboard: CSV anggota, email di CSV tugas, dan data peserta untuk Bevy.",
  },
  "members.delete": {
    group: "members", label: "Hapus akun", requires: ["members.view"],
    description: "Menghapus akun anggota beserta datanya atas permintaan (/privasi).",
  },
  "members.oprec": {
    group: "members", label: "Buka dan tutup oprec member",
    description: "Membuka atau menutup penerimaan member dan mengubah pesannya.",
  },
  "roles.manage": {
    group: "access", label: "Kelola peran",
    description: "Membuat, mengubah, dan menghapus peran, serta memberi dan mencabut peran anggota. Hanya izin yang dimiliki sendiri yang bisa diberikan.",
  },
  "accessLog.view": {
    group: "access", label: "Lihat riwayat akses", personalData: true,
    description: "Riwayat setiap perubahan akses, peran, tag, dan unduhan data pribadi.",
  },
  "impersonate.view": {
    group: "access", label: "Lihat sebagai", personalData: true,
    description: "Melihat dashboard dan Tech League persis seperti seorang anggota, peserta, atau peran untuk menyelesaikan masalah. Hanya baca, kecuali membuka berkas yang bisa dibuka orang itu; 15, 30, atau 60 menit; setiap kali tercatat di riwayat akses beserta alasannya dan setiap berkas yang dibuka.",
  },
  "assignments.manage": {
    group: "programs", label: "Kelola tugas",
    description: "Membuat, mengubah, menerbitkan, dan menghapus tugas, menambah penilai, dan melihat semua tugas.",
  },
  "assignments.review": {
    group: "programs", label: "Nilai semua tugas", personalData: true,
    description: "Melihat dan menilai kiriman setiap tugas, serta penyelesaian tugas flag. Penilai satu tugas dan mentor tetap diatur di tugas dan programnya.",
  },
  "programs.view": {
    group: "programs", label: "Lihat program", personalData: true,
    description: "Daftar program dan pesertanya, termasuk email peserta.",
  },
  "programs.manage": {
    group: "programs", label: "Kelola program", requires: ["programs.view"],
    description: "Membuat program, mengimpor peserta, serta mengatur peran, mentor, dan tim peserta.",
  },
  "gatherings.manage": {
    group: "gatherings", label: "Kelola kegiatan",
    description: "Membuat kegiatan, menunjuk penjaga pintu, dan mencatat atau menghapus kehadiran di semua kegiatan.",
  },
  "cards.manage": {
    group: "gatherings", label: "Kelola kartu anggota",
    description: "Mencetak dan menerbitkan kartu anggota, serta memblokir dan membuka blokir kartu.",
  },
  "appreciations.review": {
    group: "appreciations", label: "Tinjau apresiasi", personalData: true,
    description: "Meninjau kiriman Apresiasi prestasi, meminta revisi, dan menerbitkannya.",
  },
  "techSupport.handle": {
    group: "techSupport", label: "Kelola antrean Tech Support",
    description: "Melihat permintaan mentor Tech Support dan mencocokkan mentornya.",
  },
  "league.view": {
    group: "league", label: "Lihat Tech League", personalData: true,
    description: "Tim, pembayaran, dan karya peserta Tech League, serta mengunduh berkas karya.",
  },
  "league.manage": {
    group: "league", label: "Kelola Tech League", requires: ["league.view"],
    description: "Mengimpor pendaftaran, menandai lunas transfer cadangan, dan mengunduh CSV pembayaran.",
  },
  "league.documents.review": {
    group: "league", label: "Periksa dokumen Tech League", personalData: true,
    description: "Membuka dan memutuskan dokumen pendaftaran peserta, seperti kartu identitas yang sering milik peserta di bawah umur.",
  },
  "league.withdrawals.review": {
    group: "league", label: "Putuskan pengunduran diri", personalData: true,
    description: "Memutuskan permintaan pengunduran diri dan pengeluaran anggota tim, serta membuka surat pernyataannya.",
  },
  "gogo.manage": {
    group: "discord", label: "Kelola Gogo",
    description: "Memori komunitas, channel, aktivitas, dan riwayat Gogo.",
  },
  "gogo.teachers.manage": {
    group: "discord", label: "Kelola pengajar Gogo", requires: ["gogo.manage"],
    description: "Menambah dan menghapus pengajar yang dipercaya Gogo.",
  },
  "gogo.dms": {
    group: "discord", label: "Baca dan balas DM Gogo", personalData: true, requires: ["gogo.manage"],
    description: "Membaca isi DM orang dengan Gogo, termasuk dari anggota di bawah 18 tahun, dan membalasnya sebagai Gogo. Setiap percakapan yang dibuka dan setiap balasan tercatat.",
  },
  "discord.resync": {
    group: "discord", label: "Sinkronkan ulang peran Discord", requires: ["members.view"],
    description: "Menjalankan ulang sinkronisasi peran Discord seorang anggota dari halamannya.",
  },
  "games.moderate": {
    group: "games", label: "Moderasi papan skor",
    description: "Menyembunyikan dan menampilkan pemain di papan skor Bogor Run.",
  },
} as const satisfies Record<string, Entry>;

export type Permission = keyof typeof permissionCatalog;

/** Every key in catalog order: grouped, as the Peran page lists them. */
export const permissions = Object.keys(permissionCatalog) as Permission[];

export function isPermission(value: string): value is Permission {
  return Object.hasOwn(permissionCatalog, value);
}

export function permissionEntry(permission: Permission): Entry {
  return permissionCatalog[permission];
}

/**
 * A key list as a role stores it: known keys only, each key's requirements added, without duplicates, in catalog order.
 * A key retired from the catalog is dropped on the next save instead of failing it.
 */
export function normalizePermissions(values: Iterable<string>): Permission[] {
  const held = new Set<Permission>();
  const add = (value: string) => {
    if (!isPermission(value) || held.has(value)) return;
    held.add(value);
    for (const required of permissionEntry(value).requires ?? []) add(required);
  };
  for (const value of values) add(value);
  return permissions.filter((permission) => held.has(permission));
}

/** The keys in a group, in catalog order. */
export function permissionsIn(group: PermissionGroup): Permission[] {
  return permissions.filter((permission) => permissionCatalog[permission].group === group);
}

/** What admins held before roles (#696): every staff page, without the owner-only keys, Gogo's teachers or its DMs (#929). */
export const adminPermissions: readonly Permission[] = [
  "members.view", "members.manage", "assignments.manage", "assignments.review", "programs.view", "programs.manage",
  "gatherings.manage", "cards.manage", "appreciations.review", "techSupport.handle", "league.view", "league.manage",
  "league.documents.review", "league.withdrawals.review", "gogo.manage", "games.moderate",
];

/**
 * Accounts holding any of these change other people's access, so only owners deactivate, correct, block or delete them,
 * as only owners managed admin accounts before roles (ADR 0023).
 */
export const protectedPermissions: readonly Permission[] = ["members.manage", "members.delete", "roles.manage"];

/**
 * The roles that reproduce access from before #696, seeded by `access:seedRoles`. `system` is a stable key the migration
 * and the old setters find them by; a system role can be renamed and edited, but not deleted. A `tagDivision` role is
 * held automatically by members with a staff-confirmed Core Team or BoD tag in that division.
 */
export const systemRoles = [
  {
    system: "admin", name: "Admin", permissions: adminPermissions,
    description: "Semua halaman pengurus, seperti peran admin sebelumnya. Tanpa unduhan data pribadi, penghapusan akun, oprec, riwayat akses, dan pengelolaan peran.",
  },
  {
    system: "appreciationReviewer", name: "Peninjau Apresiasi", permissions: ["appreciations.review"],
    description: "Meninjau kiriman Apresiasi.",
  },
  {
    system: "techSupportHandler", name: "Pengelola Tech Support", permissions: ["techSupport.handle"],
    description: "Mengelola antrean Tech Support.",
  },
  {
    system: "leagueDocumentReviewer", name: "Peninjau Dokumen Tech League", permissions: ["league.documents.review"],
    description: "Memeriksa dokumen pendaftaran Tech League.",
  },
  {
    system: "gogoModerator", name: "Moderator Discord", permissions: ["gogo.manage", "gogo.teachers.manage", "gogo.dms"],
    description: "Mengelola Gogo, termasuk pengajarnya, serta membaca dan membalas DM-nya.",
  },
  {
    system: "appreciationTag", name: "Core Team & BoD Media & Creative", permissions: ["appreciations.review"], tagDivision: "Media & Creative",
    description: "Otomatis untuk Core Team dan BoD Media & Creative yang tagnya sudah dikonfirmasi pengurus.",
  },
  {
    system: "techSupportTag", name: "Core Team & BoD Technical", permissions: ["techSupport.handle"], tagDivision: "Technical",
    description: "Otomatis untuk Core Team dan BoD Technical yang tagnya sudah dikonfirmasi pengurus.",
  },
] as const satisfies readonly { system: string; name: string; description: string; permissions: readonly Permission[]; tagDivision?: string }[];

export type SystemRole = (typeof systemRoles)[number]["system"];

/** Limits a role is saved within; the roles table stays small enough to read on every check. */
export const roleLimits = { roles: 50, name: 60, description: 300 } as const;
