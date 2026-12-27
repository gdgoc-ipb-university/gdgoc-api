import { afterEach, beforeAll, describe, expect, it, mock, setSystemTime, spyOn } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { DM_TAKEOVER_MS } from "../../../packages/shared/gogo-dm";
import { type Account, account, giveRole } from "../../../test/accounts";
import { gogoDmAudit, gogoDmConversations as conversations, gogoDmEarlyReactions as early, gogoDmMessages as messages, gogoRequests } from "../../db/schema/gogo";
import { roles, viewAs } from "../../db/schema/members";
import { dmAttachments, dmAudit, dms, dmThread, handBackDm, openDm, readDm, removeDm, replyDm } from "./dm-staff";
import { type DmEvent, sync } from "./dms";
import { linkMember, staffFixture } from "./staff-fixture";

const world = staffFixture();
let moderator: Account;
beforeAll(async () => {
  const { t, owner } = world();
  moderator = await account(t, "moderator@example.com", { name: "Moderator Satu" });
  await giveRole(t, owner, moderator.id, "gogoModerator");
});
afterEach(() => { setSystemTime(); });

// 10:00 WIB.
const now = Date.UTC(2026, 11, 25, 3), hour = 3_600_000;
const snowflake = (at: number, n = 0) => String((BigInt(at - 1_420_070_400_000) << 22n) + BigInt(n));
const rina = { id: "223456789012345678", name: "Rina", username: "rina.contoh" }, budi = { id: "323456789012345678", name: "Budi", username: "budi.contoh" };
const said = (at: number, text: string, user = rina, author: "person" | "gogo" = "person"): DmEvent => ({ op: "message", id: snowflake(at), author, user, text, attachments: [] });
const ingest = (events: DmEvent[]) => world().t.mutation(sync, { push: { events, results: [] } });
const idOf = async (user = rina) => (await world().t.run((tx) => tx.select().from(conversations).where(eq(conversations.discordId, user.id))))[0]!.id;
const trail = async () => (await world().t.run((tx) => tx.select().from(gogoDmAudit).orderBy(gogoDmAudit.at))).map(({ actorId, action, discordId }) => [actorId, action, discordId]);
const reply = (id: string, text: string, clientId: string = crypto.randomUUID(), who = moderator) => who.mutation(replyDm, { id, clientId, text });
const code = (value: string) => expect.objectContaining({ code: value }) as unknown as Error;

describe("the list", () => {
  it("puts the latest conversation first with its last message and the member's name, and answers without it while nothing changed", async () => {
    setSystemTime(now);
    const { t, member } = world();
    await linkMember(t, member.id, rina.id, "rina.contoh");
    await ingest([said(now - 3_000, "Halo"), said(now - 2_000, "Hai Rina", rina, "gogo"), said(now - 1_000, "Tanya dong", budi)]);
    const page = await moderator.query(dms, { page: 1, pageSize: 25 });
    expect(page.list!.rows).toMatchObject([
      { name: "Budi", username: "budi.contoh", member: false, last: { author: "person", text: "Tanya dong" } },
      { name: "Rania Member", member: true, last: { author: "gogo", text: "Hai Rina" }, takenOverUntil: null },
    ]);
    // Gogo's last call comes along all the same: when Gogo is away, nothing changes.
    await t.run((tx) => tx.insert(gogoRequests).values({ tokens: 1, tokensAt: now, lastSeenAt: now - 500 }));
    expect(await moderator.query(dms, { page: 1, pageSize: 25, since: page.version })).toEqual({ version: page.version, lastSeenAt: now - 500, canStart: false, list: null });
    await ingest([{ op: "delete", id: snowflake(now - 1_000) }]);
    const next = await moderator.query(dms, { page: 1, pageSize: 25, since: page.version });
    expect(next.list!.rows[0]).toMatchObject({ name: "Budi", last: { text: "", deleted: true } });
  });
});

