import { and, asc, eq, gt, inArray, isNotNull, lt, notExists, sql } from "drizzle-orm";
import { t } from "elysia";
import { type DmAttachment, type DmEmoji, dmFailures, type DmFailure, DM_KEPT_MS, dmReactors, type DmReaction, type DmReactor, DM_TAKEOVER_MS } from "../../../packages/shared/gogo-dm";
import { choice, flag, list, type Parsed, parsing, record, snowflake, snowflakeOrNull, text, whole } from "../../../packages/shared/src/lib/gogo-sync";
import { gogoDmAudit, gogoDmConversations as conversations, gogoDmEarlyReactions as early, gogoDmMessages as messages, gogoRequests } from "../../db/schema/gogo";
import { mutation, type MutationCtx } from "../../functions";
import { AUDIT_MS } from "../../../packages/shared/src/lib/gogo";
import { nextVersion } from "./store";

// Gogo's DMs as the bot sends them, and the staff replies it takes back (gdgoc-web#929, ADR 0028; the contract is
// gdgoc-web docs/GOGO.md). Message text is never logged, here or in an error.

/** What happened in a DM, in the order it happened. `replyTo` is the Discord id of the message it replies to; a bot from before gdgoc-web#939 sends none. */
export type DmEvent =
  | { op: "message"; id: string; author: "person" | "gogo"; user: { id: string; name: string; username: string }; text: string; attachments: DmAttachment[]; replyTo?: string }
  | { op: "edit"; id: string; text: string; attachments: DmAttachment[]; editedAt: number }
  | { op: "delete"; id: string }
  | DmReactionEvent;
/**
 * A reaction on the message `id`, in the DM with `userId` (gdgoc-web#945). `at` is when the bot saw it, later with every
 * event it sends. `clear` takes away everyone's: of one emoji, or all of them when `emoji` is null.
 */
export type DmReactionEvent = { op: "reaction"; id: string; userId: string; at: number }
  & ({ change: "add" | "remove"; by: DmReactor; emoji: DmEmoji } | { change: "clear"; emoji: DmEmoji | null });
/** What became of a staff reply. */
export type DmResult = { id: string; state: "sent"; messageId: string } | { id: string; state: "failed"; reason: DmFailure };
/** `startsDms`: this bot sends the notice before the first message of a chat staff start (gdgoc-web#947). */
export type DmPush = { events: DmEvent[]; results: DmResult[]; startsDms?: boolean };

/** Replies handed to the bot at once. */
const REPLIES_PER_PULL = 20;
/** How long a reaction waits for its message. The bot sends that within minutes, however long the site was away. */
const EARLY_KEPT_MS = 86_400_000;

// Discord strips NUL and PostgreSQL text can't hold it.
const clean = (value: unknown, path: string, max: number) => text(value, path, max).replaceAll("\0", "");

function attachments(value: unknown, path: string): DmAttachment[] {
  return list(value, path, 20).map((item, index) => {
    const at = `${path}[${index}]`, attachment = record(item, at);
    return { name: clean(attachment.name, `${at}.name`, 200), type: attachment.type === null ? null : clean(attachment.type, `${at}.type`, 100) };
  });
}

function emoji(value: unknown, path: string): DmEmoji {
  const body = record(value, path), id = snowflakeOrNull(body.id, `${path}.id`);
  return { id, name: clean(body.name, `${path}.name`, 100), animated: flag(body.animated, `${path}.animated`) };
}

function reactionEvent(event: Record<string, unknown>, id: string, path: string): DmReactionEvent {
  const base = { op: "reaction" as const, id, userId: snowflake(event.userId, `${path}.userId`), at: whole(event.at, `${path}.at`) };
  const change = choice(event.change, `${path}.change`, ["add", "remove", "clear"] as const);
  if (change === "clear") return { ...base, change, emoji: event.emoji === null ? null : emoji(event.emoji, `${path}.emoji`) };
  return { ...base, change, by: choice(event.by, `${path}.by`, dmReactors), emoji: emoji(event.emoji, `${path}.emoji`) };
}

