import type { Static } from "@sinclair/typebox";
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import type { Page } from "../../db/paginate";
import { cardTokenPattern } from "../../../packages/shared/src/lib/member-card";
import { noFilters } from "../../../packages/shared/src/lib/member-table";
import { type ApiTest, apiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { accessLog, cardCounters, memberCards, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { seedRoles } from "../access/seed";
import { issueFor, printCards, printSelection } from "./card-print";
import { ensure, mine, reissue, setRevoked } from "./cards";

// convex/cardPrint.test.ts: bulk card printing for staff (gdgoc-web#159). Tags and deactivation are written to the
// profile and an account deletion is done by hand, where Convex's tests called the dashboard (#8).

const owners = { APPRECIATION_ADMIN_EMAILS: "owner@example.com" };
let t: ApiTest;
const tests: ApiTest[] = [];
beforeEach(async () => {
  t = await apiTest(owners);
  tests.push(t);
  await t.mutation(seedRoles, {});
});
afterAll(() => Promise.all(tests.map((each) => each.database.drop())));

let joined = 0;
async function account(email: string, name: string, { onboarded = true, image = true } = {}) {
  const id = email.split("@")[0]!, at = new Date();
  await t.run(async (tx) => {
    await tx.insert(authUser).values({ id, email, name, emailVerified: true, image: image ? "https://lh3.googleusercontent.com/a/x=s96-c" : null, createdAt: at, updatedAt: at });
    await tx.insert(memberProfiles).values({
      ownerId: id, fullName: name, campus: "IPB University", studyProgram: "Ilmu Komputer", nextStep: 4, revision: 4, updatedAt: 1,
      memberType: "member", completedAt: onboarded ? ++joined : null,
    });
  });
  return Object.assign(t.withIdentity({ subject: id, email }), { id });
}
type Caller = Awaited<ReturnType<typeof account>>;
const patchProfile = (ownerId: string, fields: Partial<typeof memberProfiles.$inferInsert>) =>
  t.run((tx) => tx.update(memberProfiles).set(fields).where(eq(memberProfiles.ownerId, ownerId)));

async function world() {
  const owner = await account("owner@example.com", "Pemilik");
  const admin = await account("admin@example.com", "Admin");
  const rania = await account("rania@example.com", "Rania Putri");
  const bima = await account("bima@example.com", "Bima Sakti", { image: false });
  const citra = await account("citra@example.com", "Citra Lestari");
  await t.run(async (tx) => {
    const [role] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.system, "admin"));
    await tx.insert(roleAssignments).values({ ownerId: admin.id, roleId: role!.id, assignedBy: "test", assignedAt: 1 });
  });
  await patchProfile(rania.id, { memberType: "core", division: "Technical" });
  return { owner, admin, rania, bima, citra };
}

type Selection = Static<typeof printSelection.args>["selection"];
const everyone: Selection = { kind: "filters", search: "", filters: noFilters };
/** Every page of a selection, two profiles at a time, as the print page reads them. */
async function selection(caller: Caller, chosen: Selection = everyone) {
  const rows: { ownerId: string; name: string }[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page: Page<{ ownerId: string; name: string }> = await caller.query(printSelection, { selection: chosen, paginationOpts: { numItems: 2, cursor } });
    rows.push(...page.page);
    if (page.isDone) return rows;
    cursor = page.continueCursor;
  }
}
const byName = <T extends { name: string }>(rows: T[]) => [...rows].sort((a, b) => a.name.localeCompare(b.name));