describe("unread", () => {
  it("is each viewer's own: a person's message until they have it on screen, never Gogo's, staff's or a deleted one", async () => {
    setSystemTime(now);
    const { owner } = world();
    await ingest([said(now - 5_000, "Halo")]);
    const id = await idOf();
    const unread = async (who: Account) => (await who.query(dms, { page: 1, pageSize: 25 })).list!.rows[0]!.unread;
    expect(await unread(moderator)).toBe(true);
    await moderator.mutation(openDm, { id });
    expect([await unread(moderator), await unread(owner)]).toEqual([false, true]);
    await ingest([said(now - 4_000, "Hai!", rina, "gogo")]);
    await reply(id, "Halo, ini pengurus", crypto.randomUUID(), owner);
    expect(await unread(moderator)).toBe(false);
    await ingest([said(now - 3_000, "Satu"), said(now - 2_000, "Dua")]);
    expect(await unread(moderator)).toBe(true);
    // Read up to the first only, then a late call about an older one.
    await moderator.mutation(readDm, { id, readAt: now - 3_000 });
    expect(await unread(moderator)).toBe(true);
    await moderator.mutation(readDm, { id, readAt: now - 2_000 });
    await moderator.mutation(readDm, { id, readAt: now - 5_000 });
    expect(await unread(moderator)).toBe(false);
    await ingest([said(now - 1_000, "Tiga")]);
    await ingest([{ op: "delete", id: snowflake(now - 1_000) }]);
    expect(await unread(moderator)).toBe(false);
  });
});

describe("a conversation", () => {
  it("is read only once its opening is on record, once per viewer, conversation and WIB day", async () => {
    setSystemTime(now);
    const { owner } = world();
    await ingest([said(now - 1_000, "Halo"), said(now - 900, "Halo juga", budi)]);
    const id = await idOf();
    await expect(moderator.query(dmThread, { id })).rejects.toEqual(code("DM_NOT_OPENED"));
    expect((await moderator.mutation(openDm, { id })).messages).toMatchObject([{ author: "person", text: "Halo" }]);
    await moderator.mutation(openDm, { id });
    expect((await moderator.query(dmThread, { id }))!.messages).toHaveLength(1);
    // Another viewer, another conversation: each opens on its own.
    await expect(owner.query(dmThread, { id })).rejects.toEqual(code("DM_NOT_OPENED"));
    await expect(moderator.query(dmThread, { id: await idOf(budi) })).rejects.toEqual(code("DM_NOT_OPENED"));
    expect(await trail()).toEqual([[moderator.id, "opened", rina.id]]);
    setSystemTime(Date.UTC(2026, 11, 25, 16, 59));
    expect(await moderator.query(dmThread, { id })).not.toBeNull();
    // 00:00 WIB.
    setSystemTime(Date.UTC(2026, 11, 25, 17));
    await expect(moderator.query(dmThread, { id })).rejects.toEqual(code("DM_NOT_OPENED"));
    await moderator.mutation(openDm, { id });
    expect(await trail()).toHaveLength(2);
  });

  it("brings a poll only what changed: new messages, edits, deletes and a reply's state", async () => {
    setSystemTime(now);
    await ingest([said(now - 5_000, "Satu"), said(now - 4_000, "Dua")]);
    const id = await idOf();
    const { version } = await moderator.mutation(openDm, { id });
    expect(await moderator.query(dmThread, { id, since: version })).toBeNull();
    // Someone else's message is no change here.
    await ingest([said(now - 3_000, "Lain", budi)]);
    expect(await moderator.query(dmThread, { id, since: version })).toBeNull();
    await ingest([
      { op: "edit", id: snowflake(now - 5_000), text: "Satu, diubah", attachments: [], editedAt: now }, { op: "delete", id: snowflake(now - 4_000) }, said(now - 2_000, "Tiga"),
    ]);
    const poll = (await moderator.query(dmThread, { id, since: version }))!;
    expect(poll.changesOnly).toBe(true);
    expect(poll.messages).toMatchObject([{ text: "Satu, diubah", editedAt: now }, { text: "", deleted: true }, { text: "Tiga" }]);
    expect(await moderator.query(dmThread, { id, since: poll.version })).toBeNull();
    const queued = await reply(id, "Siap");
    const after = (await moderator.query(dmThread, { id, since: poll.version }))!;
    expect(after.messages).toMatchObject([{ id: queued.id, author: "staff", staff: "Moderator Satu", state: "waiting" }]);
    await world().t.mutation(sync, { push: { events: [], results: [{ id: queued.id, state: "failed", reason: "closed" }] } });
    expect((await moderator.query(dmThread, { id, since: after.version }))!.messages).toMatchObject([{ state: "failed", failure: "closed" }]);
  });

  it("pages back through older messages without gaps", async () => {
    setSystemTime(now);
    for (const from of [0, 40, 80]) await ingest(Array.from({ length: 40 }, (_, n) => said(now - 200_000 + (from + n) * 1_000, `Pesan ${from + n}`)));
    const id = await idOf();
    const seen: string[] = [];
    let page = await moderator.mutation(openDm, { id });
    for (;;) {
      seen.unshift(...page.messages.map(({ text }) => text));
      if (!page.before) break;
      page = (await moderator.query(dmThread, { id, before: page.before }))!;
    }
    expect(seen).toEqual(Array.from({ length: 120 }, (_, n) => `Pesan ${n}`));
  });

  it("isn't open to someone viewing the site as the moderator who opened it", async () => {
    setSystemTime(now);
    const { t, owner } = world();
    await ingest([said(now - 1_000, "Halo")]);
    const id = await idOf();
    await moderator.mutation(openDm, { id });
    await t.run((tx) => tx.insert(viewAs).values({ sessionId: `s-${owner.id}`, actorId: owner.id, mode: "user", targetId: moderator.id, detail: "user", reason: "Uji", startedAt: now, expiresAt: now + hour }));
    try {
      await expect(owner.query(dmThread, { id })).rejects.toEqual(code("VIEW_AS_PRIVATE"));
      await expect(owner.query(dms, { page: 1, pageSize: 25 })).rejects.toEqual(code("VIEW_AS_PRIVATE"));
      await expect(owner.mutation(openDm, { id })).rejects.toEqual(code("VIEW_AS_READ_ONLY"));
    } finally { await t.run((tx) => tx.delete(viewAs)); }
  });
});

