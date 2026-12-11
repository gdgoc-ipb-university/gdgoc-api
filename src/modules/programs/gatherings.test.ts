// From convex/gatherings.test.ts and convex/memberOptions.test.ts.
import { afterEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { toJakartaInput } from "../../../packages/shared/src/lib/assignment";
import type { Permission } from "../../../packages/shared/src/lib/permissions";
import { account as add, giveRole } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { gatherings } from "../../db/schema/programs";
import { seedRoles } from "../access/seed";
import { setActive } from "../dashboard/manage";
import * as cards from "../members/cards";
import * as events from "./gatherings";

const hour = 3600000;
let current: ApiTest;
afterEach(async () => { await current?.database.drop(); });
async function account(t: ApiTest, email: string, name: string, memberType: "member" | "core" | "bod" = "member") {
  const user = await add(t, email, { name });
  await t.run((tx) => tx.update(memberProfiles).set({
    memberType, ...(memberType === "core" ? { division: "Technical" } : {}),
  }).where(eq(memberProfiles.ownerId, user.id)));
  return user;
}

async function holder(t: ApiTest, email: string, name: string, permissions: Permission[]) {
  const user = await account(t, email, name);
  const id = crypto.randomUUID();
  await t.run(async (tx) => {
    await tx.insert(roles).values({ id, name, description: "", permissions, updatedAt: 1, updatedBy: "test" });
    await tx.insert(roleAssignments).values({ ownerId: user.id, roleId: id, assignedBy: "test", assignedAt: 1 });
  });
  return user;
}
const names = (found: { name: string }[]) => found.map(({ name }) => name).sort();

type Caller = Awaited<ReturnType<typeof account>>;
const values = (title = "Rapat Core Team", audience: ("member" | "core" | "bod")[] = ["core"]) =>
  ({ title, venue: "Javano Coffee, Private Room 2", audience, startsAt: toJakartaInput(Date.now() - hour), endsAt: toJakartaInput(Date.now() + 3 * hour) });
async function tokenOf(caller: Caller) {
  await caller.mutation(cards.ensure, {});
  return (await caller.query(cards.mine, {}))!.token;
}

async function world() {
  const t = current = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com" }, { queue: true });
  await t.mutation(seedRoles, {});
  const owner = await account(t, "owner@example.com", "Pemilik", "bod");
  const core = await account(t, "core@example.com", "Citra Core", "core");
  const member = await account(t, "member@example.com", "Rania Member");
  const sekben = await account(t, "sekben@example.com", "Sari Sekben");
  const gathering = await owner.mutation(events.create, { values: values() });
  return { t, owner, core, member, sekben, gathering };
}

const allGatherings = { search: "", status: "all" as const, page: 1, pageSize: 25 };

describe("gatherings", () => {
  it("validates what staff enter, and starts as a draft", async () => {
    const { owner, gathering } = await world();
    await expect(owner.mutation(events.create, { values: { ...values(), title: " ", audience: [] } })).rejects.toThrow(/Lengkapi/);
    const bad = { ...values(), endsAt: values().startsAt };
    await expect(owner.mutation(events.create, { values: bad })).rejects.toThrow(/Lengkapi/);
    const [row] = (await owner.query(events.list, allGatherings)).rows;
    expect(row).toMatchObject({ id: gathering, title: "Rapat Core Team", status: "draft", audience: ["core"], checkIns: 0, audienceSize: 1 });
  });

  it("shows a scan only today's open gatherings", async () => {
    const { t, owner, core, gathering } = await world();
    const token = await tokenOf(core);
    expect((await owner.query(cards.verify, { token })).gatherings).toEqual([]);
    await owner.mutation(events.setStatus, { id: gathering, status: "open" });
    expect((await owner.query(cards.verify, { token })).gatherings).toHaveLength(1);
    await t.run((ctx) => ctx.update(gatherings).set({ startsAt: Date.now() - 72 * hour, endsAt: Date.now() - 70 * hour }).where(eq(gatherings.id, gathering)));
    expect((await owner.query(cards.verify, { token })).gatherings).toEqual([]);
  });

  it("refuses door helpers who are staff, inactive, or one too many", async () => {
    const { t, owner, gathering } = await world();
    const admin = await account(t, "admin@example.com", "Admin");
    await giveRole(t, owner, admin.id, "admin");
    await expect(owner.mutation(events.setHelper, { id: gathering, ownerId: admin.id, helper: true })).rejects.toThrow(/sudah bisa/);
    const helpers = await Promise.all(Array.from({ length: 11 }, (_, index) => account(t, `h${index}@example.com`, `Helper ${index}`)));
    for (const helper of helpers.slice(0, 10)) await owner.mutation(events.setHelper, { id: gathering, ownerId: helper.id, helper: true });
    await expect(owner.mutation(events.setHelper, { id: gathering, ownerId: helpers[10].id, helper: true })).rejects.toThrow(/Maksimal 10/);
    await owner.mutation(setActive, { ownerId: helpers[10].id, active: false });
    await owner.mutation(events.setHelper, { id: gathering, ownerId: helpers[0].id, helper: false });
    await expect(owner.mutation(events.setHelper, { id: gathering, ownerId: helpers[10].id, helper: true })).rejects.toThrow(/Aktifkan kembali/);
  });

  it("pages and searches the gatherings, with how many each status holds (#685)", async () => {
    const { owner, gathering } = await world();
    const meetup = await owner.mutation(events.create, { values: { ...values("Kumpul member", ["member"]), venue: "Kampus Dramaga" } });
    await owner.mutation(events.setStatus, { id: meetup, status: "open" });
    const closed = await owner.mutation(events.create, { values: values("Rapat BoD", ["bod"]) });
    await owner.mutation(events.setStatus, { id: closed, status: "closed" });
    expect(await owner.query(events.list, allGatherings)).toMatchObject({ counts: { all: 3, draft: 1, open: 1, closed: 1 }, total: 3, pageCount: 1 });
    expect((await owner.query(events.list, { ...allGatherings, status: "open" })).rows.map((row) => row.id)).toEqual([meetup]);
    expect(await owner.query(events.list, { ...allGatherings, search: "dramaga" })).toMatchObject({
      counts: { all: 1, draft: 0, open: 1, closed: 0 }, rows: [{ id: meetup, checkIns: 0, audienceSize: 2 }],
    });
    const pages = await Promise.all([1, 2, 9].map((page) => owner.query(events.list, { ...allGatherings, page, pageSize: 2 })));
    expect(pages.map((result) => [result.page, result.pageCount, result.rows.length])).toEqual([[1, 2, 2], [2, 2, 1], [2, 2, 1]]);
    expect(new Set(pages.slice(0, 2).flatMap((result) => result.rows.map((row) => row.id)))).toEqual(new Set([gathering, meetup, closed]));
  });

  it("offers a gathering's door helpers from active members who cannot keep its door yet", async () => {
    const { t, owner, member: free } = await world();
    await t.run((tx) => tx.update(memberProfiles).set({ fullName: "Rania Putri", campus: "Kampus Rania Putri" }).where(eq(memberProfiles.ownerId, free.id)));
    const admin = await holder(t, "admin@example.com", "Rania Admin", ["gatherings.manage", "members.view"]);
    const manager = await holder(t, "manager@example.com", "Sari Pengelola", ["gatherings.manage"]);
    const helper = await account(t, "pintu@example.com", "Rania Pintu");
    const keeper = await holder(t, "keeper@example.com", "Rania Kegiatan", ["gatherings.manage"]);
    const reviewer = await holder(t, "grader@example.com", "Rania Grader", ["assignments.review"]);
    const values = { title: "Kumpul member", venue: "Javano Coffee", audience: ["member" as const], startsAt: toJakartaInput(Date.now() + 3600000), endsAt: toJakartaInput(Date.now() + 3 * 3600000) };
    const id = await owner.mutation(events.create, { values });
    await owner.mutation(events.setHelper, { id, ownerId: helper.id, helper: true });

    const offered = await manager.query(events.helperOptions, { id, search: "Rania" });
    expect(names(offered)).toEqual(["Rania Grader", "Rania Putri"]);
    expect(offered.every((option) => option.campus === null)).toBe(true);
    expect(offered.map((option) => option.ownerId)).not.toContain(keeper.id);
    expect((await admin.query(events.helperOptions, { id, search: "Putri" }))).toEqual([{ ownerId: free.id, name: "Rania Putri", campus: "Kampus Rania Putri" }]);
    await manager.mutation(events.setHelper, { id, ownerId: reviewer.id, helper: true });
    expect(names(await manager.query(events.helperOptions, { id, search: "Rania" }))).toEqual(["Rania Putri"]);
  });

  it("limits the visible schedule to the helper's own door, including after revocation", async () => {
    const { owner, sekben, gathering } = await world();
    const hidden = await owner.mutation(events.create, { values: values("Other meeting") });
    await expect(sekben.query(events.list, allGatherings)).rejects.toThrow("penjaga pintu");
    await owner.mutation(events.setHelper, { id: gathering, ownerId: sekben.id, helper: true });
    expect((await sekben.query(events.list, allGatherings)).rows.map((row) => row.id)).toEqual([gathering]);
    await owner.mutation(events.setHelper, { id: gathering, ownerId: sekben.id, helper: false });
    await expect(sekben.query(events.list, allGatherings)).rejects.toThrow("penjaga pintu");
    await owner.mutation(events.remove, { id: hidden });
    expect((await owner.query(events.list, allGatherings)).rows).toHaveLength(1);
  });
});
