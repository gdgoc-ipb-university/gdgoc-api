import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { DM_KEPT_MS, DM_TAKEOVER_MS } from "../../../packages/shared/gogo-dm";
import { gogoDmConversations as conversations, gogoDmMessages as messages, gogoState } from "../../db/schema/gogo";
import { jobHandlers } from "../../jobs/handlers";
import { type DmEvent, type DmResult, snowflakeTime } from "./dms";
import { call, cleanSyncTests, pull, setup, type T } from "./sync-fixture";

cleanSyncTests();
afterEach(() => { setSystemTime(); });

const now = Date.UTC(2026, 11, 25, 3);
const rina = { id: "223456789012345678", name: "Rina", username: "rina.contoh" };
/** A Discord id made at `at`. */
const snowflake = (at: number, n = 0) => String((BigInt(at - 1_420_070_400_000) << 22n) + BigInt(n));
const message = (at: number, text: string, extra: Partial<Extract<DmEvent, { op: "message" }>> = {}): DmEvent =>
  ({ op: "message", id: snowflake(at), author: "person", user: rina, text, attachments: [], ...extra });
const push = async (t: T, events: DmEvent[], results: DmResult[] = []) => {
  const response = await call(t, "dms", { method: "POST", body: JSON.stringify({ events, results }) });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ replies: { id: string; userId: string; text: string }[]; takeovers: { userId: string; until: number }[] }>;
};
const texts = async (t: T) => (await t.db.select().from(messages).orderBy(messages.sentAt)).map(({ author, text }) => [author, text]);

/** A conversation with one staff reply waiting. */
async function waiting(t: T, text = "Halo Rina, ini pengurus.") {
  await push(t, [message(now - 60_000, "Tolong dong")]);
  const [conversation] = await t.db.select().from(conversations);
  const [reply] = await t.db.insert(messages).values({
    conversationId: conversation!.id, author: "staff", staffId: "staff", clientId: crypto.randomUUID(), text, attachments: [], sentAt: now, createdAt: now, state: "waiting", version: 9,
  }).returning();
  return { conversation: conversation!, reply: reply! };
}

describe("POST dms (gdgoc-web#929)", () => {
  it("stores both sides once per Discord id, with the send time Discord gave them, however often they come", async () => {
    setSystemTime(now);
    const t = await setup();
    const events = [
      message(now - 2_000, "Halo Gogo", { attachments: [{ name: "tugas.pdf", type: "application/pdf" }] }),
      message(now - 1_000, "Halo juga!", { author: "gogo" }),
    ];
    await push(t, events);
    const before = await t.db.select().from(messages);
    await push(t, events);
    await push(t, [events[1]!]);
    expect(await t.db.select().from(messages)).toEqual(before);
    expect(await texts(t)).toEqual([["person", "Halo Gogo"], ["gogo", "Halo juga!"]]);
    expect(before.map((row) => row.sentAt).sort()).toEqual([now - 2_000, now - 1_000]);
    expect(before.find((row) => row.author === "person")!.attachments).toEqual([{ name: "tugas.pdf", type: "application/pdf" }]);
    expect(await t.db.select().from(conversations)).toMatchObject([{ discordId: rina.id, name: "Rina", username: "rina.contoh", lastMessageAt: now - 1_000 }]);
  });

  it("follows edits and deletes, keeps the newest edit, and never brings back what was deleted", async () => {
    setSystemTime(now);
    const t = await setup();
    const sent = message(now - 9_000, "Nomorku 123"), { id } = sent;
    await push(t, [sent]);
    const edit = (text: string, editedAt: number): DmEvent => ({ op: "edit", id, text, attachments: [], editedAt });
    await push(t, [edit("Nomorku rahasia", now - 5_000)]);
    await push(t, [edit("Edit yang telat", now - 7_000)]);
    expect(await t.db.select().from(messages)).toMatchObject([{ text: "Nomorku rahasia", editedAt: now - 5_000 }]);
    await push(t, [{ op: "delete", id }]);
    // The whole batch again, as after a lost answer.
    await push(t, [sent, edit("Muncul lagi", now), { op: "delete", id }]);
    expect(await t.db.select().from(messages)).toMatchObject([{ text: "", attachments: [], deletedAt: now }]);
    expect(JSON.stringify(await t.db.select().from(messages))).not.toContain("omorku");
  });

  it("ignores edits and deletes of messages it never had, and messages past the 30 days", async () => {
    setSystemTime(now);
    const t = await setup();
    await push(t, [
      { op: "edit", id: snowflake(now), text: "Dari sebelum pemberitahuan", attachments: [], editedAt: now }, { op: "delete", id: snowflake(now, 1) },
      message(now - DM_KEPT_MS - 1, "Sudah lama"),
    ]);
    expect(await t.db.select().from(messages)).toEqual([]);
    expect(await t.db.select().from(conversations)).toEqual([]);
  });

  it("moves Gogo's version only when something changed, so an idle check costs the page nothing", async () => {
    setSystemTime(now);
    const t = await setup();
    const version = async () => (await t.db.select().from(gogoState))[0]!.version;
    await push(t, [message(now - 2, "Satu"), message(now - 1, "Dua")]);
    const first = await version();
    // One request is one version, on the conversation and on both messages.
    expect((await t.db.select().from(messages)).map((row) => row.version)).toEqual([first, first]);
    await push(t, []);
    await push(t, [message(now - 1, "Dua")]);
    expect(await version()).toBe(first);
    // The bot's own pull moves along without anything to apply.
    expect(await pull(t, 0)).toMatchObject({ version: first, facts: [], reset: false });
  });

  it.each([
    [{ events: [] }, "results"],
    [{ events: [{ op: "message", id: "1" }], results: [] }, "events[0].id"],
    [{ events: [{ ...message(now, "x"), author: "staff" }], results: [] }, "events[0].author"],
    [{ events: [message(now, "x".repeat(4_001))], results: [] }, "events[0].text"],
    [{ events: [message(now, "x", { replyTo: "Pesan rahasia" })], results: [] }, "events[0].replyTo"],
    [{ events: [], results: [{ id: "a", state: "failed", reason: "Pesan rahasia" }] }, "results[0].reason"],
  ])("refuses a wrong shape naming the field, never its value", async (body, field) => {
    const t = await setup();
    const response = await call(t, "dms", { method: "POST", body: JSON.stringify(body) });
    expect(response.status).toBe(400);
    const answer = await response.text();
    expect(answer).toContain(field);
    expect(answer).not.toMatch(/xxx|rahasia/);
  });
});

