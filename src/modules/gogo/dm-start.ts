import { and, count, eq, gte } from "drizzle-orm";
import { t } from "elysia";
import { DM_SEARCH_LIMIT, DM_SEARCH_MIN, DM_STARTS_PER_DAY, DM_STARTS_PER_STAFF, DM_TAKEOVER_MS } from "../../../packages/shared/gogo-dm";
import { wibDay } from "../../../packages/shared/src/lib/gathering";
import { isSnowflake } from "../../../packages/shared/src/lib/gogo";
import { startOfDay } from "../../../packages/shared/src/lib/schedule";
import { gogoDmAudit as log, gogoDmConversations as conversations, gogoDmMessages as messages, gogoRequests } from "../../db/schema/gogo";
import { action, type ActionCtx, ApiError, mutation, query, type QueryCtx } from "../../functions";
import { type GuildPerson, guildMember, searchGuild } from "../discord/api";
import { discordRefusal, memberNames, patiently, queuedBy, record, requireDms, staffText } from "./dm-staff";
import { dmChanges } from "./dms";
import { linkedMatches } from "./teachers";

// Staff start a DM as Gogo (gdgoc-web#947, ADR 0032). The person must be told that moderators read the chat before
// anything else: the bot sends its notice and then the message, and `sync` hands a started chat's messages only to a bot
// that says it does so.

/**
 * Members who linked Discord and joined the server, by name or Discord username, to pick one. A few characters and a few
 * results only: `gogo.dms` doesn't let anyone see the member list, and this must not become a way to page through it.
 */
export const dmRecipients = query({
  args: t.Object({ search: t.String() }),
  handler: async (ctx, { search }) => {
    await requireDms(ctx);
    const term = search.replaceAll("\0", "").trim().slice(0, 80);
    if (term.length < DM_SEARCH_MIN) return [];
    const found = new Map<string, { discordId: string; name: string; username: string | null }>();
    for (const { name, discordId, username, status } of [...await linkedMatches(ctx, term, 25), ...await linkedMatches(ctx, term, 25, true)]) {
      if (name && status === "joined" && !found.has(discordId)) found.set(discordId, { discordId, name, username });
    }
    return [...found.values()].slice(0, DM_SEARCH_LIMIT);
  },
});

/** A Discord ID a browser sent, before anything looks it up. */
function requireDiscordId(id: string) {
  if (!isSnowflake(id)) throw new ApiError("INVALID", "Itu bukan ID Discord: 17 sampai 20 angka.", 400);
}

/** Who a message would go to, as the server has them now: never a guess from a display name or a near match. */
async function personInServer({ config }: ActionCtx, who: { discordId: string } | { username: string }): Promise<GuildPerson> {
  const { discord } = config;
  if (!discord) throw new ApiError("DISCORD_OFF", "Discord belum disiapkan di server ini.", 503);
  const refused = (failure: Parameters<typeof discordRefusal>[0]) => discordRefusal(failure, "a look at the server's members", "Discord menolak mencari orang ini.");
  let person: GuildPerson | undefined;
  if ("discordId" in who) {
    const found = await patiently(() => guildMember({ ...discord, userId: who.discordId }));
    if (!found.ok && found.status !== 404) throw refused(found);
    if (!found.ok) throw new ApiError("DM_NOT_IN_SERVER", "Orang ini tidak ada di server Discord GDGoC IPB, jadi Gogo tidak bisa mengirim DM.", 404);
    person = found.data;
  } else {
    const username = who.username.trim().replace(/^@/, "").trim().toLowerCase();
    if (username.length < 2 || username.length > 32) throw new ApiError("INVALID", "Tulis username Discord-nya, 2 sampai 32 karakter.", 400);
    const found = await patiently(() => searchGuild({ ...discord, query: username }));
    if (!found.ok) throw refused(found);
    // Only bots can share a username, with each other or with a person.
    const same = found.data.filter((each) => each.username.toLowerCase() === username);
    person = same.find(({ bot }) => !bot) ?? same[0];
    if (!person) throw new ApiError("DM_NOT_IN_SERVER", "Tidak ada orang dengan username itu di server Discord GDGoC IPB. Tulis username persisnya, bukan nama tampilan.", 404);
  }
  if (person.bot) throw new ApiError("DM_IS_BOT", "Itu akun bot. Gogo hanya bisa mengirim DM ke orang.", 400);
  return person;
}

const allowed = query({ internal: true, args: t.Object({}), handler: async (ctx) => { await requireDms(ctx); return null; } });
const recipientInfo = query({
  internal: true, args: t.Object({ discordId: t.String() }),
  handler: async (ctx, { discordId }): Promise<{ member: string | null; conversation: string | null }> => {
    await requireDms(ctx);
    const [conversation] = await ctx.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.discordId, discordId));
    return { member: (await memberNames(ctx, [discordId])).get(discordId) || null, conversation: conversation?.id ?? null };
  },
});

