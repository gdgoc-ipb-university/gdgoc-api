import { afterEach, beforeAll, beforeEach, describe, expect, it, mock, setSystemTime, spyOn } from "bun:test";
import { DM_KEPT_MS, DM_STARTS_PER_DAY, DM_STARTS_PER_STAFF, DM_TAKEOVER_MS } from "../../../packages/shared/gogo-dm";
import { type Account, account, giveRole } from "../../../test/accounts";
import { gogoDmAudit, gogoDmConversations as conversations, gogoDmMessages as messages, gogoRequests } from "../../db/schema/gogo";
import { viewAs } from "../../db/schema/members";
import { jobHandlers } from "../../jobs/handlers";
import { dms, openDm, removeDm, replyDm } from "./dm-staff";
import { dmRecipient, dmRecipients, startDm } from "./dm-start";
import { type DmPush, sync } from "./dms";
import { linkMember, staffFixture } from "./staff-fixture";

const world = staffFixture();
let moderator: Account, other: Account;
beforeAll(async () => {
  const { t, owner } = world();
  moderator = await account(t, "moderator@example.com", { name: "Moderator Satu" });
  other = await account(t, "moderator2@example.com", { name: "Moderator Dua" });
  for (const { id } of [moderator, other]) await giveRole(t, owner, id, "gogoModerator");
});

// 10:00 WIB.
const now = Date.UTC(2026, 11, 28, 3), hour = 3_600_000;
const snowflake = (at: number) => String(BigInt(at - 1_420_070_400_000) << 22n);
type User = { id: string; username: string; global_name: string | null; avatar?: string | null; bot?: boolean };
const rina: User = { id: "223456789012345678", username: "rina.contoh", global_name: "Rina" };
const code = (value: string) => expect.objectContaining({ code: value }) as unknown as Error;

/** Who is in the server, and what was asked of Discord. */
let server: User[], asked: string[], answer: (() => Response) | null;
beforeEach(async () => {
  setSystemTime(now);
  server = [rina]; asked = []; answer = null;
  spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = new URL(String(input)), path = url.pathname.replace("/api/v10/guilds/900000000000000000/members/", "");
    asked.push(path + url.search);
    if (answer) return answer();
    if (path !== "search") {
      const user = server.find(({ id }) => id === path);
      return user ? Response.json({ user, nick: "Nama server" }) : Response.json({ message: "Unknown Member", code: 10007 }, { status: 404 });
    }
    // As Discord: usernames and nicknames that start with it, whatever the case.
    const query = url.searchParams.get("query")!.toLowerCase();
    return Response.json(server.filter(({ username, global_name: name }) => username.toLowerCase().startsWith(query) || name?.toLowerCase().startsWith(query)).map((user) => ({ user })));
  }) as typeof fetch);
  await world().t.run((tx) => tx.insert(gogoRequests).values({ tokens: 1, tokensAt: now, startsDms: true }));
});
afterEach(() => { mock.restore(); setSystemTime(); });

const push = (extra: Partial<DmPush> = {}) => world().t.mutation(sync, { push: { events: [], results: [], startsDms: true, ...extra } });
const start = (extra: { discordId?: string; clientId?: string; text?: string } = {}, who = moderator) =>
  who.action(startDm, { discordId: rina.id, clientId: crypto.randomUUID(), text: "Halo Rina", ...extra });
const rows = () => world().t.run(async (tx) => ({ conversations: await tx.select().from(conversations), messages: await tx.select().from(messages) }));
const trail = async () => (await world().t.run((tx) => tx.select().from(gogoDmAudit).orderBy(gogoDmAudit.at))).map(({ actorId, action, discordId }) => [actorId, action, discordId]);