it("logs a failed write without the text", async () => {
  setSystemTime(now);
  const t = await setup();
  await t.db.execute(sql`alter table gogo_dm_messages add constraint refuses check (text <> 'Isi rahasia')`);
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await call(t, "dms", { method: "POST", body: JSON.stringify({ events: [message(now, "Isi rahasia")], results: [] }) });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("rahasia");
    expect(log).toHaveBeenCalledTimes(1);
    const logged = Bun.inspect(log.mock.calls);
    expect(logged).toContain("gogo_dm_messages");
    expect(logged).toContain("23514");
    expect(logged).not.toContain("rahasia");
  } finally { log.mockRestore(); }
});

describe("staff replies", () => {
  it("hands out a waiting reply until its outcome comes, and takes the outcome once", async () => {
    setSystemTime(now);
    const t = await setup();
    const { reply } = await waiting(t);
    const expected = [{ id: reply.id, userId: rina.id, text: reply.text }];
    expect((await push(t, [])).replies).toEqual(expected);
    expect((await push(t, [])).replies).toEqual(expected);
    const messageId = snowflake(now + 4_000);
    const sent: DmResult = { id: reply.id, state: "sent", messageId };
    expect((await push(t, [], [sent])).replies).toEqual([]);
    const row = async () => (await t.db.select().from(messages).where(eq(messages.id, reply.id)))[0]!;
    const after = await row();
    expect(after).toMatchObject({ state: "sent", discordMessageId: messageId, sentAt: snowflakeTime(messageId), failure: null });
    await push(t, [], [sent, { id: reply.id, state: "failed", reason: "closed" }, { id: "hilang", state: "failed", reason: "closed" }]);
    expect(await row()).toEqual(after);
  });

  it("keeps why a reply failed, and doesn't hand it out again", async () => {
    setSystemTime(now);
    const t = await setup();
    const { reply } = await waiting(t);
    expect((await push(t, [], [{ id: reply.id, state: "failed", reason: "closed" }])).replies).toEqual([]);
    expect(await t.db.select().from(messages).where(eq(messages.id, reply.id))).toMatchObject([{ state: "failed", failure: "closed", discordMessageId: null }]);
  });

  it("gives up on a reply that waited 12 hours, unless the bot did send it", async () => {
    setSystemTime(now);
    const t = await setup();
    const { reply } = await waiting(t);
    setSystemTime(now + DM_TAKEOVER_MS);
    expect((await push(t, [])).replies).toHaveLength(1);
    setSystemTime(now + DM_TAKEOVER_MS + 1);
    expect((await push(t, [])).replies).toEqual([]);
    const row = () => t.db.select().from(messages).where(eq(messages.id, reply.id));
    expect(await row()).toMatchObject([{ state: "failed", failure: "expired" }]);
    await push(t, [], [{ id: reply.id, state: "sent", messageId: snowflake(now + 1_000) }]);
    expect(await row()).toMatchObject([{ state: "sent", failure: null }]);
  });

  it("lists the conversations staff hold until 12 hours have passed", async () => {
    setSystemTime(now);
    const t = await setup();
    const { conversation } = await waiting(t);
    const until = now + DM_TAKEOVER_MS;
    await t.db.update(conversations).set({ takenOverUntil: until }).where(eq(conversations.id, conversation.id));
    expect((await push(t, [])).takeovers).toEqual([{ userId: rina.id, until }]);
    setSystemTime(until);
    expect((await push(t, [])).takeovers).toEqual([]);
  });
});

it("purges text 30 days after it was sent, and a conversation once it is empty", async () => {
  setSystemTime(now);
  const t = await setup();
  await push(t, [message(now - DM_KEPT_MS + 1_000, "Hampir sebulan"), message(now - 5_000, "Baru saja")]);
  await push(t, [message(now - DM_KEPT_MS + 2_000, "Orang lain", { user: { ...rina, id: "323456789012345678" } })]);
  const purge = () => jobHandlers["gogo.purge"]!({ db: t.db, config: t.config, signal: new AbortController().signal }, {});
  await purge();
  expect(await t.db.select().from(messages)).toHaveLength(3);
  setSystemTime(now + 60_000);
  const [{ version }] = await t.db.select().from(gogoState);
  await purge();
  expect(await texts(t)).toEqual([["person", "Baru saja"]]);
  expect(await t.db.select().from(conversations)).toMatchObject([{ discordId: rina.id }]);
  // The list polls by the version, so the conversation that went moves it.
  expect((await t.db.select().from(gogoState))[0]!.version).toBe(version + 1);
});