/** `POST dms`: at most 50 events and 50 results. Both may be empty: that is how the bot asks for waiting replies. */
export function parseDmPush(body: unknown): Parsed<DmPush> {
  return parsing(() => {
    const push = record(body, "body");
    return {
      events: list(push.events, "events", 50).map((value, index): DmEvent => {
        const path = `events[${index}]`, event = record(value, path);
        const op = choice(event.op, `${path}.op`, ["message", "edit", "delete", "reaction"] as const), id = snowflake(event.id, `${path}.id`);
        if (op === "delete") return { op, id };
        if (op === "reaction") return reactionEvent(event, id, path);
        const body = { text: clean(event.text, `${path}.text`, 4_000), attachments: attachments(event.attachments, `${path}.attachments`) };
        if (op === "edit") return { op, id, ...body, editedAt: whole(event.editedAt, `${path}.editedAt`) };
        const user = record(event.user, `${path}.user`);
        return {
          op, id, ...body, author: choice(event.author, `${path}.author`, ["person", "gogo"] as const),
          replyTo: event.replyTo === undefined ? undefined : snowflake(event.replyTo, `${path}.replyTo`),
          user: { id: snowflake(user.id, `${path}.user.id`), name: clean(user.name, `${path}.user.name`, 100), username: clean(user.username, `${path}.user.username`, 100) },
        };
      }),
      results: list(push.results, "results", 50).map((value, index): DmResult => {
        const path = `results[${index}]`, result = record(value, path);
        const id = text(result.id, `${path}.id`, 64), state = choice(result.state, `${path}.state`, ["sent", "failed"] as const);
        if (state === "sent") return { id, state, messageId: snowflake(result.messageId, `${path}.messageId`) };
        return { id, state, reason: choice(result.reason, `${path}.reason`, dmFailures) };
      }),
      startsDms: push.startsDms === undefined ? false : flag(push.startsDms, "startsDms"),
    };
  });
}

/** When Discord made an id: a message's own send time. No BigInt literals: gdgoc-web type-checks this file for ES2017. */
export const snowflakeTime = (id: string) => Number(BigInt(id) >> BigInt(22)) + 1_420_070_400_000;

/** Changes to conversations in one transaction, which all carry one version of Gogo's counter. */
export function dmChanges(ctx: MutationCtx) {
  let version: number | undefined;
  const next = async () => (version ??= await nextVersion(ctx));
  return {
    next,
    /** Marks a conversation as changed, with whatever else changed on it. */
    async touch(id: string, set: Partial<typeof conversations.$inferInsert> = {}) {
      await ctx.db.update(conversations).set({ ...set, version: await next() }).where(eq(conversations.id, id));
    },
  };
}

/** Gives the replies to a message that changed, or only now has its Discord id here, this version too: a poll then brings them with a fresh quote. */
async function requote(ctx: MutationCtx, changes: ReturnType<typeof dmChanges>, conversationId: string, discordMessageId: string) {
  await ctx.db.update(messages).set({ version: await changes.next() })
    .where(and(eq(messages.conversationId, conversationId), eq(messages.replyToDiscordId, discordMessageId)));
}

/** The reactions after an event; the same array when it changes nothing. */
function reacted(reactions: DmReaction[], event: DmReactionEvent): DmReaction[] {
  if (event.change === "clear" && event.emoji === null) return reactions.length ? [] : reactions;
  const { id, name, animated } = event.emoji!;
  // A custom emoji can be renamed, and a deleted one comes without its name.
  const at = reactions.findIndex((each) => each.id === id && (id !== null || each.name === name)), known = reactions[at];
  if (event.change === "clear") return known ? reactions.toSpliced(at, 1) : reactions;
  if (event.change === "add") {
    if (!known) return [...reactions, { id, name, animated, by: [event.by] }];
    return known.by.includes(event.by) ? reactions : reactions.with(at, { ...known, by: dmReactors.filter((each) => each === event.by || known.by.includes(each)) });
  }
  if (!known?.by.includes(event.by)) return reactions;
  const by = known.by.filter((each) => each !== event.by);
  return by.length ? reactions.with(at, { ...known, by }) : reactions.toSpliced(at, 1);
}

/**
 * Applies reaction events, oldest first, to a message. Those up to the last one applied came again, from a retried push
 * or a late one, and are skipped. The conversation changes for the poll only: its place in the list, its unread mark and
 * a takeover stay.
 */
