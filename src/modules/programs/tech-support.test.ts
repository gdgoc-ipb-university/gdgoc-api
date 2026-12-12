// convex/techSupport.test.ts, including account deletion and grants through Technical.
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { eq, ne } from "drizzle-orm";
import type { TechSupportValues } from "../../../packages/shared/src/lib/tech-support-request";
import { account, giveRole, takeRole } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { accessLog, memberProfiles } from "../../db/schema/members";
import { techSupportRequests as requests } from "../../db/schema/programs";
import { seedRoles } from "../access/seed";
import { deleteAccount } from "../dashboard/delete-account";
import { setActive, setMemberType } from "../dashboard/manage";
import { member as memberPage } from "../dashboard/member";
import { viewer } from "../dashboard/members";
import * as support from "./tech-support";

let current: ApiTest;
afterEach(async () => { setSystemTime(); await current?.database.drop(); });
const hour = 3600000;

// The whole queue on one page.
const everything = { search: "", status: "all", page: 1, pageSize: 100 } as const;
const values = (extra: Partial<TechSupportValues> = {}): TechSupportValues => ({
  competition: "Gemastik 2026", competitionUrl: "https://gemastik.kemdikbud.go.id", deadline: "2099-11-20", participation: "team",
  teamName: "Tim Dino", helpKinds: ["Review pitch deck", "Ideasi"], progress: "Sudah ada prototipe dan proposal awal.", whatsapp: "0812-3456-7890", discord: "", ...extra,
});

async function world() {
  const t = current = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com" }, { queue: true });
  await t.mutation(seedRoles, {});
  const owner = await account(t, "owner@example.com", { name: "Pemilik" });
  const admin = await account(t, "admin@example.com", { name: "Admin" });
  const handler = await account(t, "comex@example.com", { name: "Sari Comex" });
  const member = await account(t, "member@example.com", { name: "Rania Member" });
  const other = await account(t, "other@example.com", { name: "Bima Member" });
  await giveRole(t, owner, admin.id, "admin");
  await giveRole(t, owner, handler.id, "techSupportHandler");
  return { t, owner, admin, handler, member, other };
}

const ownRequests = { page: 1, pageSize: 25 };

