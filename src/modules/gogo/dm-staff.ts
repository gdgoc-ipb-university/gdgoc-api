import { and, asc, count, desc, eq, exists, gt, gte, inArray, isNull, sql } from "drizzle-orm";
import { t } from "elysia";
import { type DmAction, type DmQuote, DM_QUOTE_LENGTH, DM_REPLY_LIMIT, DM_TAKEOVER_MS } from "../../../packages/shared/gogo-dm";
import { wibDay } from "../../../packages/shared/src/lib/gathering";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import { startOfDay } from "../../../packages/shared/src/lib/schedule";
import { after, cursorKey, pageLimit, paginationOpts, toPage } from "../../db/paginate";
import { authAccount } from "../../db/schema/auth";
import { discordLinks } from "../../db/schema/discord";
import { gogoDmAudit as log, gogoDmConversations as conversations, gogoDmMessages as messages, gogoDmReads as reads, gogoRequests } from "../../db/schema/gogo";
import { memberProfiles } from "../../db/schema/members";
import { action, ApiError, mutation, type MutationCtx, query, type QueryCtx } from "../../functions";
import { requirePermission } from "../access/permissions";
import { type DiscordFailure, type DiscordResult, dmChannel, isRetryable, messageFiles } from "../discord/api";
import { matchesProvider } from "../discord/linking";
import { dmChanges, forgetDms } from "./dms";
import { accountNames } from "./names";
import { gogoState } from "./store";

// The staff side of Gogo's DMs (gdgoc-web#929, ADR 0028): the list, a conversation, replies, handing back and deleting.
// The page polls with the version it last had; when nothing changed the answer is null after one indexed read.

/** Messages a page of a conversation holds. */
const THREAD_PAGE = 50;
/** Changes one poll brings; past it, the page starts over from the latest messages. */
const POLL_LIMIT = 200;

type Conversation = typeof conversations.$inferSelect;

/** DMs are read under one's own account only: viewing the site as someone must not borrow what they opened today. */
export async function requireDms(ctx: QueryCtx) {
  const access = await requirePermission(ctx, "gogo.dms");
  if (access.user.id !== ctx.identity?.subject) throw new ApiError("VIEW_AS_PRIVATE", "DM Gogo tidak bisa dibuka saat melihat situs sebagai orang lain.", 403);
  return access;
}

/** The names of members who linked these Discord accounts. */
export async function memberNames({ db }: QueryCtx, discordIds: string[]) {
  const rows = discordIds.length ? await db.select({ discordId: discordLinks.discordId, name: memberProfiles.fullName }).from(discordLinks)
    .innerJoin(authAccount, matchesProvider).innerJoin(memberProfiles, eq(memberProfiles.ownerId, discordLinks.ownerId))
    .where(inArray(discordLinks.discordId, discordIds)) : [];
  return new Map(rows.map(({ discordId, name }) => [discordId, name]));
}
const person = (row: Conversation, member: string | undefined) => ({ name: member || row.name, username: row.username, member: member !== undefined });

const missing = () => new ApiError("NOT_FOUND", "Percakapan ini sudah tidak ada. Mungkin sudah dihapus.", 404);
async function requireConversation({ db }: QueryCtx, id: string) {
  const [row] = id.includes("\0") ? [] : await db.select().from(conversations).where(eq(conversations.id, id));
  if (!row) throw missing();
  return row;
}

export async function record({ db }: MutationCtx, actorId: string, action: DmAction, discordId: string) {
  await db.insert(log).values({ at: Date.now(), actorId, action, discordId });
}

/** Whether the viewer's open of this conversation is on record for today, WIB. */
function openedToday({ db }: QueryCtx, actorId: string) {
  return exists(db.select({ id: log.id }).from(log).where(and(
    eq(log.action, "opened"), eq(log.actorId, actorId), eq(log.discordId, conversations.discordId), gte(log.at, startOfDay(wibDay(Date.now()))),
  )));
}

/** The conversation, refused without today's open on record, so nothing of it is read past the audit. */
async function requireOpened(ctx: QueryCtx, actorId: string, id: string) {
  const [found] = id.includes("\0") ? [] : await ctx.db.select({ row: conversations, opened: sql<boolean>`${openedToday(ctx, actorId)}` }).from(conversations).where(eq(conversations.id, id));
  if (!found) throw missing();
  if (!found.opened) throw new ApiError("DM_NOT_OPENED", "Buka percakapannya lagi untuk melanjutkan.", 409);
  return found.row;
}