describe("picking a member (gdgoc-web#947)", () => {
  it("finds members who linked Discord and joined the server, by name or username, with nothing else about them", async () => {
    const { t, member, admin } = world();
    await linkMember(t, member.id, rina.id, "rina.contoh");
    await linkMember(t, admin.id, "323456789012345678", "belum.masuk", "pending");
    const found = [{ discordId: rina.id, name: "Rania Member", username: "rina.contoh" }];
    expect(await moderator.query(dmRecipients, { search: "rania" })).toEqual(found);
    expect(await moderator.query(dmRecipients, { search: "rina.contoh" })).toEqual(found);
    expect(await moderator.query(dmRecipients, { search: "belum.masuk" })).toEqual([]);
    // Not a list to page through.
    expect(await moderator.query(dmRecipients, { search: " ra " })).toEqual([]);
    await expect(admin.query(dmRecipients, { search: "rania" })).rejects.toEqual(code("FORBIDDEN"));
  });

  it("gives at most five", async () => {
    const { t } = world();
    for (let n = 0; n < 7; n++) {
      const id = `banyak-${n}`;
      await account(t, `${id}@example.com`, { name: `Banyak Orang ${n}` });
      await linkMember(t, id, String(423456789012345678n + BigInt(n)), `banyak${n}`);
    }
    expect(await moderator.query(dmRecipients, { search: "banyak" })).toHaveLength(5);
  });
});

describe("who it goes to", () => {
  it("is the exact username in the server, whatever the case, spaces or a leading @", async () => {
    server.push({ id: "323456789012345678", username: "rina.contoh2", global_name: "rina.contoh" });
    const person = { discordId: rina.id, name: "Rina", username: "rina.contoh", avatar: expect.stringMatching(/^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/), member: null, conversation: null };
    expect(await moderator.action(dmRecipient, { username: "  @ Rina.Contoh " })).toEqual(person);
    expect(asked).toEqual(["search?query=rina.contoh&limit=1000"]);
    await linkMember(world().t, world().member.id, rina.id, "rina.contoh");
    rina.avatar = "abc123";
    try {
      expect(await moderator.action(dmRecipient, { discordId: rina.id })).toEqual({ ...person, member: "Rania Member", avatar: `https://cdn.discordapp.com/avatars/${rina.id}/abc123.png?size=64` });
    } finally { delete rina.avatar; }
  });

  it.each([
    ["a display name", { username: "Rina" }, "DM_NOT_IN_SERVER"],
    ["the start of a username", { username: "rina.con" }, "DM_NOT_IN_SERVER"],
    ["someone not in the server", { discordId: "999999999999999999" }, "DM_NOT_IN_SERVER"],
    ["nothing", { username: " @ " }, "INVALID"],
    ["something that is no ID", { discordId: "rina" }, "INVALID"],
    ["a bot", { username: "gogo" }, "DM_IS_BOT"],
  ])("is refused for %s", async (_, who, expected) => {
    server.push({ id: "523456789012345678", username: "Gogo", global_name: null, bot: true });
    await expect(moderator.action(dmRecipient, who)).rejects.toEqual(code(expected));
  });

  it("says when Discord is busy, and logs no one's name when it refuses", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    answer = () => Response.json({ retry_after: 30 }, { status: 429 });
    await expect(moderator.action(dmRecipient, { username: "rina.contoh" })).rejects.toEqual(code("DISCORD_BUSY"));
    answer = () => Response.json({ message: "Missing Access", code: 50001 }, { status: 403 });
    await expect(start()).rejects.toEqual(code("DISCORD_REFUSED"));
    expect(Bun.inspect(log.mock.calls)).not.toMatch(/rina|22345/i);
  });

  it("comes with the conversation there already", async () => {
    const { id } = await start();
    expect(await moderator.action(dmRecipient, { username: "rina.contoh" })).toMatchObject({ conversation: id });
  });
});

