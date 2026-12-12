import { expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { account } from "../../../test/accounts";
import { apiTest } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { memberProfiles } from "../../db/schema/members";
import { assignments, flagBoard, flagBoardRanks, flagBoardState, flagSolves, flagTaskStats } from "../../db/schema/programs";
import { crons } from "../../jobs/schedule";
import { createBoss, type RunEvent, startWorker } from "../../jobs/worker";
import { board } from "./flags";

it("refreshes an imported board across batch boundaries through the registered pg-boss worker", async () => {
  const t = await apiTest();
  const db = t.database.db;
  const boss = createBoss(db.$client, { sendOnly: true }); // send the cron's payload now, without the clock scheduling another run
  try {
    const viewer = await account(t, "last@example.com", { name: "M. Dara Putri" });
    const others = Array.from({ length: 500 }, (_, i) => `player-${i}`);
    const owners = [...others, viewer.id];
    const taskId = `task-${others.length}`;
    await t.run(async (tx) => {
      const profile = { campus: "IPB", studyProgram: "Ilmu Komputer", nextStep: 4 as const, revision: 4, updatedAt: 1 };
      await tx.insert(memberProfiles).values([
        ...others.map((ownerId) => ({ ...profile, ownerId, fullName: ownerId })),
        { ...profile, ownerId: "inactive", fullName: "Inactive Member", deactivatedAt: 1 },
      ]);
      await tx.insert(assignments).values(owners.map((_, i) => ({
        id: `task-${i}`, title: `Task ${i}`, description: "Challenge", kind: "flag" as const, status: "published" as const,
        revision: 0, createdAt: 1, updatedAt: 1, createdBy: "staff",
      })));
      await tx.insert(flagSolves).values([
        ...owners.map((ownerId, i) => ({ assignmentId: `task-${i}`, ownerId, points: 25, place: ownerId === viewer.id ? 3 : 1, solvedAt: i + 2 })),
        { assignmentId: taskId, ownerId: "missing-profile", points: 100, place: 1, solvedAt: 0 },
        { assignmentId: taskId, ownerId: "inactive", points: 50, place: 2, solvedAt: 1 },
      ]);
    });
    const page = { page: 51, pageSize: 10 };
    const live = await viewer.query(board, page);
    expect(live).toMatchObject({ entries: [{ rank: 501, name: "Dara P.", firstBloods: 1, you: true }], stats: { players: 501, solves: 501 } });

    // The imported cache contains the previous counts, a renamed solver, and rows no longer backed by any solve.
    await t.run(async (tx) => {
      await tx.insert(flagBoardState).values({ pendingAt: 1 });
      await tx.insert(flagBoard).values({ id: "old-counts", players: 2, solves: 2, builtAt: 1 });
      await tx.insert(flagBoardRanks).values([viewer.id, "retired"].map((ownerId, i) => ({
        id: `old-rank-${i}`, ownerId, rank: i + 1, name: "Former Name", points: 25, tasks: 1, firstBloods: 1, reachedAt: 1,
      })));
      await tx.insert(flagTaskStats).values([taskId, "removed-task"].map((assignmentId, i) => ({
        id: `old-stats-${i}`, assignmentId, solves: 1, firstBlood: { ownerId: "retired", name: "Former Name" },
      })));
    });
    expect((await viewer.query(board, page)).you?.rank).toBe(1);

    const finished = Promise.withResolvers<RunEvent>();
    boss.on("error", finished.reject);
    await boss.start();
    const spec = crons.find((c) => c.name === "flags.rebuildBoard")!;
    const left = await startWorker(boss, {
      deps: { db, config: testConfig(), boss }, crons: [{ ...spec, retryLimit: 0 }], jobs: [], pollingIntervalSeconds: 0.5,
      alert: async (_, error) => { finished.reject(error); }, onRun: finished.resolve,
    });
    expect(left).toEqual([]);
    await boss.send(spec.name, { trigger: "cron" });
    expect(await finished.promise).toEqual({ name: spec.name, outcome: "done" });
    expect(await viewer.query(board, page)).toEqual(live);
    expect(await db.select().from(flagBoard)).toMatchObject([{ id: "old-counts", players: 501, solves: 501 }]);
    expect(await db.select().from(flagBoardState)).toMatchObject([{ pendingAt: null }]);
    expect(await db.select().from(flagBoardRanks).where(eq(flagBoardRanks.id, "old-rank-0"))).toMatchObject([{ rank: 501, name: "Dara P." }]);
    expect(await db.select().from(flagBoardRanks).where(eq(flagBoardRanks.ownerId, "retired"))).toEqual([]);
    expect(await db.select().from(flagTaskStats).where(eq(flagTaskStats.assignmentId, taskId))).toMatchObject([
      { id: "old-stats-0", solves: 3, firstBlood: { ownerId: viewer.id, name: "Dara P." } },
    ]);
    expect(await db.select().from(flagTaskStats).where(eq(flagTaskStats.assignmentId, "task-499"))).toMatchObject([
      { solves: 1, firstBlood: { ownerId: "player-499" } },
    ]);
    expect(await db.select().from(flagTaskStats).where(eq(flagTaskStats.assignmentId, "removed-task"))).toEqual([]);
  } finally {
    try { await boss.stop({ graceful: false, close: false }); } finally { await t.database.drop(); }
  }
});