describe("bulk card printing", () => {
  it("selects everyone matching the members table's filters and search, or a picked set, page by page and without tokens", async () => {
    const { owner, admin, rania, bima, citra } = await world();
    await rania.mutation(ensure, {});
    await owner.mutation(setRevoked, { ownerId: rania.id, revoked: true });
    await patchProfile(citra.id, { deactivatedAt: 1 });
    await patchProfile(bima.id, { photoStorageId: `photos/${bima.id}/face` });
    await account("fresh@example.com", "Belum Selesai", { onboarded: false });

    const all = byName(await selection(admin));
    expect(all.map((row) => row.name)).toEqual(["Admin", "Bima Sakti", "Citra Lestari", "Pemilik", "Rania Putri"]);
    expect(all.find((row) => row.ownerId === rania.id)).toMatchObject({ number: "2627-0001", blocked: true, active: true, photo: "google" });
    expect(all.find((row) => row.ownerId === bima.id)).toMatchObject({ number: null, blocked: false, active: true, photo: "uploaded" });
    expect(all.find((row) => row.ownerId === citra.id)).toMatchObject({ active: false, photo: "google" });
    expect(JSON.stringify(all)).not.toMatch(/token|example\.com/);

    const core = await selection(owner, { kind: "filters", search: "", filters: { ...noFilters, community: ["core"] } });
    expect(core.map((row) => row.name)).toEqual(["Rania Putri"]);
    const active = byName(await selection(owner, { kind: "filters", search: "", filters: { ...noFilters, community: ["member"], status: "active" } }));
    expect(active.map((row) => row.name)).toEqual(["Admin", "Bima Sakti", "Pemilik"]);
    const ownersOnly = await selection(owner, { kind: "filters", search: "", filters: { ...noFilters, roles: ["owner"] } });
    expect(ownersOnly.map((row) => row.name)).toEqual(["Pemilik"]);
    expect((await selection(owner, { kind: "filters", search: "bima", filters: noFilters })).map((row) => row.name)).toEqual(["Bima Sakti"]);
    const picked = byName(await selection(owner, { kind: "picked", ownerIds: [citra.id, bima.id, "unknown"] }));
    expect(picked.map((row) => row.name)).toEqual(["Bima Sakti", "Citra Lestari"]);
  });

  it("issues missing numbers in the order given, once, never reusing one, and skips blocked and inactive members", async () => {
    const { owner, admin, rania, bima, citra } = await world();
    await rania.mutation(ensure, {}); // 2627-0001
    await owner.mutation(setRevoked, { ownerId: rania.id, revoked: true });
    const gone = await account("gone@example.com", "Sudah Pergi");
    await gone.mutation(ensure, {}); // 2627-0002, then the account is deleted with its card
    await t.run(async (tx) => {
      await tx.delete(memberCards).where(eq(memberCards.ownerId, gone.id));
      await tx.delete(memberProfiles).where(eq(memberProfiles.ownerId, gone.id));
      await tx.delete(authUser).where(eq(authUser.id, gone.id));
    });
    const fresh = await account("fresh@example.com", "Belum Selesai", { onboarded: false });
    const last = await account("last@example.com", "Dewi Kartika");
    await last.mutation(ensure, {}); // 2627-0003, then made last year's
    await t.run((tx) => tx.update(memberCards).set({ period: "2025/26", number: "2526-0019" }).where(eq(memberCards.ownerId, last.id)));
    await patchProfile(citra.id, { deactivatedAt: 1 });
    const before = (await last.query(mine, {}))!.token;

    const list = [bima.id, rania.id, citra.id, fresh.id, last.id, admin.id, bima.id];
    const first = await admin.mutation(issueFor, { ownerIds: list });
    expect(first.issued).toEqual([{ ownerId: bima.id, number: "2627-0004" }, { ownerId: last.id, number: "2627-0005" }, { ownerId: admin.id, number: "2627-0006" }]);
    expect(first.skipped).toEqual([{ ownerId: rania.id, reason: "blocked" }, { ownerId: citra.id, reason: "inactive" }, { ownerId: fresh.id, reason: "missing" }]);
    // Issued exactly as when members open their card: a valid card of this year, with a new token for last year's.
    const renewed = (await last.query(mine, {}))!;
    expect(renewed).toMatchObject({ status: "valid", period: "2026/27", number: "2627-0005" });
    expect(renewed.token).not.toBe(before);
    expect((await bima.query(mine, {}))!.token).toMatch(cardTokenPattern);

    // Again: nothing new, and opening the card afterwards keeps the number.
    const again = await owner.mutation(issueFor, { ownerIds: list });
    expect(again.issued).toEqual([]);
    expect(again.skipped.filter((row) => row.reason === "current").map((row) => row.ownerId)).toEqual([bima.id, last.id, admin.id]);
    await bima.mutation(ensure, {});
    expect((await bima.query(mine, {}))!.number).toBe("2627-0004");
    const numbers = (await t.run((tx) => tx.select({ number: memberCards.number }).from(memberCards))).map(({ number }) => number);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(await t.run((tx) => tx.select({ period: cardCounters.period, issued: cardCounters.issued }).from(cardCounters))).toEqual([{ period: "2026/27", issued: 6 }]);

    const log = await t.run((tx) => tx.select({ actorId: accessLog.actorId, targetId: accessLog.targetId, from: accessLog.from, to: accessLog.to })
      .from(accessLog).where(eq(accessLog.change, "cardIssued")));
    expect(log).toHaveLength(3);
    expect(log).toEqual(expect.arrayContaining([
      { actorId: admin.id, targetId: bima.id, from: "none", to: "2627-0004" },
      { actorId: admin.id, targetId: last.id, from: "2526-0019", to: "2627-0005" },
      { actorId: admin.id, targetId: admin.id, from: "none", to: "2627-0006" },
    ]));
    await expect(owner.mutation(issueFor, { ownerIds: Array.from({ length: 51 }, (_, index) => `id-${index}`) })).rejects.toThrow(/Paling banyak 50/);
  });

  it("gives staff the whole card with its token for members with this year's card, at print time", async () => {
    const { admin, rania, bima, citra } = await world();
    await rania.mutation(ensure, {});
    await bima.mutation(ensure, {});
    await t.run((tx) => tx.update(memberCards).set({ period: "2025/26" }).where(eq(memberCards.ownerId, bima.id)));
    await rania.mutation(reissue, {});
    const cards = await admin.query(printCards, { ownerIds: [rania.id, bima.id, citra.id, rania.id] });
    const card = (await rania.query(mine, {}))!;
    expect(cards).toEqual([{ ...card, photoSource: "google" }]);
  });
});

describe("pages of the selection", () => {
  it("never skips or repeats a member, in a search or the full list, even when someone joins between pages", async () => {
    const { owner } = await world();
    for (const name of ["Rania Satu", "Rania Dua", "Rania Tiga", "Rania Empat"]) await account(`${name.split(" ")[1]!.toLowerCase()}@example.com`, name);
    const search: Selection = { kind: "filters", search: "rania", filters: noFilters };
    expect(byName(await selection(owner, search)).map((row) => row.name)).toEqual(["Rania Dua", "Rania Empat", "Rania Putri", "Rania Satu", "Rania Tiga"]);

    const first = await owner.query(printSelection, { selection: everyone, paginationOpts: { numItems: 3, cursor: null } });
    await account("late@example.com", "Datang Belakangan");
    const rest = await owner.query(printSelection, { selection: everyone, paginationOpts: { numItems: 100, cursor: first.continueCursor } });
    const names = [...first.page, ...rest.page].map((row) => row.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toHaveLength(10);
    expect(rest.isDone).toBe(true);
  });

  it("refuses a cursor it did not give", async () => {
    const { owner } = await world();
    await expect(owner.query(printSelection, { selection: everyone, paginationOpts: { numItems: 2, cursor: "not a cursor" } })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});
