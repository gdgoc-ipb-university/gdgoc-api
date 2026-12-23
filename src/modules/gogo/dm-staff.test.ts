import { afterEach, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { DM_TAKEOVER_MS } from "../../../packages/shared/gogo-dm";
import { type Account, account, giveRole } from "../../../test/accounts";
import { gogoDmAudit, gogoDmConversations as conversations, gogoDmMessages as messages, gogoRequests } from "../../db/schema/gogo";
import { roles, viewAs } from "../../db/schema/members";
import { dmAudit, dms, dmThread, handBackDm, openDm, readDm, removeDm, replyDm } from "./dm-staff";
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
    expect(await moderator.query(dms, { page: 1, pageSize: 25, since: page.version })).toEqual({ version: page.version, lastSeenAt: now - 500, list: null });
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
    await expect(reply(id, " \n ")).rejects.toThrow("Tulis balasannya dulu.");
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
  await owner.mutation(removeDm, { id });
  expect(await t.run((tx) => tx.select({ text: messages.text }).from(messages))).toEqual([{ text: "Lain" }]);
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
