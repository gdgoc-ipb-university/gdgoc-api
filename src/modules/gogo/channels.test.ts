import { describe, expect, it } from "bun:test";
import type { ChannelFilter } from "../../../packages/shared/src/lib/gogo";
import { gogoActivity, gogoChannels, gogoDays } from "../../db/schema/gogo";
import * as gogo from "./channels";
import { auditRows, staffFixture } from "./staff-fixture";

const gogoWorld = staffFixture();
const hour = 3_600_000;
const allChannels = () => ({ search: "", show: "all" as ChannelFilter, keep: [] as string[], now: Date.now(), page: 1, pageSize: 100 });
describe("a page of channels (#787)", () => {
  it("pages the channels by tab, found by name or category, keeping the changed ones on their tab, for staff only", async () => {
    const { t, admin, member } = gogoWorld();
    const now = Date.now();
    await t.run(async (db) => {
      for (let index = 1; index <= 8; index++) await db.insert(gogoChannels).values({ ...channel(`157110740578861${8800 + index}`, `kanal-${index}`, index % 2 === 0, index), category: index <= 4 ? "Komunitas" : "Belajar" });
      await db.insert(gogoChannels).values({ ...channel("1571107405788619000", "dijeda", true, 9), paused: true, pausedUntil: now + hour });
      await db.insert(gogoChannels).values({ ...channel("1571107405788619001", "hilang", true, 10), gone: true });
    });
    const read = (args: Partial<ReturnType<typeof allChannels>>) => admin.query(gogo.channels, { ...allChannels(), now, ...args });
    const all = await read({});
    expect(all).toMatchObject({ configured: false, all: 9, total: 9, counts: { all: 9, read: 5, unread: 4, paused: 1 } });
    // By category, then position.
    expect(all.rows.map((row) => row.name)).toEqual(["kanal-5", "kanal-6", "kanal-7", "kanal-8", "kanal-1", "kanal-2", "kanal-3", "kanal-4", "dijeda"]);
    const readTab = await read({ show: "read", page: 2, pageSize: 3 });
    expect(readTab).toMatchObject({ total: 5, page: 2, pageCount: 2 });
    expect(readTab.rows.map((row) => row.name)).toEqual(["kanal-4", "dijeda"]);
    expect(await read({ show: "read", page: 7, pageSize: 3 })).toMatchObject({ page: 2, pageCount: 2 });
    expect((await read({ pageSize: 500 })).pageSize).toBe(100);

    // The search covers the name, with or without "#", and the category; the counts follow it.
    expect(await read({ search: "#kanal-1" })).toMatchObject({ total: 1, counts: { all: 1, read: 0, unread: 1, paused: 0 } });
    expect((await read({ search: "belajar", show: "unread" })).rows.map((row) => row.name)).toEqual(["kanal-5", "kanal-7"]);
    // A kept channel stays on a tab it no longer fits, without counting there.
    expect((await read({ show: "read", keep: ["1571107405788618801"] })).rows.map((row) => row.name)).toEqual(["kanal-6", "kanal-8", "kanal-1", "kanal-2", "kanal-4", "dijeda"]);
    // A pause that ended by the page's minute is off Dijeda.
    expect(await read({ show: "paused", now: now + 2 * hour })).toMatchObject({ total: 0, counts: { paused: 0 } });
    await expect(member.query(gogo.channels, allChannels())).rejects.toThrow(/“Kelola Gogo”/);
  });
});

const channel = (channelId: string, name: string, envChat: boolean, position: number) => ({
  channelId, name, category: "Komunitas", position, envChat, gone: false, reads: envChat, chimes: true, liveliness: "normal" as const, paused: false, version: 0, updatedAt: 1,
});
const settings = { reads: true, chimes: true, liveliness: "normal" as const, paused: false, pausedUntil: null };

