// From convex/gatherings.test.ts and convex/memberOptions.test.ts.
import { afterEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { toJakartaInput } from "../../../packages/shared/src/lib/assignment";
import type { Permission } from "../../../packages/shared/src/lib/permissions";
import { account as add, giveRole } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { accessLog, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { checkIns, gatherings } from "../../db/schema/programs";
import { seedRoles } from "../access/seed";
import { setActive } from "../dashboard/manage";
import { deleteAccount } from "../dashboard/delete-account";
import { viewer } from "../dashboard/members";
import { rebuild } from "../members/counts";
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

  it("leaves a missing gathering's slot on its original page", async () => {
    const { t, core, gathering } = await world();
    const row = { ownerId: core.id, checkedInBy: core.id, method: "manual" as const, outsideAudience: false };
    await t.run((tx) => tx.insert(checkIns).values([
      { ...row, gatheringId: "missing", checkedInAt: 2 }, { ...row, gatheringId: gathering, checkedInAt: 1 },
    ]));
    expect(await core.query(events.mine, { page: 1, pageSize: 1 })).toEqual({ rows: [], total: 2, page: 1, pageSize: 1, pageCount: 2 });
    expect(await core.query(events.mine, { page: 2, pageSize: 1 })).toMatchObject({ rows: [{ title: "Rapat Core Team", checkedInAt: 1 }], total: 2 });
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

const firstPage = { search: "", page: 1, pageSize: 25 };

describe("the gathering door", () => {
  it("records a simultaneous scan and manual check-in only once", async () => {
    const { owner, core, gathering } = await world();
    const token = await tokenOf(core);
    await owner.mutation(events.setStatus, { id: gathering, status: "open" });
    const attempts = await Promise.all([
      owner.mutation(events.checkIn, { id: gathering, token }),
      owner.mutation(events.checkIn, { id: gathering, ownerId: core.id }),
    ]);
    expect(attempts.map(({ result }) => result).sort()).toEqual(["already", "checkedIn"]);
    expect((await core.query(events.mine, { page: 1, pageSize: 25 })).total).toBe(1);
  });

  it("checks a member in by their scanned card while open, and reports a repeat scan with the first time", async () => {
    const { t, owner, core, gathering } = await world();
    const token = await tokenOf(core);
    await expect(owner.mutation(events.checkIn, { id: gathering, token })).rejects.toThrow(/belum dibuka/);
    await owner.mutation(events.setStatus, { id: gathering, status: "open" });
    const first = await owner.mutation(events.checkIn, { id: gathering, token });
    expect(first).toMatchObject({ result: "checkedIn", name: "Citra Core" });
    expect(await owner.mutation(events.checkIn, { id: gathering, token })).toEqual({ result: "already", name: "Citra Core", checkedInAt: (first as { checkedInAt: number }).checkedInAt });
    const detail = (await owner.query(events.get, { id: gathering, ...firstPage }))!;
    expect(detail.checkIns.rows).toEqual([expect.objectContaining({ name: "Citra Core", method: "scan", by: "Pemilik", outsideAudience: false })]);
    expect(detail).toMatchObject({ came: 1, absent: 0 });
    expect(await t.run((ctx) => ctx.select().from(checkIns))).toHaveLength(1);
  });

  it("warns before checking in someone outside the audience, then marks them", async () => {
    const { owner, member, gathering } = await world();
    await owner.mutation(events.setStatus, { id: gathering, status: "open" });
    const token = await tokenOf(member);
    expect(await owner.mutation(events.checkIn, { id: gathering, token })).toEqual({ result: "outside", name: "Rania Member", memberType: "member", division: null });
    expect(await owner.mutation(events.checkIn, { id: gathering, token, allowOutside: true })).toMatchObject({ result: "checkedIn" });
    expect((await owner.query(events.get, { id: gathering, ...firstPage }))!.checkIns.rows[0]).toMatchObject({ name: "Rania Member", outsideAudience: true });
  });

  it("refuses cards that are not valid", async () => {
    const { owner, core, gathering } = await world();
    await owner.mutation(events.setStatus, { id: gathering, status: "open" });
    const token = await tokenOf(core);
    await core.mutation(cards.reissue, {});
    for (const bad of [token, "not-a-token"]) await expect(owner.mutation(events.checkIn, { id: gathering, token: bad })).rejects.toThrow(/tidak berlaku/);
  });

  it("lets a door helper who is not staff check people in by scanning, and nothing more", async () => {
    const { t, owner, core, member, sekben, gathering } = await world();
    const token = await tokenOf(core);
    await owner.mutation(events.setStatus, { id: gathering, status: "open" });
    // Before being added, the scan shows Sari the guest view and the door refuses her.
    expect((await sekben.query(cards.verify, { token })).viewer).toBe("guest");
    await expect(sekben.mutation(events.checkIn, { id: gathering, token })).rejects.toThrow(/hanya untuk/);
    await owner.mutation(events.setHelper, { id: gathering, ownerId: sekben.id, helper: true });
    expect(await sekben.query(viewer, {})).toMatchObject({ role: "member", doorHelper: true });
    const scan = await sekben.query(cards.verify, { token });
    expect(scan).toMatchObject({ viewer: "helper", status: "valid", card: { name: "Citra Core", number: expect.any(String) }, gatherings: [{ id: gathering, title: "Rapat Core Team", checkedInAt: null, inAudience: true }] });
    expect(await sekben.mutation(events.checkIn, { id: gathering, token })).toMatchObject({ result: "checkedIn" });
    expect((await sekben.query(cards.verify, { token })).gatherings).toEqual([expect.objectContaining({ checkedInAt: expect.any(Number) })]);
    // The door's list, without the helpers' names, and manual check-in for someone without their phone.
    const door = (await sekben.query(events.get, { id: gathering, ...firstPage }))!;
    expect(door).toMatchObject({ staff: false, helpers: [] });
    await sekben.mutation(events.checkIn, { id: gathering, ownerId: member.id, allowOutside: true });
    expect((await sekben.query(events.list, allGatherings)).rows.map((row) => row.checkIns)).toEqual([2]);
    expect((await sekben.query(events.absent, { id: gathering, search: "Citra" })).rows).toEqual([]);
    await expect(sekben.query(events.exportCheckIns, { id: gathering })).rejects.toThrow();
    // Managing stays with staff.
    await expect(sekben.mutation(events.setStatus, { id: gathering, status: "closed" })).rejects.toThrow(/hanya untuk/);
    await expect(sekben.mutation(events.update, { id: gathering, values: values("Lain") })).rejects.toThrow(/hanya untuk/);
    await expect(sekben.mutation(events.setHelper, { id: gathering, ownerId: member.id, helper: true })).rejects.toThrow(/hanya untuk/);
    // A helper of one gathering is not a helper of another.
    const other = await owner.mutation(events.create, { values: values("Kumpul member", ["member"]) });
    await owner.mutation(events.setStatus, { id: other, status: "open" });
    await expect(sekben.mutation(events.checkIn, { id: other, token })).rejects.toThrow(/hanya untuk/);
    const log = await t.run((ctx) => ctx.select().from(accessLog));
    expect(log.map(({ change, targetId, from, to, gatheringId }) => ({ change, targetId, from, to, gatheringId }))).toEqual([{ change: "gatheringHelper", targetId: sekben.id, from: "off", to: "on", gatheringId: gathering }]);
  });

  it("freezes the list once closed, and keeps a gathering with check-ins out of draft", async () => {
    const { owner, core, member, gathering } = await world();
    await owner.mutation(events.setStatus, { id: gathering, status: "open" });
    await owner.mutation(events.checkIn, { id: gathering, ownerId: core.id });
    await owner.mutation(events.setStatus, { id: gathering, status: "closed" });
    await expect(owner.mutation(events.checkIn, { id: gathering, ownerId: member.id, allowOutside: true })).rejects.toThrow(/ditutup/);
    const [row] = (await owner.query(events.get, { id: gathering, ...firstPage }))!.checkIns.rows;
    await expect(owner.mutation(events.removeCheckIn, { id: row.id })).rejects.toThrow(/ditutup/);
    await expect(owner.mutation(events.setStatus, { id: gathering, status: "draft" })).rejects.toThrow(/draft/);
    await expect(owner.mutation(events.remove, { id: gathering })).rejects.toThrow(/Hanya draft/);
    await owner.mutation(events.setStatus, { id: gathering, status: "open" });
    await owner.mutation(events.removeCheckIn, { id: row.id });
    expect((await owner.query(events.get, { id: gathering, ...firstPage }))!.checkIns.rows).toEqual([]);
  });

  it("lists a member's own check-ins", async () => {
    const { owner, core, gathering } = await world();
    await owner.mutation(events.setStatus, { id: gathering, status: "open" });
    await owner.mutation(events.checkIn, { id: gathering, ownerId: core.id });
    expect(await core.query(events.mine, { page: 1, pageSize: 25 })).toEqual({ rows: [expect.objectContaining({ title: "Rapat Core Team", venue: "Javano Coffee, Private Room 2" })], total: 1, page: 1, pageSize: 25, pageCount: 1 });
  });

  it("pages a member's own check-ins newest first, past the newest 50, to them alone (#787)", async () => {
    const { t, owner, core, member, gathering } = await world();
    const start = Date.now();
    await t.run(async (ctx) => {
      const [base] = await ctx.select().from(gatherings).where(eq(gatherings.id, gathering));
      for (let index = 1; index <= 60; index++) {
        const [{ id }] = await ctx.insert(gatherings).values({ ...base, id: crypto.randomUUID(), title: `Kumpul ${index}`, status: "closed" }).returning();
        await ctx.insert(checkIns).values({ gatheringId: id, ownerId: core.id, checkedInAt: start + index * 60_000, checkedInBy: owner.id, method: "scan", outsideAudience: false });
      }
    });
    const read = (page: number, pageSize = 25) => core.query(events.mine, { page, pageSize });
    const first = await read(1);
    expect(first).toMatchObject({ total: 60, page: 1, pageCount: 3 });
    expect(first.rows.slice(0, 2).map((row) => row.title)).toEqual(["Kumpul 60", "Kumpul 59"]);
    // The oldest, past the 50 the card page used to stop at, and a page past the end comes back to the last.
    const last = await read(9);
    expect(last).toMatchObject({ page: 3, pageCount: 3 });
    expect(last.rows.map((row) => row.title)).toEqual(Array.from({ length: 10 }, (_, index) => `Kumpul ${10 - index}`));
    expect((await read(1, 500)).pageSize).toBe(100);
    expect(await member.query(events.mine, { page: 1, pageSize: 25 })).toMatchObject({ rows: [], total: 0 });
    await expect(t.query(events.mine, { page: 1, pageSize: 25 })).rejects.toThrow();
  });

  it("deletes check-ins and helper grants with the account", async () => {
    const { t, owner, core, sekben, gathering } = await world();
    await owner.mutation(events.setStatus, { id: gathering, status: "open" });
    await owner.mutation(events.checkIn, { id: gathering, ownerId: core.id });
    await owner.mutation(events.setHelper, { id: gathering, ownerId: sekben.id, helper: true });
    expect(await owner.mutation(deleteAccount, { ownerId: core.id, confirmName: "Citra Core" })).toMatchObject({ checkIns: 1, helperGrants: 0 });
    expect(await owner.mutation(deleteAccount, { ownerId: sekben.id, confirmName: "Sari Sekben" })).toMatchObject({ checkIns: 0, helperGrants: 1 });
    expect(await t.run((ctx) => ctx.select().from(checkIns))).toEqual([]);
    expect((await t.run((ctx) => ctx.select().from(gatherings).where(eq(gatherings.id, gathering))))[0].helpers).toEqual([]);
  });

  it("pages who came, finds a name among them, and counts the audience still to come (#685)", async () => {
    const { t, owner, member, sekben } = await world();
    const meetup = await owner.mutation(events.create, { values: values("Kumpul member", ["member", "core"]) });
    await owner.mutation(events.setStatus, { id: meetup, status: "open" });
    const extra = await Promise.all(["Dewi Anggota", "Eko Anggota"].map((name, index) => account(t, `x${index}@example.com`, name)));
    for (const who of [member, sekben, ...extra]) await owner.mutation(events.checkIn, { id: meetup, ownerId: who.id });
    const first = (await owner.query(events.get, { id: meetup, search: "", page: 1, pageSize: 3 }))!;
    expect(first).toMatchObject({ came: 4, absent: 1, checkIns: { total: 4, page: 1, pageCount: 2 } });
    expect(first.checkIns.rows).toHaveLength(3);
    expect(first.checkIns.rows[0]).not.toHaveProperty("campus");
    const second = (await owner.query(events.get, { id: meetup, search: "", page: 2, pageSize: 3 }))!;
    expect([...first.checkIns.rows, ...second.checkIns.rows].map((row) => row.name).sort()).toEqual(["Dewi Anggota", "Eko Anggota", "Rania Member", "Sari Sekben"]);
    expect(await owner.query(events.get, { id: meetup, search: "dewi", page: 1, pageSize: 3 })).toMatchObject({ came: 4, checkIns: { total: 1, rows: [{ name: "Dewi Anggota" }] } });
    // The stored counts give the same audience once rebuilt.
    await t.mutation(rebuild, {});
    expect((await owner.query(events.get, { id: meetup, ...firstPage }))!.absent).toBe(1);
  });

  it("finds members still to come by name, for checking in by hand (#685)", async () => {
    const { t, owner, member } = await world();
    const meetup = await owner.mutation(events.create, { values: values("Kumpul member", ["member"]) });
    await owner.mutation(events.setStatus, { id: meetup, status: "open" });
    const [rina, rini] = await Promise.all(["Rina Anggota", "Rini Anggota"].map((name, index) => account(t, `r${index}@example.com`, name)));
    await owner.mutation(setActive, { ownerId: rini.id, active: false });
    await owner.mutation(events.checkIn, { id: meetup, ownerId: member.id });
    expect(await owner.query(events.absent, { id: meetup, search: "r" })).toEqual({ rows: [], more: false });
    expect(await owner.query(events.absent, { id: meetup, search: "anggota" })).toEqual({
      rows: [{ ownerId: rina.id, name: "Rina Anggota", campus: "IPB University", memberType: "member", division: null }], more: false,
    });
    // Neither someone who came nor someone outside the audience.
    for (const search of ["rania", "citra"]) expect((await owner.query(events.absent, { id: meetup, search })).rows).toEqual([]);
    await expect(member.query(events.absent, { id: meetup, search: "rina" })).rejects.toThrow(/hanya untuk/);
  });

  it("exports every check-in for staff, oldest first, with campus and study programme (#685)", async () => {
    const { t, owner, core, member, gathering } = await world();
    await owner.mutation(events.setStatus, { id: gathering, status: "open" });
    await owner.mutation(events.checkIn, { id: gathering, ownerId: member.id, allowOutside: true });
    await owner.mutation(events.checkIn, { id: gathering, ownerId: core.id });
    // Rania came first.
    await t.run(async (ctx) => {
      for (const row of await ctx.select().from(checkIns)) await ctx.update(checkIns).set({ checkedInAt: row.ownerId === member.id ? 1000 : 2000 }).where(eq(checkIns.id, row.id));
    });
    const rows = await owner.query(events.exportCheckIns, { id: gathering });
    expect(rows.map((row) => row.name)).toEqual(["Rania Member", "Citra Core"]);
    expect(rows[1]).toMatchObject({ campus: "IPB University", studyProgram: "Ilmu Komputer", memberType: "core", division: "Technical", method: "manual", by: "Pemilik", outsideAudience: false });
  });
});