/** Who a new chat would go to, to check before sending, and the conversation with them if there is one already. */
export const dmRecipient = action({
  args: t.Union([t.Object({ discordId: t.String() }, { additionalProperties: false }), t.Object({ username: t.String() }, { additionalProperties: false })]),
  handler: async (ctx, who) => {
    // Before Discord is asked anything.
    await ctx.runQuery(allowed, {});
    if ("discordId" in who) requireDiscordId(who.discordId);
    const { id, name, username, avatar } = await personInServer(ctx, who);
    return { discordId: id, name, username, avatar, ...await ctx.runQuery(recipientInfo, { discordId: id }) };
  },
});

/**
 * What starting would come to: the conversation this same request made, or one that is there already, which `queued`
 * tells apart. Null when a new one may be made; refused while the bot can't, or past the day's limits.
 */
async function startable(ctx: QueryCtx, ownerId: string, clientId: string, discordId: string) {
  const { db } = ctx, queued = await queuedBy(ctx, clientId, ownerId);
  if (queued) return { id: queued.conversationId, queued: true };
  const [known] = await db.select({ id: conversations.id }).from(conversations).where(eq(conversations.discordId, discordId));
  if (known) return { id: known.id, queued: false };
  const [bot] = await db.select({ startsDms: gogoRequests.startsDms }).from(gogoRequests).orderBy(gogoRequests.creationTime, gogoRequests.id).limit(1);
  if (!bot?.startsDms) throw new ApiError("DM_START_OFF", "Gogo belum bisa memulai percakapan. Coba lagi nanti.", 503);
  // From the audit trail, which outlives a deleted conversation.
  const today = and(eq(log.action, "started"), gte(log.at, startOfDay(wibDay(Date.now()))));
  const [[mine], [all]] = [
    await db.select({ n: count() }).from(log).where(and(today, eq(log.actorId, ownerId))), await db.select({ n: count() }).from(log).where(today),
  ];
  if (mine!.n >= DM_STARTS_PER_STAFF) throw new ApiError("DM_START_LIMIT", `Kamu sudah memulai ${DM_STARTS_PER_STAFF} percakapan baru hari ini. Coba lagi besok.`, 429);
  if (all!.n >= DM_STARTS_PER_DAY) throw new ApiError("DM_START_LIMIT", `Hari ini sudah ada ${DM_STARTS_PER_DAY} percakapan baru dari semua pengurus. Coba lagi besok.`, 429);
  return null;
}

const startArgs = { discordId: t.String(), clientId: t.String({ minLength: 8, maxLength: 64 }) };
const startCheck = query({
  internal: true, args: t.Object(startArgs),
  handler: async (ctx, { discordId, clientId }) => {
    const { user } = await requireDms(ctx);
    requireDiscordId(discordId);
    return startable(ctx, user.id, clientId, discordId);
  },
});
const createChat = mutation({
  internal: true, args: t.Object({ ...startArgs, name: t.String(), username: t.String(), text: t.String() }),
  handler: async (ctx, { discordId, clientId, name, username, text }) => {
    const { user } = await requireDms(ctx), known = await startable(ctx, user.id, clientId, discordId);
    if (known) return known;
    const now = Date.now(), version = await dmChanges(ctx).next();
    const [made] = await ctx.db.insert(conversations).values({
      discordId, name: name.slice(0, 100), username: username.slice(0, 100), lastMessageAt: now, takenOverUntil: now + DM_TAKEOVER_MS, takenOverBy: user.id, needsNotice: true, version,
    }).returning({ id: conversations.id });
    await ctx.db.insert(messages).values({ conversationId: made!.id, author: "staff", staffId: user.id, clientId, text, attachments: [], sentAt: now, createdAt: now, state: "waiting", version });
    await record(ctx, user.id, "started", discordId);
    return { id: made!.id, queued: true };
  },
});

/**
 * Starts a conversation with one person in the server and queues its first message, once per `clientId`. With a
 * conversation there already, also one another moderator started a moment ago, nothing is sent and `queued` is false: the
 * page opens that one. An action, as Discord is asked again who this is: the name isn't the browser's to say.
 */
export const startDm = action({
  args: t.Object({ ...startArgs, text: t.String() }),
  handler: async (ctx, { discordId, clientId, ...args }) => {
    const known = await ctx.runQuery(startCheck, { discordId, clientId });
    if (known) return known;
    const text = staffText(args.text), { name, username } = await personInServer(ctx, { discordId });
    return ctx.runMutation(createChat, { discordId, clientId, name, username, text });
  },
});