describe("starting", () => {
  it("makes a conversation held for 12 hours with one waiting message, on record without its text", async () => {
    const { id, queued } = await start({ text: "  Halo Rina  " });
    expect(queued).toBe(true);
    const made = await rows();
    expect(made.conversations).toMatchObject([{ id, discordId: rina.id, name: "Rina", username: "rina.contoh", takenOverUntil: now + DM_TAKEOVER_MS, takenOverBy: moderator.id, lastMessageAt: now, needsNotice: true }]);
    expect(made.messages).toMatchObject([{ conversationId: id, author: "staff", text: "Halo Rina", state: "waiting", discordMessageId: null }]);
    expect(await trail()).toEqual([[moderator.id, "started", rina.id]]);
    expect(await push()).toMatchObject({ replies: [{ userId: rina.id, text: "Halo Rina" }], takeovers: [{ userId: rina.id, until: now + DM_TAKEOVER_MS }] });
    expect((await moderator.query(dms, { page: 1, pageSize: 25 })).list!.rows).toMatchObject([{ id, name: "Rina", unread: false, last: { author: "staff", state: "waiting" } }]);
    expect((await moderator.mutation(openDm, { id })).messages).toHaveLength(1);
  });

  it("sends one message for a request that comes twice, also at once, and never under someone else's id", async () => {
    const clientId = crypto.randomUUID();
    const [first, second] = await Promise.all([start({ clientId }), start({ clientId })]);
    expect(first).toEqual(second);
    expect(await start({ clientId })).toEqual({ id: first.id, queued: true });
    expect((await rows()).messages).toHaveLength(1);
    expect(await trail()).toHaveLength(1);
    await expect(start({ clientId }, other)).rejects.toEqual(code("CONFLICT"));
  });

  it("puts two moderators who start with one person at once in one conversation, with one first message", async () => {
    const both = await Promise.all([start(), start({ text: "Halo juga" }, other)]);
    expect(both[0]!.id).toBe(both[1]!.id);
    expect(both.map(({ queued }) => queued).sort()).toEqual([false, true]);
    const made = await rows();
    expect([made.conversations.length, made.messages.length, (await trail()).length]).toEqual([1, 1, 1]);
  });

  it("opens a conversation the person began, sending nothing", async () => {
    await push({ events: [{ op: "message", id: snowflake(now - 1_000), author: "person", user: { id: rina.id, name: "Rina", username: "rina.contoh" }, text: "Halo", attachments: [] }] });
    expect(await start()).toEqual({ id: (await rows()).conversations[0]!.id, queued: false });
    expect(await rows()).toMatchObject({ conversations: [{ needsNotice: false, takenOverUntil: null }], messages: [{ author: "person" }] });
    expect(asked).toEqual([]);
  });

  it("is refused without the permission and in view-as, before Discord is asked", async () => {
    const { t, owner, admin } = world(), who = { username: "rina.contoh" };
    await expect(start({}, admin)).rejects.toEqual(code("FORBIDDEN"));
    await expect(admin.action(dmRecipient, who)).rejects.toEqual(code("FORBIDDEN"));
    await t.run((tx) => tx.insert(viewAs).values({ sessionId: `s-${owner.id}`, actorId: owner.id, mode: "user", targetId: moderator.id, detail: "user", reason: "Uji", startedAt: now, expiresAt: now + hour }));
    try {
      await expect(start({}, owner)).rejects.toEqual(code("VIEW_AS_READ_ONLY"));
      await expect(owner.action(dmRecipient, who)).rejects.toEqual(code("VIEW_AS_READ_ONLY"));
      await expect(owner.query(dmRecipients, { search: "rania" })).rejects.toEqual(code("VIEW_AS_PRIVATE"));
    } finally { await t.run((tx) => tx.delete(viewAs)); }
    expect(asked).toEqual([]);
  });

  it("is refused for someone who isn't in the server or is a bot, and without a text", async () => {
    server.push({ id: "523456789012345678", username: "gogo", global_name: null, bot: true });
    await expect(start({ discordId: "999999999999999999" })).rejects.toEqual(code("DM_NOT_IN_SERVER"));
    await expect(start({ discordId: "523456789012345678" })).rejects.toEqual(code("DM_IS_BOT"));
    await expect(start({ discordId: "bukan\0angka" })).rejects.toEqual(code("INVALID"));
    await expect(start({ text: " \n " })).rejects.toEqual(code("INVALID"));
    await expect(start({ text: "x".repeat(2_001) })).rejects.toEqual(code("INVALID"));
    expect((await rows()).conversations).toEqual([]);
  });

  it("stops at the day's limits, one's own and everyone's, deleted conversations counted, until the next WIB day", async () => {
    const { t, owner } = world();
    const spend = (actorId: string, n: number) => t.run((tx) => tx.insert(gogoDmAudit).values(Array.from({ length: n }, () => ({ at: now - 1, actorId, action: "started" as const, discordId: "1" }))));
    await spend(moderator.id, DM_STARTS_PER_STAFF - 1);
    const { id } = await start();
    await owner.mutation(removeDm, { id });
    await expect(start()).rejects.toEqual(code("DM_START_LIMIT"));
    await spend("lain", DM_STARTS_PER_DAY - DM_STARTS_PER_STAFF);
    await expect(start({}, other)).rejects.toEqual(code("DM_START_LIMIT"));
    setSystemTime(now + 24 * hour);
    expect(await start({}, other)).toMatchObject({ queued: true });
  });
});