async function react(ctx: MutationCtx, changes: ReturnType<typeof dmChanges>, row: Pick<typeof messages.$inferSelect, "id" | "conversationId" | "deletedAt" | "reactions" | "reactionsAt">, events: DmReactionEvent[]) {
  const fresh = events.filter(({ at }) => at > (row.reactionsAt ?? 0)), last = fresh.at(-1);
  if (!last || row.deletedAt !== null) return;
  const reactions = fresh.reduce(reacted, row.reactions), changed = reactions !== row.reactions;
  await ctx.db.update(messages).set({ reactions, reactionsAt: last.at, ...(changed ? { version: await changes.next() } : {}) }).where(eq(messages.id, row.id));
  if (changed) await changes.touch(row.conversationId);
}

/** A reaction, kept aside while its message isn't here. */
async function reaction(ctx: MutationCtx, changes: ReturnType<typeof dmChanges>, event: DmReactionEvent, now: number) {
  if (snowflakeTime(event.id) < now - DM_KEPT_MS) return;
  const [row] = await ctx.db.select().from(messages).where(eq(messages.discordMessageId, event.id));
  if (row) return react(ctx, changes, row, [event]);
  await ctx.db.insert(early).values({ discordMessageId: event.id, at: event.at, userId: event.userId, event, heldAt: now }).onConflictDoNothing();
}

/** Applies the reactions that came before this message, or before its Discord id. */
async function reactEarly(ctx: MutationCtx, changes: ReturnType<typeof dmChanges>, row: typeof messages.$inferSelect, discordMessageId: string) {
  const held = await ctx.db.delete(early).where(eq(early.discordMessageId, discordMessageId)).returning({ event: early.event });
  await react(ctx, changes, row, held.map(({ event }) => event).sort((a, b) => a.at - b.at));
}

/** Stores one message once per Discord id; a retry finds the row, deleted or not, and changes nothing. */
async function store(ctx: MutationCtx, changes: ReturnType<typeof dmChanges>, event: Extract<DmEvent, { op: "message" }>, now: number) {
  const { db } = ctx, sentAt = snowflakeTime(event.id);
  if (sentAt < now - DM_KEPT_MS) return;
  const [seen] = await db.select({ id: messages.id }).from(messages).where(eq(messages.discordMessageId, event.id));
  if (seen) return;
  const version = await changes.next(), { id: discordId, name, username } = event.user;
  const [conversation] = await db.insert(conversations).values({ discordId, name, username, lastMessageAt: sentAt, version })
    .onConflictDoUpdate({ target: conversations.discordId, set: { name, username, version, needsNotice: false, lastMessageAt: sql`greatest(${conversations.lastMessageAt}, excluded.last_message_at)` } })
    .returning({ id: conversations.id });
  const [row] = await db.insert(messages).values({
    conversationId: conversation!.id, discordMessageId: event.id, author: event.author, text: event.text, attachments: event.attachments,
    replyToDiscordId: event.replyTo, sentAt, version,
  }).returning();
  await requote(ctx, changes, conversation!.id, event.id);
  await reactEarly(ctx, changes, row!, event.id);
}

/** An edit or a delete of a message the site has. One it never had, from before the notice, changes nothing. */
async function change(ctx: MutationCtx, changes: ReturnType<typeof dmChanges>, event: Extract<DmEvent, { op: "edit" | "delete" }>, now: number) {
  const [row] = await ctx.db.select().from(messages).where(eq(messages.discordMessageId, event.id));
  if (!row && event.op === "delete") await ctx.db.delete(early).where(eq(early.discordMessageId, event.id));
  if (!row || row.deletedAt !== null || (event.op === "edit" && event.editedAt <= (row.editedAt ?? 0))) return;
  const set = event.op === "edit" ? { text: event.text, attachments: event.attachments, editedAt: event.editedAt } : { text: "", attachments: [], reactions: [], replyToDiscordId: null, deletedAt: now };
  await ctx.db.update(messages).set({ ...set, version: await changes.next() }).where(eq(messages.id, row.id));
  await requote(ctx, changes, row.conversationId, event.id);
  await changes.touch(row.conversationId);
}

