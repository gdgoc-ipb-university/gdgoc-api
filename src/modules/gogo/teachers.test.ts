import { describe, expect, it } from "bun:test";
import { account, giveRole, takeRole } from "../../../test/accounts";
import { authAccount } from "../../db/schema/auth";
import { gogoAudit, gogoChannels, gogoTeachers } from "../../db/schema/gogo";
import { accessLog } from "../dashboard/access-log";
import { setActive } from "../dashboard/manage";
import { member as readMember } from "../dashboard/member";
import { members } from "../dashboard/members";
import { auditLog } from "./audit";
import { saveChannel } from "./channels";
import { addFact, facts, overview, pinFact, removeFact } from "./facts";
import { auditRows, everything, fact, linkMember, staffFixture, teacherId } from "./staff-fixture";
import { allowTeacher, removeTeacher, teacherCandidates, teachers } from "./teachers";

const gogoWorld = staffFixture();
const allTeachers = { search: "", page: 1, pageSize: 100 };

describe("the audit trail", () => {
  it("reads newest first, names the account and shows a fact's text only while it exists", async () => {
    const { t, admin } = gogoWorld();
    const kept = await admin.mutation(addFact, fact);
    const gone = await admin.mutation(addFact, { ...fact, text: "Rapat Core Team tiap Senin malam" });
    await admin.mutation(removeFact, { id: gone });
    await t.run((db) => db.insert(gogoAudit).values({ at: Date.now() + 1, via: "chat", action: "factAdded", target: kept, detail: "fact" }));
    const { page } = await admin.query(auditLog, { paginationOpts: { numItems: 10, cursor: null } });
    expect(page.map((row) => [row.action, row.via, row.actor, row.subject])).toEqual([
      ["factAdded", "chat", null, fact.text],
      ["factDeleted", "dashboard", "Admin Satu", null],
      ["factAdded", "dashboard", "Admin Satu", null],
      ["factAdded", "dashboard", "Admin Satu", fact.text],
    ]);
  });

  it("rejects a cursor with the wrong sort key", async () => {
    const { admin } = gogoWorld();
    const cursor = Buffer.from(JSON.stringify([123, "wrong", "id"])).toString("base64url");
    await expect(admin.query(auditLog, { paginationOpts: { cursor, numItems: 5 } })).rejects.toThrow(/tidak dikenali/);
  });

  it("keeps one area's changes, a page at a time, with an import in both memory and teachers (#685)", async () => {
    const { t, admin } = gogoWorld();
    await t.run(async (db) => {
      const row = (at: number, action: typeof gogoAudit.$inferSelect.action, target = "x") => db.insert(gogoAudit).values({ at, via: "gogo", action, target });
      await row(1, "imported");
      for (let i = 0; i < 30; i++) await row(10 + i, "factAdded");
      await row(50, "teacherAllowed", teacherId);
      await row(60, "channelsReset", "all");
      await row(70, "factDeleted");
    });
    const read = async (area: "all" | "memory" | "teachers" | "channels" | undefined, cursor: string | null = null) =>
      admin.query(auditLog, { paginationOpts: { numItems: 25, cursor }, ...(area ? { area } : {}) });
    expect((await read("channels")).page.map((row) => row.action)).toEqual(["channelsReset"]);
    expect((await read("teachers")).page.map((row) => row.action)).toEqual(["teacherAllowed", "imported"]);
    const memory = await read("memory");
    expect(memory.page.map((row) => row.action)).toEqual(["factDeleted", ...Array(24).fill("factAdded")]);
    const rest = await read("memory", memory.continueCursor);
    expect([rest.page.length, rest.page.at(-1)?.action, rest.isDone]).toEqual([7, "imported", true]);
    // Without an area, as from a tab opened before the tabs, every change.
    expect((await read(undefined)).page.slice(0, 3).map((row) => row.action)).toEqual(["factDeleted", "channelsReset", "teacherAllowed"]);
    expect((await read("all")).page).toHaveLength(25);
  });
});