describe("the message a reply answers (gdgoc-web#939)", () => {
  const answering = (at: number, text: string, to: number, user = rina, author: "person" | "gogo" = "person"): DmEvent => ({ ...said(at, text, user, author), replyTo: snowflake(to) } as DmEvent);
  /** What each message on the page quotes, by its text. */
  const quotes = ({ messages }: { messages: { text: string; replyTo: unknown }[] }) => Object.fromEntries(messages.map(({ text, replyTo }) => [text, replyTo]));

  it("comes with who wrote it and its start, for the person's, Gogo's and staff's messages, and is null for the rest", async () => {
    setSystemTime(now);
    const long = "é😀".repeat(200);
    await ingest([{ ...said(now - 9_000, "Ini fotonya"), attachments: [{ name: "layar.png", type: "image/png" }] } as DmEvent, said(now - 8_000, long, rina, "gogo")]);
    const id = await idOf(), { id: replyId } = await reply(id, "Dari pengurus"), sentAt = now - 7_000;
    await world().t.mutation(sync, { push: { events: [], results: [{ id: replyId, state: "sent", messageId: snowflake(sentAt) }] } });
    await ingest([answering(now - 6_000, "Fotonya jelas", now - 9_000, rina, "gogo"), answering(now - 5_000, "Yang ini?", now - 8_000), answering(now - 4_000, "Makasih kak", sentAt)]);
    const page = await moderator.mutation(openDm, { id }), idIn = (text: string) => page.messages.find((message) => message.text === text)!.id;
    expect(quotes(page)).toEqual({
      "Ini fotonya": null, [long]: null, "Dari pengurus": null,
      "Fotonya jelas": { state: "kept", id: idIn("Ini fotonya"), author: "person", staff: null, text: "Ini fotonya", file: { name: "layar.png", type: "image/png" } },
      "Yang ini?": { state: "kept", id: idIn(long), author: "gogo", staff: null, text: "é😀".repeat(100), file: null },
      "Makasih kak": { state: "kept", id: replyId, author: "staff", staff: "Moderator Satu", text: "Dari pengurus", file: null },
    });
  });

  it("is only missing when it isn't here, in another conversation included", async () => {
    setSystemTime(now);
    await ingest([said(now - 9_000, "Rahasia Budi", budi), answering(now - 8_000, "Punya siapa?", now - 9_000), answering(now - 7_000, "Dari sebelum pemberitahuan", now - 99_000)]);
    const page = await moderator.mutation(openDm, { id: await idOf() });
    expect(quotes(page)).toEqual({ "Punya siapa?": { state: "missing" }, "Dari sebelum pemberitahuan": { state: "missing" } });
  });

  it("comes again with a poll when the original is edited, deleted, or arrives late", async () => {
    setSystemTime(now);
    await ingest([said(now - 9_000, "Asli"), answering(now - 8_000, "Balasan", now - 9_000), answering(now - 7_000, "Balasan awal", now - 7_500), said(now - 6_000, "Lain")]);
    const id = await idOf();
    let { version } = await moderator.mutation(openDm, { id });
    const poll = async () => {
      const next = (await moderator.query(dmThread, { id, since: version }))!;
      ({ version } = next);
      return quotes(next);
    };
    await ingest([{ op: "edit", id: snowflake(now - 9_000), text: "Asli, diubah", attachments: [], editedAt: now }]);
    expect(await poll()).toEqual({ "Asli, diubah": null, Balasan: expect.objectContaining({ state: "kept", text: "Asli, diubah" }) });
    await ingest([said(now - 7_500, "Datang telat")]);
    expect(await poll()).toEqual({ "Datang telat": null, "Balasan awal": expect.objectContaining({ state: "kept", text: "Datang telat" }) });
    await ingest([{ op: "delete", id: snowflake(now - 9_000) }]);
    const gone = await poll();
    expect(gone).toEqual({ "": null, Balasan: { state: "deleted", id: expect.any(String), author: "person", staff: null } });
    expect(JSON.stringify(gone)).not.toContain("Asli");
    // The person answers staff before the bot reports having sent that reply.
    const { id: replyId } = await reply(id, "Dari pengurus");
    await ingest([answering(now - 1_000, "Siap kak", now - 2_000)]);
    expect((await poll())["Siap kak"]).toEqual({ state: "missing" });
    await world().t.mutation(sync, { push: { events: [], results: [{ id: replyId, state: "sent", messageId: snowflake(now - 2_000) }] } });
    expect((await poll())["Siap kak"]).toMatchObject({ state: "kept", author: "staff", text: "Dari pengurus" });
    expect(await moderator.query(dmThread, { id, since: version })).toBeNull();
  });
});

