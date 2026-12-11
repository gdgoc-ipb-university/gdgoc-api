import { afterAll, beforeAll, expect, it } from "bun:test";
import { serializeSignedCookie } from "better-call";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { permissions } from "../../../packages/shared/src/lib/permissions";
import { apiTest, type ApiTest } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { createApp } from "../../app";
import { authSession, authUser } from "../../db/schema/auth";
import { leagueParticipants } from "../../db/schema/league";
import { memberProfiles, roleAssignments, roles as roleTable } from "../../db/schema/members";
import { roles, target, targets } from "./view-picker";

let t: ApiTest, viewer: Pick<ApiTest, "query">;
const find = (search: string) => viewer.query(targets, { search });
const rankedId = (n: number) => `rank-${n}`;
const profile = (ownerId: string, fullName: string, creationTime = 1): typeof memberProfiles.$inferInsert => ({
  ownerId, fullName, creationTime, campus: "IPB University", studyProgram: "Ilmu Komputer", nextStep: 4,
  revision: 1, updatedAt: 1, memberType: "member", completedAt: 1,
});
const participant = (ownerId: string, fullName: string, season: string, creationTime = 1): typeof leagueParticipants.$inferInsert => ({
  ownerId, fullName, season, creationTime, institutionKind: "school", campus: "SMA", studyProgram: "IPA", completedAt: 1, updatedAt: 1,
});

beforeAll(async () => {
  t = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com,second@example.com" });
  viewer = t.withIdentity({ subject: "support" });
  await t.run(async db => {
    const profiles = [profile("owner", "Pemilik"), profile("second", "Pemilik Lain"), profile("support", "Dukungan"),
      profile("almost", "Staf"), profile("admin", "Admin"), profile("member", "Rania Putri"),
      { ...profile("pending", "Calon Anggota"), completedAt: null }, profile("rank-member", "Nama Nuri"),
      profile("ghost", "Profil tanpa akun")];
    const entrants = [participant("member", "Rania Peserta", leagueSeason), participant("entrant", "Bima Siswa", leagueSeason),
      participant("past", "Bima Lampau", "old"), participant("pending", "Peserta Baru", leagueSeason),
      participant("rank-member", "Nama Nuri Nuri Nuri Nuri", leagueSeason),
      ...Array.from({ length: 9 }, (_, n) => participant(rankedId(n), n === 0 ? "Nuri Nuri Nuri" : "Nuri", leagueSeason, n))];
    await db.insert(memberProfiles).values(profiles);
    await db.insert(leagueParticipants).values(entrants);
    const ids = new Set([...profiles, ...entrants].map(row => row.ownerId));
    ids.delete("ghost");
    ids.add("baru");
    await db.insert(authUser).values(Array.from(ids, id => ({
      id, email: `${id}@example.com`, name: `Akun ${id}`, emailVerified: true, createdAt: new Date(1), updatedAt: new Date(1),
    })));
    const fields = { description: "", updatedAt: 1, updatedBy: "owner" };
    await db.insert(roleTable).values([
      { ...fields, id: "support", name: "Dukungan", permissions: ["impersonate.view", "retired", "impersonate.view"] },
      { ...fields, id: "almost", name: "Staf", permissions: permissions.filter(k => k !== "impersonate.view") },
      { ...fields, id: "admin", name: "Ádmin", permissions: ["members.view", "members.manage"] },
    ]);
    await db.insert(roleAssignments).values(["admin", "almost", "support"].map(id => ({
      ownerId: id, roleId: id, assignedBy: "owner", assignedAt: 1,
    })));
  });
});
afterAll(async () => { await t?.database.drop(); });