describe("trusted teachers", () => {
  it("lets owners allow and remove teachers, admins only see them, and logs both", async () => {
    const { t, owner, admin, member } = gogoWorld();
    await linkMember(t, member.id, teacherId, "rania");
    expect(await admin.query(overview, {})).toMatchObject({ canManageTeachers: false });
    await expect(owner.mutation(allowTeacher, { discordId: "rania" })).rejects.toThrow(/bukan ID Discord/);
    expect(await owner.query(teacherCandidates, { search: "Rania" })).toEqual([{ discordId: teacherId, name: "Rania Member", username: "rania" }]);
    expect(await owner.query(teacherCandidates, { search: "R" })).toEqual([]);

    await owner.mutation(allowTeacher, { discordId: ` ${teacherId} ` });
    await owner.mutation(allowTeacher, { discordId: teacherId });
    const seen = await admin.query(teachers, allTeachers);
    expect(seen.rows).toEqual([{ discordId: teacherId, name: "Rania Member", allowedAt: expect.any(Number), allowedBy: { via: "dashboard", name: "Pemilik" } }]);
    expect(await owner.query(teacherCandidates, { search: "Rania" })).toEqual([]);

    await owner.mutation(removeTeacher, { discordId: teacherId });
    await expect(owner.mutation(removeTeacher, { discordId: teacherId })).rejects.toThrow(/sudah tidak ada/);
    expect((await admin.query(teachers, allTeachers)).rows).toEqual([]);
    // Allowed again, the same row comes back with a new version.
    await owner.mutation(allowTeacher, { discordId: teacherId });
    const rows = await t.run((db) => db.select().from(gogoTeachers));
    expect(rows).toHaveLength(1);
    expect(rows[0].removedAt).toBeNull();
    expect(rows[0].version).toBe(3);
    expect((await auditRows(t)).map((row) => [row.action, row.target])).toEqual([["teacherAllowed", teacherId], ["teacherRemoved", teacherId], ["teacherAllowed", teacherId]]);
  });

  it("finds dotted usernames but never offers a stale Discord identity by name or username", async () => {
    const { t, owner, member } = gogoWorld();
    await linkMember(t, member.id, teacherId, "kopi.dev");
    const find = (search: string) => owner.query(teacherCandidates, { search });
    expect(await find("kopi.dev")).toEqual([{ discordId: teacherId, name: "Rania Member", username: "kopi.dev" }]);
    await t.run((db) => db.delete(authAccount));
    expect(await find("kopi.dev")).toEqual([]);
    expect(await find("Rania")).toEqual([]);
  });

  it("finds members by Discord username as well as by name, once each, up to 10 (#673)", async () => {
    const { t, owner, member, admin } = gogoWorld();
    await linkMember(t, member.id, teacherId, "rania_kopi");
    await linkMember(t, admin.id, "223456789012345678", "rania.admin", "pending");
    const candidate = { discordId: teacherId, name: "Rania Member", username: "rania_kopi" };
    expect(await owner.query(teacherCandidates, { search: "rania_ko" })).toEqual([candidate]);
    // Rania matches by name and by username, and comes back once; the admin's link hasn't joined the server.
    expect(await owner.query(teacherCandidates, { search: "Rania" })).toEqual([candidate]);
    await owner.mutation(allowTeacher, { discordId: teacherId });
    expect(await owner.query(teacherCandidates, { search: "rania_ko" })).toEqual([]);

    for (let i = 0; i < 12; i++) {
      const extra = await account(t, `nadia${i}@example.com`, { name: `Peserta ${i}` });
      await linkMember(t, extra.id, `3${String(i).padStart(2, "0")}456789012345678`, `nadia${i}`);
    }
    expect(await owner.query(teacherCandidates, { search: "nadia" })).toHaveLength(10);
  });

  it("names an Administrator who allowed a teacher in Discord", async () => {
    const { t, admin } = gogoWorld();
    await t.run(async (db) => {
      await db.insert(gogoTeachers).values({ discordId: teacherId, name: "Raka", allowedAt: 1, allowedBy: "discord:223456789012345678", version: 1 });
      await db.insert(gogoTeachers).values({ discordId: "323456789012345678", name: "Sari", allowedAt: 2, allowedBy: "discord:223456789012345678", version: 2 });
      await db.insert(gogoTeachers).values({ discordId: "223456789012345678", name: "Admin Discord", allowedAt: 0, allowedBy: "discord:223456789012345678", version: 3, removedAt: 5 });
    });
    expect((await admin.query(teachers, allTeachers)).rows.map((row) => [row.name, row.allowedBy])).toEqual([
      ["Sari", { via: "discord", name: "Admin Discord" }], ["Raka", { via: "discord", name: "Admin Discord" }],
    ]);
  });
});