/** Remembers that this account read up to a message; never backwards. */
async function markRead({ db }: MutationCtx, conversationId: string, ownerId: string, readAt: number) {
  await db.insert(reads).values({ conversationId, ownerId, readAt })
    .onConflictDoUpdate({ target: [reads.ownerId, reads.conversationId], set: { readAt: sql`greatest(${reads.readAt}, excluded.read_at)` } });
}

/**
 * A page of conversations, the latest message first, each with that message and whether the viewer has one from the person
 * still to read. `list` is null while nothing changed since `since`: Gogo's counter moves with every DM change, a deleted
 * conversation included. `lastSeenAt` comes every time, as Gogo being away is just when nothing changes, and so does
 * `canStart`: whether the bot running now can start a chat (dm-start.ts).
 */
export const dms = query({
  args: t.Object({ page: t.Number(), pageSize: t.Number(), since: t.Optional(t.Number()) }),
  handler: async (ctx, { page, pageSize, since }) => {
    const { user } = await requireDms(ctx);
    const { version } = await gogoState(ctx), { db } = ctx;
    const [bot] = await db.select({ lastSeenAt: gogoRequests.lastSeenAt, startsDms: gogoRequests.startsDms }).from(gogoRequests).orderBy(gogoRequests.creationTime, gogoRequests.id).limit(1);
    const lastSeenAt = bot?.lastSeenAt ?? null, canStart = bot?.startsDms ?? false;
    if (version === since) return { version, lastSeenAt, canStart, list: null };
    const [{ total }] = await db.select({ total: count() }).from(conversations) as [{ total: number }];
    const slice = pageSlice(total, page, pageSize);
    const rows = await db.select().from(conversations).orderBy(desc(conversations.lastMessageAt), desc(conversations.id)).limit(slice.pageSize).offset(slice.start);
    const latest = rows.length ? await db.selectDistinctOn([messages.conversationId]).from(messages).where(inArray(messages.conversationId, rows.map(({ id }) => id)))
      .orderBy(messages.conversationId, desc(messages.sentAt), desc(messages.id)) : [];
    const lastOf = new Map(latest.map((message) => [message.conversationId, message]));
    const waiting = rows.length ? await db.selectDistinct({ id: messages.conversationId }).from(messages)
      .leftJoin(reads, and(eq(reads.conversationId, messages.conversationId), eq(reads.ownerId, user.id)))
      .where(and(inArray(messages.conversationId, rows.map(({ id }) => id)), eq(messages.author, "person"), isNull(messages.deletedAt), gt(messages.sentAt, sql`coalesce(${reads.readAt}, 0)`))) : [];
    const unread = new Set(waiting.map(({ id }) => id));
    const members = await memberNames(ctx, rows.map(({ discordId }) => discordId));
    return { version, lastSeenAt, canStart, list: {
      total, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
      rows: rows.map((row) => {
        const last = lastOf.get(row.id);
        return {
          id: row.id, ...person(row, members.get(row.discordId)), lastMessageAt: row.lastMessageAt, takenOverUntil: row.takenOverUntil, unread: unread.has(row.id),
          last: last ? { author: last.author, text: last.text, attachments: last.attachments.length, deleted: last.deletedAt !== null, state: last.state } : null,
        };
      }),
    } };
  },
});

/** The messages these ones reply to, by Discord id, looked up at once and only in this conversation. */
async function quotesOf({ db }: QueryCtx, conversationId: string, found: (typeof messages.$inferSelect)[], accountName: ReturnType<typeof accountNames>) {
  const ids = [...new Set(found.flatMap(({ replyToDiscordId }) => replyToDiscordId ?? []))];
  const rows = ids.length ? await db.select({
    id: messages.id, discordId: messages.discordMessageId, author: messages.author, staffId: messages.staffId, deletedAt: messages.deletedAt,
    text: sql<string>`left(${messages.text}, ${DM_QUOTE_LENGTH})`, attachments: messages.attachments,
  }).from(messages).where(and(eq(messages.conversationId, conversationId), inArray(messages.discordMessageId, ids))) : [];
  return new Map(await Promise.all(rows.map(async ({ id, discordId, author, staffId, deletedAt, text, attachments }): Promise<[string | null, DmQuote]> => {
    const from = { id, author, staff: staffId ? await accountName(staffId) : null };
    return [discordId, deletedAt === null ? { state: "kept", ...from, text, file: attachments[0] ?? null } : { state: "deleted", ...from }];
  })));
}