describe("channel settings", () => {
  it("starts from the environment, and the first save makes the site decide, giving every channel a version", async () => {
    const { t, admin } = gogoWorld();
    await t.run(async (db) => {
      await db.insert(gogoChannels).values(channel("1571107405788618853", "ngobrol", true, 2));
      await db.insert(gogoChannels).values(channel("1571107405788618854", "pengumuman", false, 1));
      await db.insert(gogoChannels).values({ ...channel("1571107405788618855", "lama", true, 3), gone: true });
    });
    const before = await admin.query(gogo.channels, allChannels());
    expect(before.configured).toBe(false);
    expect(before.rows.map((row) => [row.name, row.reads])).toEqual([["pengumuman", false], ["ngobrol", true]]);

    await admin.mutation(gogo.saveChannel, { channelId: "1571107405788618853", ...settings, liveliness: "lively" });
    const after = await admin.query(gogo.channels, allChannels());
    expect(after.configured).toBe(true);
    expect(after.rows.find((row) => row.name === "ngobrol")).toMatchObject({ liveliness: "lively", reads: true });
    const versions = (await t.run((db) => db.select().from(gogoChannels))).map((row) => row.version);
    expect(new Set(versions).size).toBe(3);
    expect(Math.min(...versions)).toBeGreaterThan(0);
    expect((await auditRows(t)).map((row) => row.detail)).toEqual(["configured,liveliness=lively"]);
    // The same settings again change nothing.
    await admin.mutation(gogo.saveChannel, { channelId: "1571107405788618853", ...settings, liveliness: "lively" });
    expect(await auditRows(t)).toHaveLength(1);
  });

  it("pauses until a time or until resumed, refuses odd pause ends and unknown channels, and resets to the environment", async () => {
    const { t, admin } = gogoWorld();
    await t.run((db) => db.insert(gogoChannels).values(channel("1571107405788618853", "ngobrol", true, 1)));
    const id = "1571107405788618853", later = Date.now() + hour;
    await expect(admin.mutation(gogo.saveChannel, { channelId: "1", ...settings })).rejects.toThrow(/belum dilaporkan/);
    await expect(admin.mutation(gogo.saveChannel, { channelId: id, ...settings, paused: true, pausedUntil: Date.now() - 1 })).rejects.toThrow(/Jeda/);
    await admin.mutation(gogo.saveChannel, { channelId: id, ...settings, paused: true, pausedUntil: later });
    await admin.mutation(gogo.saveChannel, { channelId: id, ...settings, reads: false, chimes: false, paused: true, pausedUntil: null });
    expect((await admin.query(gogo.channels, allChannels())).rows[0]).toMatchObject({ reads: false, chimes: false, paused: true, pausedUntil: null });

    await admin.mutation(gogo.resetChannels, {});
    await admin.mutation(gogo.resetChannels, {});
    expect(await admin.query(gogo.channels, allChannels())).toMatchObject({ configured: false, rows: [{ reads: true, chimes: true, liveliness: "normal", paused: false, pausedUntil: null }] });
    expect((await auditRows(t)).map((row) => row.detail ?? row.action)).toEqual([`configured,paused=${later}`, "reads=off,chimes=off,paused=on", "channelsReset"]);
  });
});

describe("activity", () => {
  it("returns each of the last days with its counts, limit use and channel names", async () => {
    const { t, admin } = gogoWorld();
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(Date.now());
    const counts = { answers: 4, chimeIns: 1, reactions: 2, requests: 9, limited: 0, learned: 1, costMicroUsd: 1200, updatedAt: 1 };
    const use = { used: 1, cap: 10 };
    await t.run(async (db) => {
      await db.insert(gogoChannels).values(channel("1571107405788618853", "ngobrol", true, 1));
      await db.insert(gogoActivity).values({ day: today, channelId: "1571107405788618853", ...counts });
      await db.insert(gogoActivity).values({ day: today, channelId: "dm", ...counts, answers: 1 });
      await db.insert(gogoDays).values({ day: today, limits: { answers: use, chimeIns: use, digests: use, triage: use }, updatedAt: 1 });
    });
    const result = await admin.query(gogo.activity, { days: 7 });
    expect(result.days).toHaveLength(7);
    expect(result.days[0]).toEqual({ day: expect.any(String), limits: null, channels: [] });
    expect(result.days[6]).toMatchObject({ day: today, limits: { answers: use }, channels: [{ channelId: "1571107405788618853", answers: 4 }, { channelId: "dm", answers: 1 }] });
    expect(result.channels).toEqual([{ channelId: "1571107405788618853", name: "ngobrol" }, { channelId: "dm", name: null }]);
  });
});