describe("the notice first", () => {
  it("can't start while the bot running doesn't send it, and says so to the page with every poll", async () => {
    const page = () => moderator.query(dms, { page: 1, pageSize: 25 });
    const { version, canStart } = await page();
    expect(canStart).toBe(true);
    // An older bot calls.
    await push({ startsDms: undefined });
    expect(await moderator.query(dms, { page: 1, pageSize: 25, since: version })).toMatchObject({ canStart: false, list: null });
    await expect(start()).rejects.toEqual(code("DM_START_OFF"));
    await push();
    expect((await page()).canStart).toBe(true);
  });

  it("keeps a started chat's messages from an older bot until one of them went out", async () => {
    const { id } = await start();
    await moderator.mutation(replyDm, { id, clientId: crypto.randomUUID(), text: "Satu lagi" });
    expect((await push({ startsDms: undefined })).replies).toEqual([]);
    const [first, second] = (await push()).replies;
    await push({ results: [{ id: first!.id, state: "sent", messageId: snowflake(now + 1_000) }] });
    expect((await push({ startsDms: undefined })).replies).toEqual([second!]);
  });
});

describe("a chat without a message on Discord yet", () => {
  it("keeps a failed first message, which can be sent again as a reply that still needs the notice", async () => {
    const { id } = await start(), [first] = (await push()).replies;
    await push({ results: [{ id: first!.id, state: "failed", reason: "closed" }] });
    expect((await moderator.query(dms, { page: 1, pageSize: 25 })).list!.rows).toMatchObject([{ last: { state: "failed" } }]);
    expect(await start()).toEqual({ id, queued: false });
    await moderator.mutation(replyDm, { id, clientId: crypto.randomUUID(), text: "Halo lagi" });
    expect((await push({ startsDms: undefined })).replies).toEqual([]);
    expect((await push()).replies).toMatchObject([{ userId: rina.id, text: "Halo lagi" }]);
  });

  it("goes after 30 days, and at once on request, with what still waits", async () => {
    const { t, owner } = world(), { id } = await start();
    await owner.mutation(removeDm, { id });
    expect((await push()).replies).toEqual([]);
    await start();
    await push({ results: [{ id: (await push()).replies[0]!.id, state: "failed", reason: "closed" }] });
    const purge = () => jobHandlers["gogo.purge"]!({ db: t.database.db, config: t.config, signal: new AbortController().signal }, {});
    setSystemTime(now + DM_KEPT_MS - 1);
    await purge();
    expect((await rows()).conversations).toHaveLength(1);
    setSystemTime(now + DM_KEPT_MS + 1);
    await purge();
    expect(await rows()).toEqual({ conversations: [], messages: [] });
  });
});