/** A conversation as the page shows it, with these messages, oldest first. */
async function thread(ctx: QueryCtx, row: Conversation, found: (typeof messages.$inferSelect)[]) {
  const accountName = accountNames(ctx), members = await memberNames(ctx, [row.discordId]);
  const quotes = await quotesOf(ctx, row.id, found, accountName);
  return {
    id: row.id, version: row.version, ...person(row, members.get(row.discordId)),
    takenOverUntil: row.takenOverUntil, takenOverBy: row.takenOverBy ? await accountName(row.takenOverBy) : null,
    messages: await Promise.all(found.map(async (message) => ({
      id: message.id, author: message.author, text: message.text, attachments: message.attachments, sentAt: message.sentAt,
      editedAt: message.editedAt, deleted: message.deletedAt !== null, staff: message.staffId ? await accountName(message.staffId) : null,
      state: message.state, failure: message.failure, reactions: message.reactions,
      replyTo: message.replyToDiscordId === null ? null : quotes.get(message.replyToDiscordId) ?? { state: "missing" } satisfies DmQuote,
    }))),
  };
}

/** The latest messages, or those before a cursor, with the cursor of the page before them. */
async function threadPage(ctx: QueryCtx, row: Conversation, cursor: string | null) {
  const key = cursorKey(cursor);
  if (key && (key.length !== 2 || typeof key[0] !== "number" || typeof key[1] !== "string")) throw new ApiError("INVALID_ARGUMENT", "Halaman ini tidak dikenali. Muat ulang halaman.", 400);
  const rows = await ctx.db.select().from(messages).where(and(
    eq(messages.conversationId, row.id), key ? after([messages.sentAt, messages.id], key, "desc") : undefined,
  )).orderBy(desc(messages.sentAt), desc(messages.id)).limit(pageLimit(THREAD_PAGE));
  const { page, isDone, continueCursor } = toPage(rows, THREAD_PAGE, (message) => [message.sentAt, message.id]);
  return { ...await thread(ctx, row, page.reverse()), changesOnly: false, before: isDone ? null : continueCursor };
}

/** Opens a conversation: records who did, once per WIB day, and returns the latest messages. A write, so a view can't do it. */
export const openDm = mutation({
  args: t.Object({ id: t.String() }),
  handler: async (ctx, { id }) => {
    const { user } = await requireDms(ctx);
    const row = await requireConversation(ctx, id);
    const [opened] = await ctx.db.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.id, id), openedToday(ctx, user.id)));
    if (!opened) await record(ctx, user.id, "opened", row.discordId);
    const page = await threadPage(ctx, row, null), last = page.messages.at(-1);
    if (last) await markRead(ctx, id, user.id, last.sentAt);
    return page;
  },
});

/** The viewer has a newer message of an open conversation on screen: it's no longer unread to them. */
export const readDm = mutation({
  args: t.Object({ id: t.String(), readAt: t.Number() }),
  handler: async (ctx, { id, readAt }) => {
    const { user } = await requireDms(ctx);
    const row = await requireConversation(ctx, id);
    await markRead(ctx, id, user.id, Math.min(readAt, row.lastMessageAt));
    return null;
  },
});

/**
 * An opened conversation: what changed since the version the page has, null when nothing did, or an older page. Refused
 * without today's open on record, so reading never skips the audit; the page then opens it again, as after midnight.
 */
export const dmThread = query({
  args: t.Object({ id: t.String(), since: t.Optional(t.Number()), before: t.Optional(t.String()) }),
  handler: async (ctx, { id, since, before }) => {
    const { user } = await requireDms(ctx);
    const row = await requireOpened(ctx, user.id, id);
    if (since === undefined) return threadPage(ctx, row, before ?? null);
    if (row.version === since) return null;
    const changed = await ctx.db.select().from(messages).where(and(eq(messages.conversationId, id), gt(messages.version, since)))
      .orderBy(asc(messages.sentAt), asc(messages.id)).limit(POLL_LIMIT + 1);
    if (changed.length > POLL_LIMIT) return threadPage(ctx, row, null);
    return { ...await thread(ctx, row, changed), changesOnly: true, before: null };
  },
});

