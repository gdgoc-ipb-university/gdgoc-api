import { eq, isNull } from "drizzle-orm";
import type { Fact } from "../../../packages/shared/src/lib/gogo";
import { embedText } from "../../../packages/shared/src/lib/gogo-memory";
import { gogoAudit, gogoFacts, gogoFactVectors, gogoState as state } from "../../db/schema/gogo";
import type { MutationCtx, QueryCtx } from "../../functions";

export type FactRow = typeof gogoFacts.$inferSelect;
export type GogoAction = typeof gogoAudit.$inferSelect.action;
export type GogoVia = typeof gogoAudit.$inferSelect.via;

const defaults = { version: 0, floor: 0, channelsConfigured: false, importedAt: null, storeId: null };

export async function gogoState({ db }: QueryCtx) {
  const [row] = await db.select().from(state).orderBy(state.creationTime, state.id).limit(1);
  return row ?? { ...defaults, id: null };
}

// Each writer takes its versions from the same row in its serializable transaction. The first two writers
// conflict even before a row exists, so the one retried reads the other's version.
export async function nextVersion(ctx: MutationCtx) {
  const row = await gogoState(ctx);
  const version = row.version + 1;
  if (row.id) await ctx.db.update(state).set({ version }).where(eq(state.id, row.id));
  else await ctx.db.insert(state).values({ ...defaults, version });
  return version;
}

export async function patchState(ctx: MutationCtx, patch: Partial<Pick<typeof state.$inferSelect, "floor" | "channelsConfigured" | "importedAt" | "storeId">>) {
  const row = await gogoState(ctx);
  if (row.id) await ctx.db.update(state).set(patch).where(eq(state.id, row.id));
  else await ctx.db.insert(state).values({ ...defaults, ...patch });
}

export async function audit(ctx: MutationCtx, entry: { via: GogoVia; action: GogoAction; target: string; actorId?: string; discordId?: string; detail?: string }) {
  await ctx.db.insert(gogoAudit).values({ at: Date.now(), ...entry });
}

export function liveFacts(ctx: QueryCtx) {
  return ctx.db.select().from(gogoFacts).where(isNull(gogoFacts.deletedAt)).orderBy(gogoFacts.creationTime, gogoFacts.id);
}

export function factView(fact: FactRow) {
  const { id, ref, kind, text, topic, source, teacherId, triggers, pinned, createdAt, lastUsedAt, version } = fact;
  return { id, ref, kind, text, topic, source, teacherId, triggers, pinned, createdAt, lastUsedAt, version };
}
export type FactView = ReturnType<typeof factView>;

// A batch schedules one job. A retry gets a new transaction and the first attempt's job is rolled back.
const embedQueued = new WeakSet<object>();
async function queueEmbed(ctx: MutationCtx) {
  if (embedQueued.has(ctx.db)) return;
  embedQueued.add(ctx.db);
  await ctx.scheduler.runAfter(0, "gogoMemory.embedMissing", {});
}

export async function forgetVector(ctx: MutationCtx, factId: string) {
  await ctx.db.delete(gogoFactVectors).where(eq(gogoFactVectors.factId, factId));
}

export async function insertFact(ctx: MutationCtx, fact: Fact, extra: { pinned: boolean; createdAt: number; lastUsedAt: number; ref?: string; addedBy?: string }) {
  const version = await nextVersion(ctx);
  const [row] = await ctx.db.insert(gogoFacts).values({ ...fact, ...extra, version }).returning({ id: gogoFacts.id });
  await queueEmbed(ctx);
  return { id: row.id, version };
}

export function changedFields(row: FactRow, after: Fact & { pinned: boolean }) {
  const fields = ["kind", "text", "topic", "source", "teacherId", "triggers", "pinned"] as const;
  return fields.filter((field) => field === "triggers"
    ? row.triggers.length !== after.triggers.length || row.triggers.some((value, index) => value !== after.triggers[index])
    : row[field] !== after[field]);
}

export async function updateFact(ctx: MutationCtx, row: FactRow, fact: Fact, pinned: boolean) {
  const after = { ...fact, pinned };
  const changed = changedFields(row, after);
  if (!changed.length) return null;
  const version = await nextVersion(ctx);
  await ctx.db.update(gogoFacts).set({ ...after, version }).where(eq(gogoFacts.id, row.id));
  if (embedText(row) !== embedText(fact)) {
    await forgetVector(ctx, row.id);
    await queueEmbed(ctx);
  }
  return { changed: changed.join(","), version };
}

/** Keep a tombstone for incremental sync, without its text or vector. */
export async function deleteFact(ctx: MutationCtx, row: FactRow, now: number) {
  const version = await nextVersion(ctx);
  await forgetVector(ctx, row.id);
  await ctx.db.update(gogoFacts).set({ text: "", topic: "", triggers: [], teacherId: null, pinned: false, deletedAt: now, version })
    .where(eq(gogoFacts.id, row.id));
  return version;
}
