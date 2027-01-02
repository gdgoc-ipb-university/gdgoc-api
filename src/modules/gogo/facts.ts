import { eq } from "drizzle-orm";
import { t } from "elysia";
import { checkFact, FACT_LIMIT, factFilters, inFactFilter, matchesFact, refusalLabels, type FactFilter, type FactInput } from "../../../packages/shared/src/lib/gogo";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import { gogoFacts, gogoRequests } from "../../db/schema/gogo";
import { ApiError, mutation, type MutationCtx, query } from "../../functions";
import { literals } from "../../literals";
import { requirePermission } from "../access/permissions";
import { accountNames, discordNames, knownNames } from "./names";
import { audit, deleteFact, gogoState, insertFact, liveFacts, updateFact } from "./store";

/** When Gogo last synced, the size of its memory, and what the viewer may change. */
export const overview = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await requirePermission(ctx, "gogo.manage");
    const [state, [requests], facts] = await Promise.all([gogoState(ctx), ctx.db.select().from(gogoRequests).orderBy(gogoRequests.creationTime, gogoRequests.id).limit(1), liveFacts(ctx)]);
    return {
      lastSeenAt: requests?.lastSeenAt ?? null, importedAt: state.importedAt ?? null, channelsConfigured: state.channelsConfigured,
      facts: facts.filter((fact) => fact.kind === "fact").length, rules: facts.filter((fact) => fact.kind === "rule").length, limit: FACT_LIMIT,
      canManageTeachers: access.permissions.has("gogo.teachers.manage"),
    };
  },
});

/**
 * One page of the live facts and rules (#685), pinned first, then the most recently used, with who taught or added each.
 * The search covers the text, topic and triggers; `counts` gives each tab after the search, and `stored` the memory's
 * size against FACT_LIMIT. There are at most FACT_LIMIT live facts, so they are filtered here; names are read for the
 * page's rows only.
 */
export const facts = query({
  args: t.Object({ search: t.String(), filter: literals(factFilters), page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, { search, filter, page, pageSize }) => {
    await requirePermission(ctx, "gogo.manage");
    const live = (await liveFacts(ctx)).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastUsedAt - a.lastUsedAt);
    const found = live.filter((fact) => matchesFact(fact, search.slice(0, 80)));
    const counts = Object.fromEntries(factFilters.map((value) => [value, found.filter((fact) => inFactFilter(fact, value)).length])) as Record<FactFilter, number>;
    const matching = found.filter((fact) => inFactFilter(fact, filter));
    const slice = pageSlice(matching.length, page, pageSize);
    const discordName = discordNames(ctx), accountName = accountNames(ctx);
    const rows = await Promise.all(matching.slice(slice.start, slice.end).map(async (fact) => ({
      id: fact.id, kind: fact.kind, text: fact.text, topic: fact.topic, source: fact.source, triggers: fact.triggers, pinned: fact.pinned,
      createdAt: fact.createdAt, lastUsedAt: fact.lastUsedAt, version: fact.version,
      teacher: fact.teacherId ? { discordId: fact.teacherId, name: await discordName(fact.teacherId) } : null,
      addedBy: fact.addedBy ? await accountName(fact.addedBy) : null,
    })));
    const rules = live.filter((fact) => fact.kind === "rule").length;
    return { rows, total: matching.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount, counts, stored: { facts: live.length - rules, rules } };
  },
});

const invalid = (message: string) => new ApiError("INVALID", message, 400);

/** Checks a fact typed on the page; a rule's triggers are also checked against the names the site knows. */
async function checked(ctx: MutationCtx, input: FactInput) {
  const result = checkFact(input, { names: input.kind === "rule" ? await knownNames(ctx) : [] });
  if (!result.ok) throw invalid(refusalLabels[result.why]);
  return result.fact;
}

async function liveFact(ctx: MutationCtx, id: string) {
  const [row] = await ctx.db.select().from(gogoFacts).where(eq(gogoFacts.id, id));
  if (!row || row.deletedAt !== null) throw new ApiError("NOT_FOUND", "Ingatan ini sudah tidak ada.", 404);
  return row;
}

const factFields = { kind: t.Union([t.Literal("fact"), t.Literal("rule")]), text: t.String(), topic: t.String(), triggers: t.Array(t.String()) };

/** Adds a fact or a rule as staff's word. */
export const addFact = mutation({
  args: t.Object({ ...factFields, pinned: t.Boolean() }),
  handler: async (ctx, { kind, text, topic, triggers, pinned }) => {
    const actor = await requirePermission(ctx, "gogo.manage");
    const fact = await checked(ctx, { kind, text, topic, triggers, source: "staff", teacherId: null });
    if ((await liveFacts(ctx)).length >= FACT_LIMIT) throw invalid(refusalLabels.full);
    const now = Date.now();
    const { id } = await insertFact(ctx, fact, { pinned, createdAt: now, lastUsedAt: now, addedBy: actor.user.id });
    await audit(ctx, { via: "dashboard", actorId: actor.user.id, action: "factAdded", target: id, detail: pinned ? `${kind},pinned` : kind });
    return id;
  },
});

/**
 * Edits a fact's kind, text, topic and triggers, from the `version` the form opened with: a change made since, here or by
 * Gogo, is refused rather than overwritten. Staff vouch for what they edit, so it becomes staff's word; a taught rule
 * keeps its teacher while it stays a rule. Nothing is logged when nothing changed.
 */
export const editFact = mutation({
  args: t.Object({ id: t.String(), version: t.Number(), ...factFields }),
  handler: async (ctx, { id, version, kind, text, topic, triggers }) => {
    const actor = await requirePermission(ctx, "gogo.manage");
    const row = await liveFact(ctx, id);
    if (row.version !== version) throw new ApiError("CHANGED", "Ingatan ini berubah sejak dibuka. Tutup, lalu buka lagi untuk melihat isinya sekarang.", 409);
    // A rule keeps who taught it; one edited into a plain fact has no teacher, as the bot keeps it.
    const fact = await checked(ctx, { kind, text, topic, triggers, source: "staff", teacherId: kind === "rule" ? row.teacherId ?? null : null });
    const result = await updateFact(ctx, row, fact, row.pinned);
    if (result) await audit(ctx, { via: "dashboard", actorId: actor.user.id, action: "factEdited", target: id, detail: result.changed });
    return null;
  },
});

/** Pins a fact, so it never expires, or unpins it. */
export const pinFact = mutation({
  args: t.Object({ id: t.String(), pinned: t.Boolean() }),
  handler: async (ctx, { id, pinned }) => {
    const actor = await requirePermission(ctx, "gogo.manage");
    const row = await liveFact(ctx, id);
    const { kind, text, topic, source, triggers } = row;
    if (!(await updateFact(ctx, row, { kind, text, topic, source, triggers, teacherId: row.teacherId ?? null }, pinned))) return null;
    await audit(ctx, { via: "dashboard", actorId: actor.user.id, action: pinned ? "factPinned" : "factUnpinned", target: id });
    return null;
  },
});

/** Deletes a fact; Gogo forgets it on its next pull. */
export const removeFact = mutation({
  args: t.Object({ id: t.String() }),
  handler: async (ctx, { id }) => {
    const actor = await requirePermission(ctx, "gogo.manage");
    await deleteFact(ctx, await liveFact(ctx, id), Date.now());
    await audit(ctx, { via: "dashboard", actorId: actor.user.id, action: "factDeleted", target: id });
    return null;
  },
});