/** Where a message with files is on Discord, for someone who may read it here; null when it came without any. */
const fileMessage = query({
  internal: true, args: t.Object({ id: t.String(), messageId: t.String() }),
  handler: async (ctx, { id, messageId }) => {
    const { user } = await requireDms(ctx);
    const row = await requireOpened(ctx, user.id, id);
    const [message] = messageId.includes("\0") ? [] : await ctx.db.select().from(messages).where(and(eq(messages.id, messageId), eq(messages.conversationId, id)));
    if (!message || message.deletedAt !== null || message.discordMessageId === null) throw new ApiError("NOT_FOUND", "Pesan ini sudah tidak ada.", 404);
    return message.attachments.length ? { userId: row.discordId, messageId: message.discordMessageId } : null;
  },
});

/** A rate limit this short is waited out once, as when several messages with files come into view together. */
const SHORT_WAIT_MS = 2_000;
export async function patiently<T>(ask: () => Promise<DiscordResult<T>>) {
  const answer = await ask();
  if (answer.ok || answer.status !== 429 || (answer.retryAfterMs ?? Infinity) > SHORT_WAIT_MS) return answer;
  await Bun.sleep(answer.retryAfterMs!);
  return ask();
}

/** Why Discord didn't answer with what was asked for, a 404 aside. Only its status and code reach the log. */
export function discordRefusal(failure: DiscordFailure, asked: string, refused: string) {
  if (isRetryable(failure)) return new ApiError("DISCORD_BUSY", "Discord sedang sibuk atau tidak bisa dihubungi.", 503);
  console.error(`Discord refused ${asked}:`, { status: failure.status, code: failure.code });
  return new ApiError("DISCORD_REFUSED", refused, 503);
}
const fileRefusal = (failure: DiscordFailure) => failure.status === 404 ? new ApiError("DM_FILES_GONE", "Pesan ini sudah dihapus di Discord.", 410)
  : discordRefusal(failure, "a DM's attachments", "Discord menolak memberi lampiran ini.");

/** The bot's DM channels by person, in memory only: Discord never changes one, and limits how fast a bot asks. */
const channels = new Map<string, Promise<DiscordResult<string>>>();
const CHANNELS_KEPT = 1_000;
function channelWith(userId: string, botToken: string) {
  const known = channels.get(userId);
  if (known) return known;
  const asked = patiently(() => dmChannel({ userId, botToken })).then((channel) => {
    if (!channel.ok) channels.delete(userId);
    return channel;
  });
  if (channels.size >= CHANNELS_KEPT) channels.clear();
  channels.set(userId, asked);
  return asked;
}

/**
 * The files of one message as Discord has them now, with addresses that work for about a day (gdgoc-web#938, ADR 0030),
 * then its stickers (gdgoc-web#944). Nothing is stored or logged. An action, so the checks' transaction is over before
 * Discord is asked, and a view can't run it.
 */
export const dmAttachments = action({
  args: t.Object({ id: t.String(), messageId: t.String() }),
  handler: async (ctx, args) => {
    const message = await ctx.runQuery(fileMessage, args);
    if (!message) return [];
    const botToken = ctx.config.discord?.botToken;
    if (!botToken) throw new ApiError("DISCORD_OFF", "Discord belum disiapkan di server ini.", 503);
    const channel = await channelWith(message.userId, botToken);
    if (!channel.ok) throw fileRefusal(channel);
    const files = await patiently(() => messageFiles({ channelId: channel.data, messageId: message.messageId, botToken }));
    if (!files.ok) throw fileRefusal(files);
    return files.data;
  },
});

/** What staff write as Gogo, checked. */
export function staffText(value: string) {
  const text = value.replaceAll("\0", "").trim();
  if (!text) throw new ApiError("INVALID", "Tulis pesannya dulu.", 400);
  if (text.length > DM_REPLY_LIMIT) throw new ApiError("INVALID", `Terlalu panjang: paling banyak ${DM_REPLY_LIMIT.toLocaleString("id-ID")} karakter.`, 400);
  return text;
}