describe("reactions (gdgoc-web#945)", () => {
  it("come with the open conversation's next poll, and leave its place, the unread mark and who answers alone", async () => {
    setSystemTime(now);
    await ingest([said(now - 9_000, "Halo"), said(now - 1_000, "Lain", budi)]);
    const id = await idOf(), { version, messages: [first] } = await moderator.mutation(openDm, { id });
    expect(first!.reactions).toEqual([]);
    const list = async () => (await moderator.query(dms, { page: 1, pageSize: 25 })).list!.rows, before = await list();
    await ingest([{ op: "reaction", id: snowflake(now - 9_000), userId: rina.id, at: now, change: "add", by: "person", emoji: { id: null, name: "👍", animated: false } }]);
    const next = (await moderator.query(dmThread, { id, since: version }))!;
    expect(next).toMatchObject({ changesOnly: true, takenOverUntil: null, messages: [{ id: first!.id, reactions: [{ id: null, name: "👍", animated: false, by: ["person"] }] }] });
    expect(await list()).toEqual(before);
  });
});

describe("a message's files (gdgoc-web#938)", () => {
  afterEach(() => { mock.restore(); });
  const url = "https://cdn.discordapp.com/attachments/1/2/rahasia.png?ex=1&hm=2";
  const found = () => Response.json({ content: "Rahasia", attachments: [{ id: "1", filename: "rahasia.png", content_type: "image/png", size: 9, width: 80, height: 60, url }] });
  /** Discord's answers to reading a message, in order; the DM itself always opens. */
  function discord(...answers: (Response | Error)[]) {
    const asked: string[] = [];
    spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const path = String(input).replace("https://discord.com/api/v10", "");
      asked.push(path);
      if (path === "/users/@me/channels") return Response.json({ id: "555" });
      const next = answers.shift();
      if (!next || next instanceof Error) throw next ?? new Error("Not expected");
      return next;
    }) as typeof fetch);
    return asked;
  }
  /** A new person's message, opened by the moderator; new, as their DM channel is remembered. */
  let people = 0;
  async function sent(attachments = [{ name: "rahasia.png", type: "image/png" as string | null }]) {
    setSystemTime(now);
    const user = { id: String(423456789012345678n + BigInt(++people)), name: "Tono", username: "tono.contoh" }, at = now - 60_000 + people;
    await ingest([{ op: "message", id: snowflake(at), author: "person", user, text: "Lihat ini", attachments }]);
    const id = await idOf(user), page = await moderator.mutation(openDm, { id });
    return { id, messageId: page.messages[0]!.id, discordMessageId: snowflake(at), user };
  }
  const files = ({ id, messageId }: { id: string; messageId: string }, who: Account = moderator) => who.action(dmAttachments, { id, messageId });

  it("come from Discord as it has them now, opening the DM once", async () => {
    const message = await sent(), asked = discord(found(), found());
    const expected = [{ kind: "file" as const, id: "1", name: "rahasia.png", type: "image/png", size: 9, width: 80, height: 60, url }];
    expect(await files(message)).toEqual(expected);
    expect(await files(message)).toEqual(expected);
    expect(asked).toEqual(["/users/@me/channels", `/channels/555/messages/${message.discordMessageId}`, `/channels/555/messages/${message.discordMessageId}`]);
    // Nothing of it stays here.
    expect(JSON.stringify(await world().t.run((tx) => tx.select().from(messages)))).not.toContain("cdn.discordapp.com");
  });

  it("include the stickers of a message that has nothing else (gdgoc-web#944)", async () => {
    const message = await sent([{ name: "Hore", type: "sticker" }]);
    discord(Response.json({ attachments: [], sticker_items: [{ id: "77", name: "Hore", format_type: 1 }] }));
    expect(await files(message)).toMatchObject([{ kind: "sticker", name: "Hore", url: "https://cdn.discordapp.com/stickers/77.png" }]);
  });

  it.each([[[{ name: "rahasia.png", type: "image/png" }]], [[{ name: "Hore", type: "sticker" }]]])("are refused without the permission, while viewing as someone, and without today's open, before Discord is asked: %j", async (attachments) => {
    const { t, owner, admin } = world(), message = await sent(attachments), asked = discord();
    await expect(files(message, admin)).rejects.toEqual(code("FORBIDDEN"));
    await expect(files(message, owner)).rejects.toEqual(code("DM_NOT_OPENED"));
    await t.run((tx) => tx.insert(viewAs).values({ sessionId: `s-${owner.id}`, actorId: owner.id, mode: "user", targetId: moderator.id, detail: "user", reason: "Uji", startedAt: now, expiresAt: now + hour }));
    try { await expect(files(message, owner)).rejects.toEqual(code("VIEW_AS_READ_ONLY")); } finally { await t.run((tx) => tx.delete(viewAs)); }
    setSystemTime(now + 24 * hour);
    await expect(files(message)).rejects.toEqual(code("DM_NOT_OPENED"));
    expect(asked).toEqual([]);
  });

  it("are refused for a message of another conversation, a deleted one, and a reply still waiting; one without files asks nobody", async () => {
    const one = await sent(), other = await sent(), asked = discord();
    await expect(files({ id: one.id, messageId: other.messageId })).rejects.toEqual(code("NOT_FOUND"));
    const waiting = await reply(one.id, "Sebentar");
    await expect(files({ id: one.id, messageId: waiting.id })).rejects.toEqual(code("NOT_FOUND"));
    await ingest([{ op: "delete", id: one.discordMessageId }]);
    await expect(files(one)).rejects.toEqual(code("NOT_FOUND"));
    expect(await files(await sent([]))).toEqual([]);
    expect(asked).toEqual([]);
  });

  it.each([
    ["the message is gone", () => Response.json({ message: "Unknown Message", code: 10008 }, { status: 404 }), "DM_FILES_GONE"],
    ["a long rate limit", () => Response.json({ message: "Slow down", retry_after: 30 }, { status: 429 }), "DISCORD_BUSY"],
    ["Discord is down", () => new Response("Bad gateway", { status: 502 }), "DISCORD_BUSY"],
    ["the network fails", () => new TypeError(`could not fetch ${url}`), "DISCORD_BUSY"],
    ["the token is refused", () => Response.json({ message: "401: Unauthorized" }, { status: 401 }), "DISCORD_REFUSED"],
  ])("say why when %s, and log nothing private", async (_, answer, expected) => {
    const message = await sent();
    discord(answer());
    const log = spyOn(console, "error").mockImplementation(() => {});
    await expect(files(message)).rejects.toEqual(code(expected));
    expect(Bun.inspect(log.mock.calls)).not.toMatch(/rahasia|discordapp|Lihat ini/i);
    expect(log).toHaveBeenCalledTimes(expected === "DISCORD_REFUSED" ? 1 : 0);
  });

  it("wait out a short rate limit once", async () => {
    const message = await sent();
    discord(Response.json({ retry_after: 0.01 }, { status: 429 }), found());
    expect(await files(message)).toHaveLength(1);
  });

  it("say so when Discord isn't set up", async () => {
    const message = await sent(), { t } = world(), { discord: settings } = t.config;
    const asked = discord();
    t.config.discord = null;
    try { await expect(files(message)).rejects.toEqual(code("DISCORD_OFF")); } finally { t.config.discord = settings; }
    expect(asked).toEqual([]);
  });
});