/** What became of a reply. A reply the bot did send counts as sent, even if it was given up on meanwhile. */
async function settle(ctx: MutationCtx, changes: ReturnType<typeof dmChanges>, result: DmResult) {
  const [row] = await ctx.db.select().from(messages).where(and(eq(messages.id, result.id), eq(messages.author, "staff")));
  if (!row || row.state === "sent" || (result.state === "failed" && row.state === "failed")) return;
  const set = result.state === "sent"
    ? { state: result.state, discordMessageId: result.messageId, sentAt: snowflakeTime(result.messageId), failure: null }
    : { state: result.state, failure: result.reason };
  await ctx.db.update(messages).set({ ...set, version: await changes.next() }).where(eq(messages.id, row.id));
  if (result.state === "sent") {
    await requote(ctx, changes, row.conversationId, result.messageId);
    await reactEarly(ctx, changes, row, result.messageId);
  }
  // The bot sends the notice before the message, so one that went out says the person had it.
  await changes.touch(row.conversationId, result.state === "sent" ? { needsNotice: false } : {});
}

/** Applies what the bot sends, and answers with the replies waiting for it and the conversations staff hold. */
export const sync = mutation({
  internal: true,
  args: t.Object({ push: t.Unknown() }),
  handler: async (ctx, args) => {
    const { events, results, startsDms = false } = args.push as DmPush, { db } = ctx, now = Date.now();
    await db.update(gogoRequests).set({ startsDms }).where(sql`${gogoRequests.startsDms} is distinct from ${startsDms}`);
    const changes = dmChanges(ctx);
    for (const event of events) {
      if (event.op === "message") await store(ctx, changes, event, now);
      else if (event.op === "reaction") await reaction(ctx, changes, event, now);
      else await change(ctx, changes, event, now);
    }
    for (const result of results) await settle(ctx, changes, result);
    // Before handing out: a reply this old would land after Gogo's own answers are back on.
    const late = await db.select({ id: messages.id, conversationId: messages.conversationId }).from(messages)
      .where(and(eq(messages.state, "waiting"), lt(messages.createdAt, now - DM_TAKEOVER_MS)));
    if (late.length) {
      await db.update(messages).set({ state: "failed", failure: "expired", version: await changes.next() }).where(inArray(messages.id, late.map(({ id }) => id)));
      for (const id of new Set(late.map((row) => row.conversationId))) await changes.touch(id);
    }
    const replies = await db.select({ id: messages.id, userId: conversations.discordId, text: messages.text }).from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(and(eq(messages.state, "waiting"), startsDms ? undefined : eq(conversations.needsNotice, false))).orderBy(asc(messages.createdAt), asc(messages.id)).limit(REPLIES_PER_PULL);
    const takeovers = await db.select({ userId: conversations.discordId, until: conversations.takenOverUntil }).from(conversations)
      .where(and(isNotNull(conversations.takenOverUntil), gt(conversations.takenOverUntil, now)));
    return { replies, takeovers };
  },
});

/** Deletes a person's conversation, by its foreign key every message in it, and reactions still waiting for theirs. */
export async function forgetDms(ctx: MutationCtx, discordId: string) {
  await ctx.db.delete(early).where(eq(early.userId, discordId));
  const gone = await ctx.db.delete(conversations).where(eq(conversations.discordId, discordId)).returning({ id: conversations.id });
  // The list polls by the counter, so a conversation that went must move it too.
  if (gone.length) await nextVersion(ctx);
}

/** Deletes messages 30 days after they were sent, conversations with none left, audit rows after a year, and reactions whose message never came. */
export async function purgeDms(ctx: MutationCtx, now: number) {
  const { db } = ctx, cutoff = now - DM_KEPT_MS;
  await db.delete(messages).where(lt(messages.sentAt, cutoff));
  await db.delete(early).where(lt(early.heldAt, now - EARLY_KEPT_MS));
  await db.delete(gogoDmAudit).where(lt(gogoDmAudit.at, now - AUDIT_MS));
  const emptied = await db.delete(conversations).where(and(
    lt(conversations.lastMessageAt, cutoff),
    notExists(db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, conversations.id))),
  )).returning({ id: conversations.id });
  if (emptied.length) await nextVersion(ctx);
}
