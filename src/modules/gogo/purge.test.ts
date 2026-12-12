import { afterEach, beforeEach, expect, it, setSystemTime } from "bun:test";
import { wibDay } from "../../../packages/shared/src/lib/gathering";
import { TOMBSTONE_MS } from "../../../packages/shared/src/lib/gogo";
import { type ApiTest, apiTest } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { gogoActivity, gogoAudit, gogoChannels, gogoDays, gogoFacts, gogoState, gogoTeachers } from "../../db/schema/gogo";
import { jobHandlers } from "../../jobs/handlers";
import { purge } from "./purge";

let t: ApiTest;
const day = 86_400_000;
const now = Date.UTC(2026, 11, 10, 17, 5); // Five minutes into the next WIB day.
const base = { kind: "fact" as const, text: "", topic: "", source: "member" as const, triggers: [], pinned: false, createdAt: 1, lastUsedAt: 1 };
beforeEach(async () => { t = await apiTest(); setSystemTime(now); });
afterEach(async () => { setSystemTime(); await t.database.drop(); });

it("purges tombstones after 30 days, raising the floor, audit rows after a year and counts and gone channels after 90 days", async () => {
  const old = now - 31 * day, recent = now - day;
  const { db } = t.database;
  await t.run(async (tx) => {
    await tx.insert(gogoFacts).values([{ ...base, version: 7, deletedAt: old }, { ...base, version: 9, deletedAt: recent }, { ...base, text: "hidup", version: 10 }]);
    await tx.insert(gogoTeachers).values({ discordId: "123456789012345678", allowedAt: 1, allowedBy: "x", version: 8, removedAt: old });
    await tx.insert(gogoState).values({ version: 10, floor: 0, channelsConfigured: false });
    await tx.insert(gogoAudit).values([
      { at: now - 400 * day, via: "gogo", action: "factDeleted", target: "x" },
      { at: recent, via: "gogo", action: "factDeleted", target: "y" },
    ]);
    const counts = { answers: 1, chimeIns: 0, reactions: 0, requests: 1, limited: 0, learned: 0, costMicroUsd: 1, updatedAt: 1 };
    const use = { used: 1, cap: 1 };
    for (const date of [wibDay(now - 91 * day), wibDay(now - 90 * day)]) {
      await tx.insert(gogoActivity).values({ day: date, channelId: "dm", ...counts });
      await tx.insert(gogoDays).values({ day: date, limits: { answers: use, chimeIns: use, digests: use, triage: use }, updatedAt: 1 });
    }
    const channel = { name: "lama", position: 1, envChat: false, reads: false, chimes: true, liveliness: "normal" as const, paused: false, version: 1, updatedAt: 1 };
    await tx.insert(gogoChannels).values([
      { ...channel, channelId: "1", gone: true, goneAt: now - 91 * day },
      { ...channel, channelId: "2", gone: true, goneAt: recent },
      { ...channel, channelId: "3", gone: false },
    ]);
  });
  await jobHandlers["gogo.purge"]!({ db, config: testConfig(), signal: new AbortController().signal }, {});
  expect((await db.select().from(gogoFacts).orderBy(gogoFacts.version)).map((row) => row.version)).toEqual([9, 10]);
  expect(await db.select().from(gogoTeachers)).toEqual([]);
  // A bot already at version 10 must replace its channel map. A second purge deletes nothing.
  expect(await db.select().from(gogoState)).toMatchObject([{ floor: 11, version: 11 }]);
  await t.mutation(purge, {});
  expect(await db.select().from(gogoState)).toMatchObject([{ floor: 11, version: 11 }]);
  expect(await db.select().from(gogoAudit)).toMatchObject([{ target: "y" }]);
  expect(await db.select().from(gogoActivity)).toMatchObject([{ day: wibDay(now - 90 * day) }]);
  expect(await db.select().from(gogoDays)).toHaveLength(1);
  expect((await db.select().from(gogoChannels).orderBy(gogoChannels.channelId)).map((row) => row.channelId)).toEqual(["2", "3"]);
});

it("moves the floor only for the oldest 500 at a time and retains the exact cutoff", async () => {
  const { db } = t.database;
  await db.insert(gogoFacts).values(Array.from({ length: 502 }, (_, i) => ({ ...base, version: i + 1, deletedAt: now - TOMBSTONE_MS - 501 + i })));
  await db.insert(gogoState).values({ version: 502, floor: 0, channelsConfigured: false });
  await t.mutation(purge, {});
  expect(await db.select().from(gogoFacts)).toHaveLength(2);
  expect(await db.select().from(gogoState)).toMatchObject([{ floor: 500 }]);
  await t.mutation(purge, {});
  expect(await db.select().from(gogoFacts)).toMatchObject([{ version: 502 }]);
  expect(await db.select().from(gogoState)).toMatchObject([{ floor: 501 }]);
});