describe("a reply", () => {
  it("is queued once per client id, and never under someone else's", async () => {
    setSystemTime(now);
    const { owner } = world();
    await ingest([said(now - 1_000, "Halo")]);
    const id = await idOf(), clientId = crypto.randomUUID();
    const first = await reply(id, "  Halo, ini pengurus.  ", clientId);
    expect(await reply(id, "Halo, ini pengurus.", clientId)).toEqual(first);
    await expect(reply(id, "Bukan punyaku", clientId, owner)).rejects.toEqual(code("CONFLICT"));
    const { replies } = await ingest([]);
    expect(replies).toEqual([{ id: first.id, userId: rina.id, text: "Halo, ini pengurus." }]);
  });

  it("needs text, at most 2,000 characters", async () => {
    setSystemTime(now);
    await ingest([said(now - 1_000, "Halo")]);
    const id = await idOf();
    await expect(reply(id, " \n ")).rejects.toThrow("Tulis pesannya dulu.");
    await expect(reply(id, "x".repeat(2_001))).rejects.toThrow("2.000 karakter");
    expect((await ingest([])).takeovers).toEqual([]);
    await reply(id, "x".repeat(2_000));
  });

  it("holds the conversation for 12 hours from the last one, until handed back, all on record without text", async () => {
    setSystemTime(now);
    await ingest([said(now - 1_000, "Halo")]);
    const id = await idOf();
    const held = async () => (await ingest([])).takeovers;
    await reply(id, "Rahasia satu");
    expect(await held()).toEqual([{ userId: rina.id, until: now + DM_TAKEOVER_MS }]);
    setSystemTime(now + hour);
    await reply(id, "Rahasia dua");
    expect(await held()).toEqual([{ userId: rina.id, until: now + hour + DM_TAKEOVER_MS }]);
    // Gogo's AI and the person writing don't extend it.
    await ingest([said(now + hour, "Oke")]);
    expect(await held()).toEqual([{ userId: rina.id, until: now + hour + DM_TAKEOVER_MS }]);
    setSystemTime(now + 2 * hour);
    await moderator.mutation(handBackDm, { id });
    await moderator.mutation(handBackDm, { id });
    expect(await held()).toEqual([]);
    setSystemTime(now + 3 * hour);
    await reply(id, "Rahasia tiga");
    setSystemTime(now + 3 * hour + DM_TAKEOVER_MS);
    expect(await held()).toEqual([]);
    await reply(id, "Rahasia empat");
    const rows = await trail();
    expect(rows.map(([, action]) => action).sort()).toEqual(["handedBack", "replied", "replied", "replied", "replied", "takenOver", "takenOver", "takenOver"]);
    const shown = await moderator.query(dmAudit, { paginationOpts: { numItems: 50, cursor: null } });
    expect(shown.page[0]).toMatchObject({ actor: "Moderator Satu", person: { discordId: rina.id, name: "Rina" } });
    expect(JSON.stringify(shown)).not.toContain("Rahasia");
  });
});