describe("Tech Support requests", () => {
  it("validates a request, saves it as new, and shows the member only their own", async () => {
    const { member, other } = await world();
    for (const extra of [{ competition: " ", helpKinds: [], participation: "" }, { teamName: " " }, { competitionUrl: "gemastik" }, { deadline: "2020-01-01" }] as Partial<TechSupportValues>[]) {
      await expect(member.mutation(support.submit, { values: values(extra) }), JSON.stringify(extra)).rejects.toThrow(/Lengkapi/);
    }
    // Unknown help kinds are dropped, and kinds come back in the program's order.
    await member.mutation(support.submit, { values: values({ helpKinds: ["Review pitch deck", "Ideasi", "Joki"] }) });
    await other.mutation(support.submit, { values: values({ participation: "solo", teamName: "Tim Lain" }) });

    const [mine] = (await member.query(support.mine, ownRequests)).rows;
    expect(mine).toMatchObject({ competition: "Gemastik 2026", teamName: "Tim Dino", helpKinds: ["Ideasi", "Review pitch deck"], status: "new", mentorName: null });
    expect(mine).not.toHaveProperty("note");
    expect(await member.query(support.mine, ownRequests)).toMatchObject({ total: 1, open: 1 });
    // A solo request keeps no team name.
    expect((await other.query(support.mine, ownRequests)).rows[0]).toMatchObject({ participation: "solo", teamName: null });
  });

  it("stores rich progress sanitized beside its plain text, counted as the editor counts it (#288)", async () => {
    const { t, member, handler } = await world();
    const paragraph = (text: string, marks?: unknown[]) => ({ type: "paragraph", content: [{ type: "text", text, ...(marks ? { marks } : {}) }] });
    const doc = (...content: unknown[]) => JSON.stringify({ type: "doc", content });
    const link = paragraph("Demo", [{ type: "link", attrs: { href: "https://example.com/demo", target: "_blank" } }]);
    await member.mutation(support.submit, { values: values({ progress: "diabaikan", progressDoc: doc(paragraph("Prototipe jalan."), link, { type: "paragraph" }) }) });
    const [request] = (await handler.query(support.queue, everything)).rows;
    expect(request.progress).toBe("Prototipe jalan.\nDemo");
    expect(JSON.parse(request.progressDoc!)).toEqual({ type: "doc", content: [paragraph("Prototipe jalan."), paragraph("Demo", [{ type: "link", attrs: { href: "https://example.com/demo" } }])] });
    // 500 lines of four characters is 2,000 for the editor; one more is refused, as is a document outside the allowlist.
    const lines = (count: number) => Array.from({ length: count }, () => paragraph("abcd"));
    await member.mutation(support.submit, { values: values({ progressDoc: doc(...lines(500)) }) });
    await expect(member.mutation(support.submit, { values: values({ progressDoc: doc(...lines(500), paragraph("x")) }) })).rejects.toMatchObject({ fields: { progress: expect.stringContaining("2000") } });
    await expect(member.mutation(support.submit, { values: values({ progressDoc: doc({ type: "image" }) }) })).rejects.toMatchObject({ fields: { progress: expect.stringContaining("Format progres") } });
    // A tab from before the editor sends plain text only.
    await member.mutation(support.submit, { values: values() });
    const rows = await t.run((ctx) => ctx.select().from(requests).orderBy(requests.creationTime));
    expect(rows.map((row) => Boolean(row.progressDoc))).toEqual([true, true, false]);
  });

  it("needs a WhatsApp number, keeps an optional Discord username, and stores both normalised (#251)", async () => {
    const { t, handler, member, other } = await world();
    // A page loaded before the fields existed sends neither and is asked to reload.
    const outdated = { ...values(), whatsapp: undefined, discord: undefined };
    await expect(member.mutation(support.submit, { values: outdated })).rejects.toThrow(/Muat ulang halaman/);
    for (const extra of [{ whatsapp: " " }, { whatsapp: "0251 862 1234" }, { whatsapp: "+1 415 555 0100" }, { discord: "rania dev" }, { discord: "a" }]) {
      await expect(member.mutation(support.submit, { values: values(extra) }), JSON.stringify(extra)).rejects.toThrow(/Lengkapi/);
    }
    expect(await t.run((ctx) => ctx.select().from(requests).orderBy(requests.creationTime))).toEqual([]);

    const id = await member.mutation(support.submit, { values: values({ whatsapp: "62 812.3456.7890", discord: " @Rania.Dev " }) });
    setSystemTime(Date.now() + 1000);
    await other.mutation(support.submit, { values: values({ whatsapp: "+6285712345678", discord: "" }) });
    expect((await t.run((ctx) => ctx.select().from(requests).where(eq(requests.id, id))))[0]).toMatchObject({ whatsapp: "+6281234567890", discord: "rania.dev" });
    expect((await member.query(support.mine, ownRequests)).contact).toEqual({ whatsapp: "+6281234567890", discord: "rania.dev" });
    const [withoutDiscord] = await t.run((ctx) => ctx.select().from(requests).where(ne(requests.id, id)));
    expect(withoutDiscord.discord).toBeNull();

    // A request sent before #251 has neither, and the queue says so.
    await t.run((ctx) => ctx.insert(requests).values({
      ownerId: member.id, competition: "Hology", competitionUrl: "https://hology.ub.ac.id", deadline: "2099-12-01", participation: "solo",
      helpKinds: ["Ideasi"], progress: "Ide.", status: "closed", submittedAt: 1, updatedAt: 1,
    }));
    const queue = (await handler.query(support.queue, everything)).rows.map(({ competition, whatsapp, discord }) => ({ competition, whatsapp, discord }));
    expect(queue).toEqual([
      { competition: "Gemastik 2026", whatsapp: "+6285712345678", discord: null },
      { competition: "Gemastik 2026", whatsapp: "+6281234567890", discord: "rania.dev" },
      { competition: "Hology", whatsapp: null, discord: null },
    ]);
  });

  it("limits how many requests a member has open at once", async () => {
    const { handler, member } = await world();
    const first = await member.mutation(support.submit, { values: values() });
    await member.mutation(support.submit, { values: values() });
    await member.mutation(support.submit, { values: values() });
    await expect(member.mutation(support.submit, { values: values() })).rejects.toThrow(/masih punya 3 permintaan/);
    await handler.mutation(support.handle, { id: first, status: "closed", mentorName: "", note: "Lombanya batal." });
    await expect(member.mutation(support.submit, { values: values() })).resolves.toBeTruthy();
  });

  it("opens the queue to owners, admins and granted handlers only, and only while the grant and account last", async () => {
    const { t, owner, admin, handler, member } = await world();
    await member.mutation(support.submit, { values: values() });
    for (const caller of [owner, admin, handler]) expect((await caller.query(support.queue, everything)).rows).toHaveLength(1);
    await expect(member.query(support.queue, everything)).rejects.toThrow(/“Kelola antrean Tech Support”/);
    const [row] = (await handler.query(support.queue, everything)).rows;
    expect(row.member).toMatchObject({ name: "Rania Member", email: "member@example.com", campus: "IPB University" });

    await owner.mutation(setActive, { ownerId: handler.id, active: false });
    await expect(handler.query(support.queue, everything)).rejects.toThrow(/dinonaktifkan/);
    await owner.mutation(setActive, { ownerId: handler.id, active: true });
    expect(await handler.query(viewer, {})).toMatchObject({ permissions: expect.arrayContaining(["techSupport.handle"]) });
    await takeRole(t, owner, handler.id, "techSupportHandler");
    await expect(handler.query(support.queue, everything)).rejects.toThrow(/“Kelola antrean Tech Support”/);
    expect(await handler.query(viewer, {})).toMatchObject({ permissions: expect.not.arrayContaining(["techSupport.handle"]) });
    expect(await admin.query(viewer, {})).toMatchObject({ permissions: expect.arrayContaining(["techSupport.handle"]) });
  });

  it("opens the queue to confirmed Technical Core Team and BoD by tag, only while they stay in Technical and active", async () => {
    const { t, owner, admin, member } = await world();
    const core = await account(t, "tech@example.com", { name: "Tekno Core" });
    const bod = await account(t, "techbod@example.com", { name: "Tekno BoD" });
    const self = await account(t, "techself@example.com", { name: "Tekno Sendiri" });
    const media = await account(t, "media@example.com", { name: "Media Core" });
    await admin.mutation(setMemberType, { ownerId: core.id, memberType: "core", division: "Technical" });
    await owner.mutation(setMemberType, { ownerId: bod.id, memberType: "bod", division: "Technical" });
    await owner.mutation(setMemberType, { ownerId: media.id, memberType: "core", division: "Media & Creative" });
    // A tag the member chose before tags were staff-assigned (#156) counts for nothing until staff confirm it.
    await t.run(async (ctx) => {
      await ctx.update(memberProfiles).set({ memberType: "core", division: "Technical" }).where(eq(memberProfiles.ownerId, self.id));
    });
    const id = await member.mutation(support.submit, { values: values() });

    for (const caller of [core, bod]) {
      expect((await caller.query(support.queue, everything)).rows).toHaveLength(1);
      expect(await caller.query(viewer, {})).toMatchObject({ permissions: expect.arrayContaining(["techSupport.handle"]) });
    }
    await core.mutation(support.handle, { id, status: "matched", mentorName: "Dika", note: "" });
    expect((await core.query(support.queue, everything)).rows[0]).toMatchObject({ status: "matched", handledBy: "Tekno Core" });
    for (const caller of [self, media, member]) {
      await expect(caller.query(support.queue, everything)).rejects.toThrow(/“Kelola antrean Tech Support”/);
      await expect(caller.mutation(support.handle, { id, status: "closed", mentorName: "Dika", note: "" })).rejects.toThrow(/“Kelola antrean Tech Support”/);
      expect(await caller.query(viewer, {})).toMatchObject({ permissions: expect.not.arrayContaining(["techSupport.handle"]) });
    }
    // Owners see the Technical members handling it by tag with no role given by hand, and nothing was logged as a grant.
    const row = async (ownerId: string) => {
      const found = await owner.query(memberPage, { ownerId });
      return { roles: found!.roles, handles: found!.permissions.includes("techSupport.handle") };
    };
    expect(await row(core.id)).toEqual({ roles: [], handles: true });
    expect(await row(self.id)).toEqual({ roles: [], handles: false });
    expect(await t.run((ctx) => ctx.select().from(accessLog))).not.toContainEqual(expect.objectContaining({ targetId: core.id, change: "techSupportHandler" }));

    // Leaving Technical ends it, and coming back brings it back.
    await admin.mutation(setMemberType, { ownerId: core.id, memberType: "core", division: "Community & External" });
    await expect(core.query(support.queue, everything)).rejects.toThrow(/“Kelola antrean Tech Support”/);
    expect(await row(core.id)).toEqual({ roles: [], handles: false });
    await admin.mutation(setMemberType, { ownerId: core.id, memberType: "core", division: "Technical" });
    expect((await core.query(support.queue, everything)).rows).toHaveLength(1);
    // So does deactivation, until the account is active again.
    await admin.mutation(setActive, { ownerId: core.id, active: false });
    await expect(core.query(support.queue, everything)).rejects.toThrow(/dinonaktifkan/);
    expect(await core.query(viewer, {})).toMatchObject({ permissions: expect.not.arrayContaining(["techSupport.handle"]) });
    expect(await row(core.id)).toEqual({ roles: [], handles: false });
    await admin.mutation(setActive, { ownerId: core.id, active: true });
    expect(await core.query(viewer, {})).toMatchObject({ permissions: expect.arrayContaining(["techSupport.handle"]) });

    // An owner's grant still works on its own, and outlasts the tag: moved out of Technical, a granted member keeps the queue.
    await giveRole(t, owner, bod.id, "techSupportHandler");
    await owner.mutation(setMemberType, { ownerId: bod.id, memberType: "bod", division: "" });
    expect((await bod.query(support.queue, everything)).rows).toHaveLength(1);
    expect(await row(bod.id)).toEqual({ roles: ["Pengelola Tech Support"], handles: true });
  });

  it("moves a request through its statuses, needs a mentor to match, and keeps the first match time", async () => {
    try {
      const { handler, member } = await world();
      const id = await member.mutation(support.submit, { values: values() });
      await expect(handler.mutation(support.handle, { id, status: "inProgress", mentorName: "Dika", note: "" })).rejects.toThrow(/tidak bisa langsung/);
      await expect(handler.mutation(support.handle, { id, status: "matched", mentorName: " ", note: "" })).rejects.toThrow(/nama mentor/);
      await expect(handler.mutation(support.handle, { id, status: "matched", mentorName: "Dika", note: "x".repeat(501) })).rejects.toThrow(/Catatan maksimal/);

      await handler.mutation(support.handle, { id, status: "matched", mentorName: " Dika  Aprilio Wibowo ", note: "Dihubungi lewat WhatsApp." });
      const matched = (await handler.query(support.queue, everything)).rows[0];
      expect(matched).toMatchObject({ status: "matched", mentorName: "Dika Aprilio Wibowo", note: "Dihubungi lewat WhatsApp.", handledBy: "Sari Comex", closedAt: null });
      expect((await member.query(support.mine, ownRequests)).rows[0]).toMatchObject({ status: "matched", mentorName: "Dika Aprilio Wibowo" });

      setSystemTime(Date.now() + 2 * hour); // sessions last a day
      await handler.mutation(support.handle, { id, status: "inProgress", mentorName: "Dika Aprilio Wibowo", note: "" });
      await handler.mutation(support.handle, { id, status: "closed", mentorName: "Dika Aprilio Wibowo", note: "Selesai mock judging." });
      const closed = (await handler.query(support.queue, everything)).rows[0];
      expect(closed).toMatchObject({ status: "closed", matchedAt: matched.matchedAt });
      expect(closed.closedAt).toBeGreaterThan(matched.matchedAt!);
      await expect(handler.mutation(support.handle, { id, status: "matched", mentorName: "Dika", note: "" })).rejects.toThrow(/tidak bisa langsung/);
      await handler.mutation(support.handle, { id, status: "inProgress", mentorName: "Dika Aprilio Wibowo", note: "" });
      expect((await handler.query(support.queue, everything)).rows[0]).toMatchObject({ status: "inProgress", closedAt: null, matchedAt: matched.matchedAt });
    } finally { setSystemTime(); }
  });

  it("counts requests facilitated and distinct teams supported for the queue", async () => {
    const { owner, handler, member, other } = await world();
    const solo = await member.mutation(support.submit, { values: values({ participation: "solo" }) });
    const team = await member.mutation(support.submit, { values: values() });
    // A teammate asks for the same team and competition, with different spacing and case.
    const teammate = await other.mutation(support.submit, { values: values({ teamName: " tim  dino " }) });
    const otherTeam = await other.mutation(support.submit, { values: values({ teamName: "Tim Lain" }) });
    const declined = await owner.mutation(support.submit, { values: values({ teamName: "Tim Batal" }) });
    for (const id of [solo, team, teammate]) await handler.mutation(support.handle, { id, status: "matched", mentorName: "Maghfira", note: "" });
    await handler.mutation(support.handle, { id: team, status: "inProgress", mentorName: "Maghfira", note: "" });
    await handler.mutation(support.handle, { id: teammate, status: "closed", mentorName: "Maghfira", note: "" });
    await handler.mutation(support.handle, { id: declined, status: "closed", mentorName: "", note: "Di luar cakupan." });

    const { kpis } = await handler.query(support.queue, everything);
    expect(kpis).toEqual({ facilitated: 3, teams: 1, byStatus: { new: 1, matched: 1, inProgress: 1, closed: 2 } });
    await handler.mutation(support.handle, { id: otherTeam, status: "matched", mentorName: "Badzlan", note: "" });
    expect((await handler.query(support.queue, everything)).kpis).toMatchObject({ facilitated: 4, teams: 2 });
  });

  it("serves the queue a page at a time by tab, with each tab's count, searching competitions, teams, mentors and names (#685)", async () => {
    const { t, handler, member, other } = await world();
    const gemastik = await member.mutation(support.submit, { values: values() });
    const hology = await member.mutation(support.submit, { values: values({ competition: "Hology", participation: "solo" }) });
    const compfest = await other.mutation(support.submit, { values: values({ competition: "Compfest", teamName: "Byte Squad" }) });
    const arkavidia = await other.mutation(support.submit, { values: values({ competition: "Arkavidia", teamName: "Tim Lain" }) });
    // One hour apart, oldest first, so the order is the submission's and not the clock's.
    await t.run(async (ctx) => { for (const [index, id] of [gemastik, hology, compfest, arkavidia].entries()) await ctx.update(requests).set({ submittedAt: 1_800_000_000_000 + index * hour }).where(eq(requests.id, id)); });
    await handler.mutation(support.handle, { id: hology, status: "matched", mentorName: "Maghfira Aulia", note: "" });
    await handler.mutation(support.handle, { id: compfest, status: "closed", mentorName: "", note: "" });
    const queue = (args: Partial<{ search: string; status: "open" | "all" | "new" | "matched" | "inProgress" | "closed"; page: number; pageSize: number }>) =>
      handler.query(support.queue, { ...everything, ...args });
    const names = (result: { rows: { competition: string }[] }) => result.rows.map((row) => row.competition);

    const open = await queue({ status: "open" });
    expect(names(open)).toEqual(["Arkavidia", "Hology", "Gemastik 2026"]);
    expect(open.counts).toEqual({ open: 3, all: 4, new: 2, matched: 1, inProgress: 0, closed: 1 });
    expect(open.waiting).toEqual([1_800_000_000_000 + 3 * hour, 1_800_000_000_000]);
    expect(names(await queue({ status: "closed" }))).toEqual(["Compfest"]);
    // Two a page: the second holds the oldest, and a page past the end comes back as the last.
    expect(await queue({ status: "open", page: 2, pageSize: 2 })).toMatchObject({ rows: [{ competition: "Gemastik 2026" }], total: 3, page: 2, pageCount: 2 });
    expect(await queue({ status: "open", page: 9, pageSize: 2 })).toMatchObject({ page: 2 });

    // A team, a mentor, a competition, then a member's name through the profiles' search index.
    const byte = await queue({ search: "byte" });
    expect(names(byte)).toEqual(["Compfest"]);
    expect(byte.counts).toMatchObject({ all: 1, open: 0, closed: 1 });
    expect(names(await queue({ search: "maghfira" }))).toEqual(["Hology"]);
    expect(names(await queue({ search: "gemastik" }))).toEqual(["Gemastik 2026"]);
    expect(names(await queue({ search: "Bima" }))).toEqual(["Arkavidia", "Compfest"]);
    // The program's counts cover every request, whatever the search.
    expect(byte.kpis.byStatus).toEqual({ new: 2, matched: 1, inProgress: 0, closed: 1 });
  });

  it("deletes a member's requests, with their contact, with their account", async () => {
    const { t, owner, member } = await world();
    await member.mutation(support.submit, { values: values({ discord: "rania.dev" }) });
    expect(await owner.mutation(deleteAccount, { ownerId: member.id, confirmName: "Rania Member" })).toMatchObject({ techSupportRequests: 1 });
    expect(await t.run((ctx) => ctx.select().from(requests).orderBy(requests.creationTime))).toEqual([]);
  });
});