describe("a page of teachers (#787)", () => {
  it("pages the teachers newest first, found by the name the bot saw, the Discord ID or a member's name, for staff only", async () => {
    const { t, admin, member } = gogoWorld();
    const id = (index: number) => `9${String(index).padStart(2, "0")}456789012345678`;
    await t.run(async (db) => {
      for (let index = 1; index <= 12; index++) await db.insert(gogoTeachers).values({ discordId: id(index), name: `guru${index}`, allowedAt: index, allowedBy: "discord:", version: index });
      await db.insert(gogoTeachers).values({ discordId: id(13), name: "guru13", allowedAt: 13, allowedBy: "discord:", version: 13, removedAt: 14 });
    });
    // Rania linked Discord as the bot's "guru3": found by her name on the site as well.
    await linkMember(t, member.id, id(3), "rania");
    const read = (args: Partial<typeof allTeachers>) => admin.query(teachers, { ...allTeachers, ...args });
    const second = await read({ page: 2, pageSize: 5 });
    expect(second).toMatchObject({ all: 12, total: 12, page: 2, pageSize: 5, pageCount: 3 });
    expect(second.rows.map((row) => row.name)).toEqual(["guru7", "guru6", "guru5", "guru4", "Rania Member"]);
    expect(await read({ page: 9, pageSize: 5 })).toMatchObject({ page: 3, pageCount: 3, rows: [{ name: "guru2" }, { name: "guru1" }] });
    expect((await read({ pageSize: 500 })).pageSize).toBe(100);

    expect((await read({ search: "GURU1" })).rows.map((row) => row.discordId)).toEqual([id(12), id(11), id(10), id(1)]);
    expect((await read({ search: id(4).slice(0, 4) })).rows.map((row) => row.name)).toEqual(["guru4"]);
    const byName = await read({ search: "rania" });
    expect(byName).toMatchObject({ all: 12, total: 1, rows: [{ discordId: id(3), name: "Rania Member" }] });
    expect((await read({ search: "guru13" })).total).toBe(0);
    await expect(member.query(teachers, allTeachers)).rejects.toThrow(/“Kelola Gogo”/);
  });
});

describe("Moderator Discord (#673)", () => {
  it("manages the memory, channels and teachers, and loses it when revoked or deactivated", async () => {
    const { t, owner, member } = gogoWorld();
    const moderator = member;
    await expect(moderator.query(overview, {})).rejects.toThrow(/“Kelola Gogo”/);
    await giveRole(t, owner, moderator.id, "gogoModerator");

    expect(await moderator.query(overview, {})).toMatchObject({ canManageTeachers: true });
    const id = await moderator.mutation(addFact, fact);
    expect((await moderator.query(facts, everything)).rows[0]).toMatchObject({ id, addedBy: "Rania Member" });
    await moderator.mutation(pinFact, { id, pinned: true });
    await t.run((db) => db.insert(gogoChannels).values(channel("1571107405788618853", "ngobrol", true, 1)));
    await moderator.mutation(saveChannel, { channelId: "1571107405788618853", ...settings, chimes: false });
    await moderator.mutation(allowTeacher, { discordId: teacherId });
    expect((await moderator.query(teachers, allTeachers)).rows).toEqual([expect.objectContaining({ discordId: teacherId, allowedBy: { via: "dashboard", name: "Rania Member" } })]);
    expect((await auditRows(t)).map((row) => [row.action, row.actorId])).toEqual([
      ["factAdded", moderator.id], ["factPinned", moderator.id], ["channelChanged", moderator.id], ["teacherAllowed", moderator.id],
    ]);
    // Nothing else opens: the member list, a member's page and the access log stay staff's and owners'.
    await expect(moderator.query(members, { search: "", filters: {}, page: 1, pageSize: 25 })).rejects.toThrow(/hanya untuk pemegang izin/);
    await expect(moderator.query(readMember, { ownerId: owner.id })).rejects.toThrow(/hanya untuk pemegang izin/);
    await expect(moderator.query(accessLog, { paginationOpts: { numItems: 10, cursor: null } })).rejects.toThrow(/“Lihat riwayat akses”/);

    await owner.mutation(setActive, { ownerId: moderator.id, active: false });
    await expect(moderator.query(facts, everything)).rejects.toThrow(/dinonaktifkan/);
    await owner.mutation(setActive, { ownerId: moderator.id, active: true });
    expect((await moderator.query(facts, everything)).rows).toHaveLength(1);
    await takeRole(t, owner, moderator.id, "gogoModerator");
    await expect(moderator.mutation(removeTeacher, { discordId: teacherId })).rejects.toThrow(/“Kelola pengajar Gogo”/);
  });

  it("gives an admin the teachers, which the admin role alone does not", async () => {
    const { t, owner, admin } = gogoWorld();
    await expect(admin.mutation(allowTeacher, { discordId: teacherId })).rejects.toThrow(/“Kelola pengajar Gogo”/);
    await giveRole(t, owner, admin.id, "gogoModerator");
    expect(await admin.query(overview, {})).toMatchObject({ canManageTeachers: true });
    await admin.mutation(allowTeacher, { discordId: teacherId });
    expect((await admin.query(teachers, allTeachers)).rows).toHaveLength(1);
  });
});

const channel = (channelId: string, name: string, envChat: boolean, position: number) => ({
  channelId, name, category: "Komunitas", position, envChat, gone: false, reads: envChat, chimes: true, liveliness: "normal" as const, paused: false, version: 0, updatedAt: 1,
});
const settings = { reads: true, chimes: true, liveliness: "normal" as const, paused: false, pausedUntil: null };