it("lets only those who may delete accounts delete a conversation, with its messages, on record", async () => {
  setSystemTime(now);
  const { t, owner } = world();
  await ingest([said(now - 1_000, "Halo"), said(now - 900, "Lain", budi)]);
  const id = await idOf(), { version } = await owner.query(dms, { page: 1, pageSize: 25 });
  await expect(moderator.mutation(removeDm, { id })).rejects.toEqual(code("FORBIDDEN"));
  // Reactions on something that never came here go too, only this person's.
  await ingest([rina, budi].map((user, n) => ({ op: "reaction", id: snowflake(now, n), userId: user.id, at: 1, change: "add", by: "person", emoji: { id: null, name: "👍", animated: false } })));
  await owner.mutation(removeDm, { id });
  expect(await t.run((tx) => tx.select({ text: messages.text }).from(messages))).toEqual([{ text: "Lain" }]);
  expect(await t.run((tx) => tx.delete(early).returning({ userId: early.userId }))).toEqual([{ userId: budi.id }]);
  expect((await owner.query(dms, { page: 1, pageSize: 25, since: version })).list!.rows).toHaveLength(1);
  await expect(owner.mutation(openDm, { id })).rejects.toEqual(code("NOT_FOUND"));
  expect(await trail()).toEqual([[owner.id, "deleted", rina.id]]);
});