it("checks the view permission on all four signed HTTP routes, including start", async () => {
  const config = testConfig(), db = t.database.db;
  const app = createApp({ db, config });
  const now = new Date(), expiresAt = new Date(now.getTime() + 60_000);
  await db.insert(authSession).values(["support", "almost"].map(id => ({
    id, userId: id, token: id, createdAt: now, updatedAt: now, expiresAt,
  })));
  const cookie = async (id: string) => (await serializeSignedCookie("better-auth.session_token", id, config.betterAuthSecret)).split(";")[0]!;
  const [only, allBut] = await Promise.all([cookie("support"), cookie("almost")]);
  for (const [name, args] of [
    ["target", { ownerId: "baru" }], ["targets", { search: "baru@example.com" }], ["roles", {}],
    ["start", { target: { kind: "user", ownerId: "baru" }, reason: "Periksa akun pendaftaran" }],
  ] as const) {
    const post = (session: string) => app.handle(new Request(`${config.siteUrl}/viewAs/${name}`, {
      method: "POST", headers: { "content-type": "application/json", origin: config.siteUrl, cookie: session }, body: JSON.stringify(args),
    }));
    for (const [session, status, code] of [["", 401, "UNAUTHENTICATED"], [allBut, 403, "FORBIDDEN"]] as const) {
      const response = await post(session);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code });
    }
    expect((await post(only)).status).toBe(200);
  }
});

it("finds an account without any profile only by ID or its normalized whole email", async () => {
  const row = { ownerId: "baru", email: "baru@example.com", name: "Akun baru", kind: "account", refusal: null } as const;
  expect(await find(" Baru@Example.COM ")).toEqual([row]);
  expect(await find("baru@example")).toEqual([]);
  expect(await find("akun baru")).toEqual([]);
  expect(await viewer.query(target, { ownerId: "baru" })).toEqual(row);
  expect(await viewer.query(target, { ownerId: "ghost" })).toBeNull();
  expect(await find("Profil tanpa")).toEqual([]);
});

it("matches word prefixes in both name indexes, deduplicates people and uses only this season", async () => {
  const member = { ownerId: "member", email: "member@example.com", name: "Rania Putri", kind: "member", refusal: null } as const;
  expect(await find("  RANI  ")).toEqual([member]);
  expect(await find("put:* & 'ran'!")).toEqual([member]);
  for (const term of [" R ", "ania", ":* &"]) expect(await find(term)).toEqual([]);
  expect(await find("Bim")).toEqual([{ ownerId: "entrant", email: "entrant@example.com", name: "Bima Siswa", kind: "participant", refusal: null }]);
  expect(await viewer.query(target, { ownerId: "past" })).toMatchObject({ name: "Akun past", kind: "account" });
  expect(await find("Peserta Baru")).toEqual([{ ownerId: "pending", email: "pending@example.com", name: "Calon Anggota", kind: "participant", refusal: null }]);
});

it("prefers member matches, then ranks participants by relevance and newest tie before the eight-person cap", async () => {
  expect((await find("Nur")).map(row => row.ownerId)).toEqual([
    "rank-member", rankedId(0), rankedId(8), rankedId(7), rankedId(6), rankedId(5), rankedId(4), rankedId(3),
  ]);
});

it("explains refusals for self, owners and stronger accounts without hiding them from the picker", async () => {
  expect(await viewer.query(target, { ownerId: "support" })).toMatchObject({ refusal: expect.stringContaining("dirimu sendiri") });
  const owner = t.withIdentity({ subject: "owner" });
  expect(await owner.query(target, { ownerId: "second" })).toMatchObject({ refusal: expect.stringContaining("Tampilan pemilik tidak bisa dibuka") });
  expect(await find("Admi")).toEqual([{ ownerId: "admin", kind: "member", name: "Admin", email: "admin@example.com",
    refusal: "Kamu tidak bisa melihat sebagai Admin: ia memegang izin yang tidak kamu pegang: “Lihat anggota”, “Kelola anggota”." }]);
  expect(await owner.query(target, { ownerId: "admin" })).toMatchObject({ refusal: null });
});

it("lists no role first, then roles by Indonesian name with their distinct live keys and refusals", async () => {
  const rows = await viewer.query(roles, {});
  expect(rows.map(row => row.roleId)).toEqual([null, "admin", "support", "almost"]);
  expect(rows[0]).toEqual({ roleId: null, name: "Member tanpa peran", keys: 0, refusal: null });
  expect(rows[1]).toEqual({ roleId: "admin", name: "Ádmin", keys: 2,
    refusal: "Kamu tidak bisa melihat sebagai peran “Ádmin”: peran ini membawa izin yang tidak kamu pegang: “Lihat anggota”, “Kelola anggota”." });
  expect(rows[2]).toEqual({ roleId: "support", name: "Dukungan", keys: 1, refusal: null });
  expect((await t.withIdentity({ subject: "owner" }).query(roles, {})).every(row => row.refusal === null)).toBe(true);
});