describe("a member's own requests a page at a time (#787)", () => {
  it("pages the requests newest first, with the open count and the newest contact from all of them, to the member alone", async () => {
    const { t, member, other } = await world();
    const first = await member.mutation(support.submit, { values: values() });
    await t.run(async (ctx) => {
      const [base] = await ctx.select().from(requests).where(eq(requests.id, first));
      await ctx.update(requests).set({ status: "closed", whatsapp: "+6285700000001", discord: null }).where(eq(requests.id, first));
      // 30 more, the newest last; only the 5th carries a contact, and the newest two are still running.
      for (let index = 1; index <= 30; index++) {
        await ctx.insert(requests).values({
          ...base, id: undefined, creationTime: undefined, competition: `Lomba ${index}`, submittedAt: base.submittedAt + index, status: index > 28 ? "new" : "closed",
          whatsapp: index === 5 ? "+6281234567890" : undefined, discord: index === 5 ? "rania.dev" : undefined,
        });
      }
    });
    const read = (page: number, pageSize = 10) => member.query(support.mine, { page, pageSize });
    const top = await read(1);
    expect(top).toMatchObject({ total: 31, page: 1, pageCount: 4, open: 2, contact: { whatsapp: "+6281234567890", discord: "rania.dev" } });
    expect(top.rows.slice(0, 2).map((row) => [row.competition, row.status])).toEqual([["Lomba 30", "new"], ["Lomba 29", "new"]]);
    expect(top.rows[0]).not.toHaveProperty("whatsapp");
    const last = await read(7);
    expect(last).toMatchObject({ page: 4, pageCount: 4 });
    expect(last.rows.map((row) => row.competition)).toEqual(["Gemastik 2026"]);
    expect((await read(1, 500)).pageSize).toBe(100);
    expect(await other.query(support.mine, ownRequests)).toMatchObject({ rows: [], total: 0, open: 0, contact: null });
    await expect(t.query(support.mine, ownRequests)).rejects.toThrow();
  });
});

it("admits one of two concurrent submissions for the final slot and publishes only committed writes", async () => {
  const { t, member, handler } = await world();
  const send = () => member.mutation(support.submit, { values: values() });
  await send();
  await send();
  const notices: string[] = [];
  const listener = await t.database.db.$client.listen("live", (body) => { notices.push(body); });
  try {
    const results = await Promise.allSettled([send(), send()]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const { rows, open } = await member.query(support.mine, ownRequests);
    expect(open).toBe(3);
    await handler.mutation(support.handle, { id: rows[0].id, status: "closed", mentorName: "", note: "Selesai" });
    for (let i = 0; i < 100 && notices.length < 2; i++) await Bun.sleep(10);
    const expected = { topic: "staff:support", queries: ["techSupport.queue"] };
    expect(notices.map((body) => JSON.parse(body))).toEqual([expected, expected]);
  } finally {
    await listener.unlisten();
  }
});
