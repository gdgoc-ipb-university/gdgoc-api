import { afterAll, beforeAll, expect, it } from "bun:test";
import { permissions } from "../../../packages/shared/src/lib/permissions";
import { type ApiTest, apiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { candidates, get, memberRoles } from "./role-reads";

let t: ApiTest;
let manager: Pick<ApiTest, "query">;
type Profile = typeof memberProfiles.$inferInsert;
const profile = (ownerId: string, fullName: string, fields: Partial<Profile> = {}): Profile => ({
  ownerId, fullName, campus: "IPB", studyProgram: "Ilmu Komputer", nextStep: 4, revision: 1, updatedAt: 1,
  memberType: "member", completedAt: 1, ...fields,
});
const tech = { division: "Technical", memberType: "core" as const, tagConfirmedAt: 1 };
const fields = { description: "Peran pengurus", updatedAt: 5, updatedBy: "staff" };
const windowId = (n: number) => `window-${String(n).padStart(2, "0")}`;
beforeAll(async () => {
  t = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com,unverified@example.com" });
  manager = t.withIdentity({ subject: "manager" });
  await t.run(async db => {
    const profiles = [
      profile("manager", "Pengelola"), profile("almost", "Staf"), profile("owner", "Rania Pemilik"),
      profile("given", "Rania Putri", tech), profile("free", "Rania Sari", { ...tech, tagConfirmedAt: null }),
      profile("inactive", "Rania Nonaktif", { ...tech, memberType: "bod", deactivatedAt: 3 }),
      profile("pending", "Rania Baru", { ...tech, completedAt: null }), profile("missing-user", "Rania Tanpa Akun"),
      profile("bod", "Ádi", { ...tech, memberType: "bod" }), profile("elsewhere", "BoD Media", { ...tech, division: "Media & Creative" }),
      profile("ordinary", "Anggota", { ...tech, memberType: "member" }), profile("unverified", "Calon Pemilik"),
      // A term anywhere in the name can be a prefix, but not a substring within a word.
      profile("suffix", "Kirana Prania"), profile("ranked", "Nuri Nuri Nuri", { creationTime: 1 }),
      profile("older", "Nuri", { creationTime: 2 }), profile("newer", "Nuri", { creationTime: 3 }),
      // The oldest eligible member falls outside the 25-name window. The newest 24 are already assigned.
      ...Array.from({ length: 26 }, (_, n) => profile(windowId(n), `Batas Terbuka`, { creationTime: n })),
    ];
    const date = new Date();
    await db.insert(memberProfiles).values(profiles);
    await db.insert(authUser).values(profiles.filter(p => p.ownerId !== "missing-user").map(({ ownerId: id }) => ({
      id, name: id, email: `${id}@example.com`, emailVerified: id !== "unverified", createdAt: date, updatedAt: date,
    })));
    await db.insert(roles).values([
      { ...fields, id: "hand", name: "Panitia", permissions: ["league.view", "no.longer.valid"] },
      { ...fields, id: "tag", name: "Ácara", system: "techSupportTag", tagDivision: "Technical", permissions: ["games.moderate"] },
      { ...fields, id: "manager", name: "Pengelola", permissions: ["roles.manage"] },
      { ...fields, id: "almost", name: "Staf", permissions: permissions.filter(k => k !== "roles.manage") },
      { ...fields, id: "window", name: "Pendaftaran", permissions: [] },
    ]);
    const assign = (ownerId: string, roleId: string) => ({ ownerId, roleId, assignedAt: 2, assignedBy: "manager" });
    await db.insert(roleAssignments).values([
      assign("manager", "manager"), assign("almost", "almost"), assign("given", "hand"), assign("inactive", "hand"),
      assign("missing-profile", "hand"), assign("bod", "hand"),
      ...Array.from({ length: 24 }, (_, n) => assign(windowId(n + 2), "window")),
    ]);
  });
});
afterAll(async () => { await t?.database.drop(); });

it("requires roles.manage even when the caller holds every other catalog key", async () => {
  const almost = t.withIdentity({ subject: "almost" });
  for (const [caller, message] of [[almost, "Kelola peran"], [t, "Masuk kembali"]] as const) {
    await expect(caller.query(get, { id: "missing" })).rejects.toThrow(message);
    await expect(caller.query(candidates, { roleId: "hand", search: "" })).rejects.toThrow(message);
    await expect(caller.query(memberRoles, { ownerId: "missing" })).rejects.toThrow(message);
  }
});

it("projects only live catalog keys and names direct holders in Indonesian name order", async () => {
  expect(await manager.query(get, { id: "not a role ID" })).toBeNull();
  expect(await manager.query(get, { id: "hand" })).toEqual({
    id: "hand", name: "Panitia", description: fields.description, updatedAt: 5, system: false, tagDivision: null,
    permissions: ["league.view"], byTag: [], members: [
      { ownerId: "missing-profile", name: "", active: false, since: 2 },
      { ownerId: "bod", name: "Ádi", active: true, since: 2 },
      { ownerId: "inactive", name: "Rania Nonaktif", active: false, since: 2 },
      { ownerId: "given", name: "Rania Putri", active: true, since: 2 },
    ],
  });
  expect(await manager.query(get, { id: "tag" })).toEqual({
    id: "tag", name: "Ácara", description: fields.description, updatedAt: 5, system: true, tagDivision: "Technical",
    permissions: ["games.moderate"], members: [], byTag: [{ ownerId: "bod", name: "Ádi" }, { ownerId: "given", name: "Rania Putri" }],
  });
});

it("lists every role, distinguishing direct dates, confirmed tags, owner status and inactive accounts", async () => {
  const mine = await manager.query(memberRoles, { ownerId: "given" });
  expect(mine).toMatchObject({ owner: false, active: true });
  expect(mine!.roles.map(({ name, held, since }) => ({ name, held, since }))).toEqual([
    { name: "Ácara", held: "tag", since: null }, { name: "Panitia", held: "hand", since: 2 },
    { name: "Pendaftaran", held: null, since: null }, { name: "Pengelola", held: null, since: null }, { name: "Staf", held: null, since: null },
  ]);
  expect(mine!.roles[1]?.permissions).toEqual(["league.view"]);
  expect(await manager.query(memberRoles, { ownerId: "owner" })).toMatchObject({ owner: true, active: true });
  expect(await manager.query(memberRoles, { ownerId: "inactive" })).toMatchObject({ active: false });
  for (const ownerId of ["pending", "missing-user", "nobody"]) expect(await manager.query(memberRoles, { ownerId })).toBeNull();
});

it("matches name prefixes safely and excludes owners, missing accounts, incomplete, inactive and assigned members", async () => {
  const find = (search: string) => manager.query(candidates, { roleId: "hand", search });
  const free = [{ ownerId: "free", name: "Rania Sari", tag: "Core Team · Technical" }];
  expect(await find("  RANi  ")).toEqual(free);
  expect(await find("ran:* & 'sar'!")).toEqual(free);
  for (const search of [" R ", ":* & '", "ania"]) expect(await find(search)).toEqual([]);
  expect(await find("calon")).toEqual([{ ownerId: "unverified", name: "Calon Pemilik", tag: "Member" }]);
});

it("orders matches by relevance, newest first on ties, before applying the 25 and 10 cutoffs", async () => {
  const find = async (roleId: string, search: string) => (await manager.query(candidates, { roleId, search })).map(x => x.ownerId);
  expect(await find("hand", "nur")).toEqual(["ranked", "newer", "older"]);
  expect(await find("window", "terb")).toEqual([windowId(1)]);
  expect(await find("hand", "terb")).toEqual(Array.from({ length: 10 }, (_, i) => windowId(25 - i)));
});
