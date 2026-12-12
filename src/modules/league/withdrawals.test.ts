import { describe, it, expect } from "bun:test";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import type { ApiTest as Test } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { leagueTeamMembers, leagueTeams, leaguePayments } from "../../db/schema";
import { jobHandlers } from "../../jobs/handlers";
import { account, type Account } from "./teams.testing";
import { fileTests, code, put } from "./files.testing";
import { leave } from "./manage";
import { withdrawalDownload } from "./downloads";
import { current, request, confirm, cancel } from "./withdrawals";

const { setup, store } = fileTests("2026-12-20T10:00:00+07:00");

async function settle(t: Test) {
  const config = testConfig({ ...store().env, LEAGUE_SUBMISSIONS_BUCKET: "league-submissions" });
  for (const data of await t.sent("leagueDocuments.purge")) {
    await jobHandlers["leagueDocuments.purge"]!({ db: t.database.db, config, signal: new AbortController().signal }, data);
  }
}

/** A team of a captain and two teammates: paid (so locked) unless `paid` is false. */
async function team(t: Test, { tag = "a", paid = true } = {}) {
  const people = [await account(t, `kapten-${tag}@example.com`), await account(t, `bima-${tag}@example.com`), await account(t, `citra-${tag}@example.com`)];
  const now = Date.now();
  const teamId = await t.run(async (db) => {
    const [{ id: id }] = await db.insert(leagueTeams).values({ season: leagueSeason, name: `Tim ${tag}`, track: "software", code: `K7M2Q9X${tag.toUpperCase()}`, inviteToken: `INVITE2${tag}`, captainId: people[0].id, createdBy: people[0].id, createdAt: now, updatedAt: now }).returning({ id: leagueTeams.id });
    for (const owner of people) await db.insert(leagueTeamMembers).values({ teamId: id, season: leagueSeason, ownerId: owner.id, joinedAt: now + people.indexOf(owner) });
    if (paid) await db.insert(leaguePayments).values({ teamId: id, season: leagueSeason, reference: `TL${tag}23456789ABCDEFGH`, status: "paid", method: "qris", amount: 79000, wave: "regular", startedBy: people[0].id, createdAt: now, updatedAt: now, paidAt: now });
    return id;
  });
  const [captain, bima, citra] = people;
  return { captain, bima, citra, teamId };
}
const pdf = (size = 4096) => { const bytes = new Uint8Array(size).fill(0x20); bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]); return bytes; };
const statement = (kind: "member" | "team", extra: object = {}) => ({ kind, name: "pernyataan.pdf", type: "application/pdf", size: 4096, ...extra });
/** One finished request by `who`. */
async function ask(who: Account, kind: "member" | "team", bytes = pdf()) {
  const { url, withdrawalId } = await who.action(request, statement(kind, { size: bytes.length }));
  await put(url, bytes);
  expect(await who.action(confirm, { withdrawalId })).toEqual({});
  return { url, withdrawalId: withdrawalId as string };
}
describe("Tech League withdrawals", () => {
  it("takes a member's signed statement under the team's code, and the request then waits for staff", async () => {
    const t = await setup();
    const { captain, bima, citra } = await team(t);
    const { url, withdrawalId } = await ask(bima, "member");
    expect(decodeURIComponent(new URL(url).pathname)).toMatch(/^\/league-submissions\/2026-27\/K7M2Q9XA\/pengunduran\/anggota\/[0-9a-f-]{36}\.pdf$/);
    // The one who asked sees the request and its file; teammates do not see a member's request.
    expect(await bima.query(current, {})).toMatchObject({ locked: true, captain: false, withdrawnAt: null, member: { _id: withdrawalId, state: "waiting", own: true, file: { name: "pernyataan.pdf", size: 4096 } }, team: null });
    expect(await citra.query(current, {})).toMatchObject({ member: null, team: null });
    expect(await captain.query(current, {})).toMatchObject({ captain: true, member: null });
    // Asking does not take the member out: that waits for staff.
    expect(await t.run((db) => db.select().from(leagueTeamMembers))).toHaveLength(3);
    // One waiting request at a time, and only its owner opens the statement.
    expect(await code(bima.action(request, statement("member")))).toBe("OPEN");
    expect(new URL(await bima.mutation(withdrawalDownload, { withdrawalId })).searchParams.get("X-Amz-Expires")).toBe("300");
    expect(await code(captain.mutation(withdrawalDownload, { withdrawalId }))).toBe("NOT_FOUND");
  });

  it("is for a locked team: the captain hands over first, only the captain withdraws the team, and an unregistered team just leaves", async () => {
    const t = await setup();
    const { captain, bima } = await team(t);
    expect(await code(captain.action(request, statement("member")))).toBe("CAPTAIN");
    expect(await code(bima.action(request, statement("team")))).toBe("FORBIDDEN");
    expect(await code(bima.mutation(leave, {}))).toBe("LOCKED");
    const loose = await team(t, { tag: "b", paid: false });
    expect(await loose.bima.query(current, {})).toMatchObject({ locked: false });
    expect(await code(loose.bima.action(request, statement("member")))).toBe("NOT_LOCKED");
    await loose.bima.mutation(leave, {});
    expect(await loose.bima.query(current, {})).toBeNull();
  });

  it("takes only a PDF up to 2 MB, by its bytes, and needs the bucket", async () => {
    const t = await setup();
    const { bima } = await team(t);
    expect(await code(bima.action(request, statement("member", { type: "image/png", name: "surat.png" })))).toBe("VALIDATION");
    expect(await code(bima.action(request, statement("member", { size: 2 * 1024 * 1024 + 1 })))).toBe("VALIDATION");
    // A picture renamed to .pdf is refused once the server reads it, and no request exists.
    const { url, withdrawalId } = await bima.action(request, statement("member"));
    const fake = new Uint8Array(4096).fill(0x20); fake.set([0x89, 0x50, 0x4e, 0x47]);
    await put(url, fake);
    expect((await bima.action(confirm, { withdrawalId })).error).toContain("bukan PDF");
    expect(await bima.query(current, {})).toMatchObject({ member: null });
    const off = await team(await setup({ LEAGUE_SUBMISSIONS_BUCKET: "" }));
    expect(await off.bima.query(current, {})).toMatchObject({ uploadsReady: false });
    expect(await code(off.bima.action(request, statement("member")))).toBe("UPLOADS_OFF");
  });

  it("lets the one who asked take a waiting request back, which deletes the statement", async () => {
    const t = await setup();
    const { captain, bima, citra } = await team(t);
    const { url, withdrawalId } = await ask(captain, "team");
    // Every member sees that the team asked to withdraw, and who asked; the file is the captain's.
    expect(await citra.query(current, {})).toMatchObject({ team: { state: "waiting", own: false, file: null, by: "Nama kapten-a" } });
    expect(await code(bima.mutation(cancel, { withdrawalId }))).toBe("NOT_FOUND");
    await captain.mutation(cancel, { withdrawalId });
    await settle(t);
    expect(store().objects.has(decodeURIComponent(new URL(url).pathname.slice("/league-submissions/".length)))).toBe(false);
    expect(await captain.query(current, {})).toMatchObject({ team: null });
    // Taken back, the captain may ask again.
    await ask(captain, "team");
    await settle(t);
  });

});