/** The message a browser's request queued before, under `clientId`; refused when it isn't this staff member's. */
export async function queuedBy({ db }: QueryCtx, clientId: string, ownerId: string) {
  const [queued] = await db.select().from(messages).where(eq(messages.clientId, clientId));
  if (queued && queued.staffId !== ownerId) throw new ApiError("CONFLICT", "Pesan ini sudah pernah dikirim. Muat ulang halaman.", 409);
  return queued;
}

/** Queues a reply for Gogo to send, once per `clientId`, and holds the conversation for 12 hours from now. */
export const replyDm = mutation({
  args: t.Object({ id: t.String(), clientId: t.String({ minLength: 8, maxLength: 64 }), text: t.String() }),
  handler: async (ctx, { id, clientId, ...args }) => {
    const { user } = await requireDms(ctx);
    const row = await requireConversation(ctx, id), { db } = ctx;
    const queued = await queuedBy(ctx, clientId, user.id);
    if (queued) {
      if (queued.conversationId === id) return { id: queued.id };
      throw new ApiError("CONFLICT", "Balasan ini sudah pernah dikirim. Muat ulang halaman.", 409);
    }
    const text = staffText(args.text), now = Date.now(), changes = dmChanges(ctx);
    const [reply] = await db.insert(messages).values({
      conversationId: id, author: "staff", staffId: user.id, clientId, text, attachments: [], sentAt: now, createdAt: now, state: "waiting", version: await changes.next(),
    }).returning({ id: messages.id });
    if ((row.takenOverUntil ?? 0) <= now) await record(ctx, user.id, "takenOver", row.discordId);
    await record(ctx, user.id, "replied", row.discordId);
    await changes.touch(id, { lastMessageAt: Math.max(now, row.lastMessageAt), takenOverUntil: now + DM_TAKEOVER_MS, takenOverBy: user.id });
    return { id: reply!.id };
  },
});

/** Lets Gogo answer in a conversation again, before the 12 hours are over. */
export const handBackDm = mutation({
  args: t.Object({ id: t.String() }),
  handler: async (ctx, { id }) => {
    const { user } = await requireDms(ctx);
    const row = await requireConversation(ctx, id);
    if ((row.takenOverUntil ?? 0) <= Date.now()) return null;
    await record(ctx, user.id, "handedBack", row.discordId);
    await dmChanges(ctx).touch(id, { takenOverUntil: null, takenOverBy: null });
    return null;
  },
});

/** Deletes a conversation on the person's request (/privasi), for those who may also delete accounts. Discord keeps its own copy. */
export const removeDm = mutation({
  args: t.Object({ id: t.String() }),
  handler: async (ctx, { id }) => {
    const { user } = await requireDms(ctx);
    await requirePermission(ctx, "members.delete");
    const row = await requireConversation(ctx, id);
    await record(ctx, user.id, "deleted", row.discordId);
    await forgetDms(ctx, row.discordId);
    return null;
  },
});

/** Who opened, answered, held, handed back or deleted conversations, newest first. */
export const dmAudit = query({
  args: t.Object({ paginationOpts }),
  handler: async (ctx, { paginationOpts: { cursor, numItems } }) => {
    await requireDms(ctx);
    const key = cursorKey(cursor);
    if (key && (key.length !== 2 || typeof key[0] !== "number" || typeof key[1] !== "string")) throw new ApiError("INVALID_ARGUMENT", "Halaman ini tidak dikenali. Muat ulang halaman.", 400);
    const rows = await ctx.db.select().from(log).where(key ? after([log.at, log.id], key, "desc") : undefined)
      .orderBy(desc(log.at), desc(log.id)).limit(pageLimit(numItems));
    const result = toPage(rows, numItems, (row) => [row.at, row.id]);
    const ids = [...new Set(result.page.map(({ discordId }) => discordId))];
    const members = await memberNames(ctx, ids), accountName = accountNames(ctx);
    const known = ids.length ? await ctx.db.select({ discordId: conversations.discordId, name: conversations.name }).from(conversations).where(inArray(conversations.discordId, ids)) : [];
    const names = new Map(known.map(({ discordId, name }) => [discordId, name]));
    return {
      ...result,
      page: await Promise.all(result.page.map(async (row) => ({
        id: row.id, at: row.at, action: row.action, actor: await accountName(row.actorId),
        person: { discordId: row.discordId, name: members.get(row.discordId) || names.get(row.discordId) || null },
      }))),
    };
  },
});
