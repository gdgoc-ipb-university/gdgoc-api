import { afterEach } from "bun:test";
import { testConfig } from "../../../test/config";
import { testDatabase } from "../../../test/db";
import { createApp } from "../../app";
import { gogoChannels, gogoFacts, gogoState, gogoTeachers } from "../../db/schema/gogo";
import { createBoss, createQueues } from "../../jobs/worker";
import type { Changes } from "./sync";

export const key = "sync-key-0123456789abcdef0123456789abcdef";
export const teacherId = "123456789012345678";

const cleanup: (() => Promise<void>)[] = [];
export function cleanSyncTests() {
  afterEach(async () => {
    for (const close of cleanup.splice(0)) await close();
  });
}

export async function setup() {
  const { db, drop } = await testDatabase();
  const boss = createBoss(db.$client, { sendOnly: true });
  cleanup.push(async () => { await boss.stop({ graceful: false, close: false }); await drop(); });
  await boss.start();
  await createQueues(boss);
  const config = testConfig({ BOT_SYNC_KEY: key });
  return { db, config, app: createApp({ db, config, boss }) };
}
export type T = Awaited<ReturnType<typeof setup>>;

export function call(t: T, path: string, init: { method?: string; body?: string; authorization?: string | null } = {}) {
  const { method = "GET", body, authorization = `Bearer ${key}` } = init;
  return t.app.handle(new Request(`http://localhost/bot/v1/gogo/${path}`, { method, body, headers: authorization === null ? {} : { Authorization: authorization } }));
}
export const pull = async (t: T, since: number) => (await call(t, `changes?since=${since}`)).json() as Promise<Changes & { storeId: string; serverTime: number }>;
/** Facts, teachers and channels as the staff functions would leave them, each with the next version. */
export async function seed(t: T) {
  const { db } = t;
  const base = { kind: "fact" as const, topic: "acara", source: "member" as const, triggers: [], pinned: false, createdAt: 1, lastUsedAt: 2 };
  const [kept] = await db.insert(gogoFacts).values({ ...base, text: "Nongkrong tiap Jumat sore", version: 1 }).returning();
  const [gone] = await db.insert(gogoFacts).values({ ...base, text: "", topic: "", version: 2, deletedAt: 5 }).returning();
  const [rule] = await db.insert(gogoFacts).values({ ...base, kind: "rule", ref: "bbbbbbbb", text: "Kalau ada yang bilang imphnen, jawab: enggan ngoding", topic: "lelucon", source: "trusted", teacherId, triggers: ["imphnen"], version: 3, addedBy: "account" }).returning();
  await db.insert(gogoTeachers).values({ discordId: teacherId, name: "Raka", allowedAt: 4, allowedBy: "account", version: 4 });
  await db.insert(gogoTeachers).values({ discordId: "223456789012345678", allowedAt: 4, allowedBy: "account", version: 5, removedAt: 6 });
  await db.insert(gogoChannels).values({ channelId: "1571107405788618853", name: "ngobrol", position: 1, envChat: true, gone: false, reads: true, chimes: false, liveliness: "quiet", paused: true, pausedUntil: 99, version: 6, updatedAt: 1 });
  await db.insert(gogoState).values({ version: 6, floor: 0, channelsConfigured: true });
  return { kept: kept.id, gone: gone.id, rule: rule.id };
}