it("the migration adds the key to the Moderator Discord role once, and leaves staff's other edits alone", async () => {
  const { t } = world();
  const migration = (await Bun.file("drizzle/0013_gogo_dm_audit.sql").text()).split("--> statement-breakpoint").at(-1)!;
  const role = eq(roles.system, "gogoModerator");
  const [seeded] = await t.run((tx) => tx.select().from(roles).where(role));
  const after = async (permissions: string[]) => {
    await t.run((tx) => tx.update(roles).set({ name: "Mod Server", permissions }).where(role));
    await t.run((tx) => tx.execute(sql.raw(migration)));
    return (await t.run((tx) => tx.select().from(roles).where(role)))[0]!;
  };
  try {
    const others = () => t.run((tx) => tx.select().from(roles).where(sql`${roles.system} is distinct from 'gogoModerator'`).orderBy(roles.id));
    const before = await others();
    expect(await after(["gogo.manage", "gogo.teachers.manage", "games.moderate"])).toEqual({ ...seeded!, name: "Mod Server", permissions: ["gogo.manage", "gogo.teachers.manage", "games.moderate", "gogo.dms"] });
    expect((await after(["gogo.manage", "gogo.dms"])).permissions).toEqual(["gogo.manage", "gogo.dms"]);
    expect((await after(["games.moderate"])).permissions).toEqual(["games.moderate"]);
    expect(await others()).toEqual(before);
  } finally { await t.run((tx) => tx.update(roles).set({ name: seeded!.name, permissions: seeded!.permissions }).where(role)); }
});
