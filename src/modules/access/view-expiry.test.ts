import { afterAll, beforeAll, beforeEach, expect, it, spyOn } from "bun:test";
import { sql } from "drizzle-orm";
import { type ApiTest, apiTest } from "../../../test/api";
import { accessLog, viewAs } from "../../db/schema/members";
import { expireDueViews, viewExpiryBatchSize } from "./view-end";

let api: ApiTest;
beforeAll(async () => { api = await apiTest(); });
beforeEach(async () => {
  await api.run(async (db) => { await db.delete(viewAs); await db.delete(accessLog); });
});
afterAll(async () => { await api?.database.drop(); });

const userView = (id: string, expiresAt: number) => ({
  id, sessionId: `session-${id}`, actorId: `actor-${id}`, mode: "user" as const, targetId: `target-${id}`,
  detail: "user", reason: "Periksa tiket anggota", startedAt: 0, expiresAt,
});
const expire = () => api.mutation(expireDueViews, {});

it("expires at the deadline exactly once across workers, without touching a later view", async () => {
  const deadline = 1_000_000;
  const future = userView("future", deadline + 1);
  await api.database.db.insert(viewAs).values([
    userView("user", deadline), future,
    { ...userView("role", deadline), mode: "role", roleId: "review", targetId: null, detail: "role:Peninjau" },
  ]);
  const clock = spyOn(Date, "now").mockReturnValue(deadline - 1);
  try {
    expect(await expire()).toBe(0);
    clock.mockReturnValue(deadline);
    const [one, two] = await Promise.all([expire(), expire()]);
    expect(one + two).toBe(2);
    expect(await expire()).toBe(0);
    expect(await api.database.db.select().from(viewAs)).toMatchObject([future]);
    expect(await api.database.db.select({
      actorId: accessLog.actorId, targetId: accessLog.targetId, roleId: accessLog.roleId, detail: accessLog.detail,
      change: accessLog.change, from: accessLog.from, to: accessLog.to, viewAs: accessLog.viewAs,
    }).from(accessLog).orderBy(accessLog.actorId)).toEqual([
      { actorId: "actor-role", targetId: "", roleId: "review", detail: "role:Peninjau", change: "viewAsEnded", from: "", to: "expired",
        viewAs: { id: "role", targetId: "", detail: "role:Peninjau" } },
      { actorId: "actor-user", targetId: "target-user", roleId: null, detail: "user", change: "viewAsEnded", from: "", to: "expired",
        viewAs: { id: "user", targetId: "target-user", detail: "user" } },
    ]);
  } finally {
    clock.mockRestore();
  }
});

it("takes one bounded batch, earliest deadline first and then smallest ID", async () => {
  // Insert ties in the opposite order, with the earlier deadline last and an ID that sorts after all the ties.
  const tied = Array.from({ length: viewExpiryBatchSize }, (_, i) => userView(String(viewExpiryBatchSize - i).padStart(6, "0"), 2));
  await api.database.db.insert(viewAs).values([...tied, userView("oldest", 1)]);
  expect(await expire()).toBe(viewExpiryBatchSize);
  expect(await api.database.db.select({ id: viewAs.id }).from(viewAs)).toEqual([{ id: tied[0]!.id }]);
  expect(await expire()).toBe(1);
  expect(await expire()).toBe(0);
});

it("keeps a due view available for retry when its audit entry cannot be written", async () => {
  const due = userView("retry", 1);
  const { db } = api.database;
  await db.insert(viewAs).values(due);
  await db.execute(sql`alter table access_log add constraint reject_expiry_test check ("to" <> 'expired')`);
  try {
    await expect(expire()).rejects.toThrow();
    expect(await db.select().from(viewAs)).toMatchObject([due]);
  } finally {
    await db.execute(sql`alter table access_log drop constraint reject_expiry_test`);
  }
  expect(await expire()).toBe(1);
  expect(await db.select({ to: accessLog.to }).from(accessLog)).toEqual([{ to: "expired" }]);
});
