import { describe, expect, it } from "bun:test";
import type { Static } from "@sinclair/typebox";
import { eq } from "drizzle-orm";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import type { ApiTest as Test } from "../../../test/api";
import { leagueDocuments, leagueParticipants, leaguePayments, leagueTeamMembers, leagueTeams, leagueWithdrawals, accessLog } from "../../db/schema";
import { code } from "./files.testing";
import { account as createAccount, leagueTests } from "./teams.testing";
import { acceptMember, decide, reviewTeam, reviewTeams } from "./review";
import { decide as decideWithdrawal } from "./decisions";

const setup = leagueTests();
const minute = 60_000;

async function account(t: Test, email: string, { participant = true, member = false, level = "school" as "school" | "campus" } = {}) {
  const user = await createAccount(t, email, { participant, member });
  if (participant) await t.run((db) => db.update(leagueParticipants).set({ institutionKind: level }).where(eq(leagueParticipants.ownerId, user.id)));
  return user;
}

/** A team of `size` participants named after `tag`, each of the level in `levels` (a school student when not given), and `extra` on the team's row. */
async function team(t: Test, tag: string, { size = 2, track = "software" as "software" | "uiux" | "business", withdrawn = false, levels = [] as ("school" | "campus")[], extra = {} as Partial<typeof leagueTeams.$inferInsert> } = {}) {
  const people: Awaited<ReturnType<typeof account>>[] = [];
  for (let index = 0; index < size; index++) people.push(await account(t, `${tag}-${index}@example.com`, { level: levels[index] }));
  const now = Date.now();
  const teamId = await t.run(async (db) => {
    const [{ id }] = await db.insert(leagueTeams).values({
      season: leagueSeason, name: `Tim ${tag}`, track, code: `C${tag.toUpperCase().padEnd(5, "X")}`, inviteToken: `INV${tag.toUpperCase().padEnd(5, "X")}`,
      captainId: people[0].id, createdBy: people[0].id, createdAt: now, updatedAt: now, ...(withdrawn ? { withdrawnAt: now } : {}), ...extra,
    }).returning({ id: leagueTeams.id });
    for (const person of people) await db.insert(leagueTeamMembers).values({ teamId: id, season: leagueSeason, ownerId: person.id, joinedAt: now + people.indexOf(person) });
    return id;
  });
  return { teamId, people };
}

/** A stored document of one member, waiting unless `review` says otherwise, uploaded `at`. */
const stored = (t: Test, teamId: string, ownerId: string, kind: string, review: "waiting" | "accepted" | "again", at = Date.now(), reason?: string) =>
  t.run((db) => db.insert(leagueDocuments).values({
    teamId, season: leagueSeason, ownerId, kind, format: "jpg", key: `k/${ownerId}/${kind}`, name: `${kind}.jpg`, type: "image/jpeg", size: 2048,
    status: "stored", sha256: "0".repeat(64), review, ...(reason ? { reason } : {}), createdBy: ownerId, createdAt: at, checkedAt: at,
  }).returning({ id: leagueDocuments.id }).then(([row]) => row.id));

const list = { search: "", state: "all" as const, track: "all", page: 1, pageSize: 25 };

describe("documents reviewed per team", () => {
  it("checks self-review and member removal in the team's season, not the current roster", async () => {
    const t = await setup({ APPRECIATION_ADMIN_EMAILS: "staff@example.com,reviewer@example.com" });
    const { teamId, people: [removed, member] } = await team(t, "old");
    const captain = await createAccount(t, "reviewer@example.com");
    const staff = await account(t, "staff@example.com", { member: true });
    const documentId = await stored(t, teamId, member.id, "pelajar", "waiting");
    const season = "previous";
    const [{ withdrawalId }, removal] = await t.run(async (db) => {
      await db.update(leagueTeams).set({ season, captainId: captain.id }).where(eq(leagueTeams.id, teamId));
      await db.insert(leagueTeamMembers).values({ teamId, season, ownerId: captain.id, joinedAt: Date.now() });
      await db.update(leagueTeamMembers).set({ season }).where(eq(leagueTeamMembers.teamId, teamId));
      await db.update(leagueDocuments).set({ season }).where(eq(leagueDocuments.id, documentId));
      const statement = { teamId, season, name: "letter.pdf", size: 100, state: "waiting" as const, createdAt: Date.now() };
      return db.insert(leagueWithdrawals).values([
        { ...statement, ownerId: member.id, kind: "member", key: "letter.pdf" },
        { ...statement, ownerId: captain.id, targetId: removed.id, kind: "removal", key: "removal.pdf" },
      ]).returning({ withdrawalId: leagueWithdrawals.id });
    });
    const args = { teamId, ownerId: member.id };
    expect(await code(captain.mutation(decide, { documentId, decision: "accepted" }))).toBe("FORBIDDEN");
    expect(await code(captain.mutation(acceptMember, args))).toBe("FORBIDDEN");
    expect(await code(captain.mutation(decideWithdrawal, { withdrawalId, decision: "refused", reason: "No" }))).toBe("FORBIDDEN");
    expect(await staff.mutation(acceptMember, args)).toBe(1);
    await staff.mutation(decideWithdrawal, { withdrawalId, decision: "confirmed" });
    await staff.mutation(decideWithdrawal, { ...removal, decision: "confirmed" });
    expect(await t.run((db) => db.select().from(leagueTeamMembers))).toMatchObject([{ ownerId: captain.id }]);
    const [current] = await t.run((db) => db.select().from(leagueParticipants).where(eq(leagueParticipants.ownerId, removed.id)));
    expect(current.removal).toBeNull();
  });
  it("lists each team once, by where its documents stand, the longest wait first, and counts each state", async () => {
    const t = await setup();
    const owner = await account(t, "owner@example.com", { participant: false, member: true });
    const start = Date.now();
    const late = await team(t, "late");
    const early = await team(t, "early", { track: "uiux" });
    const asked = await team(t, "asked");
    const done = await team(t, "done");
    await team(t, "empty", { size: 3 }); // nothing uploaded yet
    const gone = await team(t, "gone", { withdrawn: true });
    await stored(t, late.teamId, late.people[0].id, "pelajar", "waiting", start + 30 * minute);
    await stored(t, early.teamId, early.people[1].id, "twibbon", "waiting", start + 10 * minute);
    await stored(t, early.teamId, early.people[0].id, "pelajar", "accepted", start);
    await stored(t, asked.teamId, asked.people[0].id, "instagram", "again", start, "Terpotong.");
    for (const person of done.people) for (const kind of ["pelajar", "instagram", "twibbon"]) await stored(t, done.teamId, person.id, kind, "accepted");
    await stored(t, gone.teamId, gone.people[0].id, "pelajar", "waiting", start);
    // A paid team: "Diterima" once every document is accepted too.
    await t.run((db) => db.insert(leaguePayments).values({ teamId: done.teamId, season: leagueSeason, reference: "TL-1", status: "paid", method: "qris", amount: 71000, wave: "early", startedBy: done.people[0].id, createdAt: start, updatedAt: start, paidAt: start }));

    const all = await owner.query(reviewTeams, list);
    expect(all.counts).toEqual({ waiting: 2, again: 1, missing: 1, accepted: 1, withdrawn: 1 });
    expect(all).toMatchObject({ all: 6, total: 6, page: 1, pageCount: 1 });
    // What waits longest first, then by name.
    expect(all.rows.map((row) => [row.name, row.state])).toEqual([
      ["Tim early", "waiting"], ["Tim late", "waiting"], ["Tim asked", "again"], ["Tim done", "accepted"], ["Tim empty", "missing"], ["Tim gone", "withdrawn"],
    ]);
    expect(all.rows.find((row) => row.name === "Tim early")).toMatchObject({ trackName: "UI/UX Design", members: 2, documents: { needed: 6, accepted: 1, waiting: 1, again: 0, missing: 4 }, waitingSince: start + 10 * minute, paid: false, accepted: false });
    expect(all.rows.find((row) => row.name === "Tim done")).toMatchObject({ paid: true, accepted: true, waitingSince: null });

    const waiting = await owner.query(reviewTeams, { ...list, state: "waiting" });
    expect(waiting.rows.map((row) => row.name)).toEqual(["Tim early", "Tim late"]);
    expect(waiting.total).toBe(2);
    expect((await owner.query(reviewTeams, { ...list, track: "uiux" })).rows.map((row) => row.name)).toEqual(["Tim early"]);
    // Pages, and a page past the end comes back as the last one.
    const second = await owner.query(reviewTeams, { ...list, page: 9, pageSize: 10 });
    expect(second).toMatchObject({ page: 1, pageCount: 1 });
    expect((await owner.query(reviewTeams, { ...list, pageSize: 10 })).rows).toHaveLength(6);
  });

  it("finds a team by its name, its code or a member's name", async () => {
    const t = await setup();
    const owner = await account(t, "owner@example.com", { participant: false, member: true });
    await team(t, "rimba");
    const kopi = await team(t, "kopi");
    const find = async (search: string) => (await owner.query(reviewTeams, { ...list, search })).rows.map((row) => row.name);
    expect(await find("RIMBA")).toEqual(["Tim rimba"]);
    expect(await find("ckopi")).toEqual(["Tim kopi"]);
    expect(await find("Nama kopi-1")).toEqual(["Tim kopi"]);
    expect(await find("tidak ada")).toEqual([]);
    expect(kopi.people).toHaveLength(2);
  });

  describe("filters (#786)", () => {
    /**
     * Five teams, one per registration state but two paid: alfa (paid, campus, a student card waiting), beta (Daftar
     * pressed, school, an Instagram proof asked again), cakra (deadline passed, mixed, a card accepted and an Instagram
     * proof waiting), dirga (not registered, campus, a removal request waiting, a card waiting) and elang (paid through
     * the import, school, every document accepted).
     */
    async function season(t: Test) {
      const start = Date.now();
      const lock = (payBy: number) => ({ registrationLock: { wave: "early" as const, price: 69000, payBy, lockedAt: start, lockedBy: "x", termsAcceptedAt: start } });
      const alfa = await team(t, "alfa", { levels: ["campus", "campus"], extra: lock(start + 3 * 86400000) });
      const beta = await team(t, "beta", { track: "uiux", extra: lock(start + 86400000) });
      const cakra = await team(t, "cakra", { levels: ["school", "campus"], extra: lock(start - 60_000) });
      const dirga = await team(t, "dirga", { track: "business", levels: ["campus", "campus"] });
      const elang = await team(t, "elang", { size: 3, extra: { registration: { paid: true, importedAt: start, importedBy: "x" } } });
      await t.run((db) => db.insert(leaguePayments).values({ teamId: alfa.teamId, season: leagueSeason, reference: "TL-A", status: "paid", method: "qris", amount: 71281, wave: "early", startedBy: alfa.people[0].id, createdAt: start, updatedAt: start, paidAt: start }));
      // An expired attempt does not make beta paid.
      await t.run((db) => db.insert(leaguePayments).values({ teamId: beta.teamId, season: leagueSeason, reference: "TL-B", status: "expired", method: "qris", amount: 71281, wave: "early", startedBy: beta.people[0].id, createdAt: start, updatedAt: start }));
      await t.run((db) => db.insert(leagueWithdrawals).values({ teamId: dirga.teamId, season: leagueSeason, ownerId: dirga.people[0].id, kind: "removal", targetId: dirga.people[1].id, key: "r", name: "keluar.pdf", size: 100, state: "waiting", createdAt: start, checkedAt: start }));
      // A request staff already decided is not waiting.
      await t.run((db) => db.insert(leagueWithdrawals).values({ teamId: alfa.teamId, season: leagueSeason, ownerId: alfa.people[1].id, kind: "member", key: "m", name: "keluar.pdf", size: 100, state: "refused", createdAt: start, checkedAt: start }));
      await stored(t, alfa.teamId, alfa.people[0].id, "pelajar", "waiting", start + 5 * minute);
      await stored(t, alfa.teamId, alfa.people[1].id, "twibbon", "accepted", start);
      await stored(t, beta.teamId, beta.people[0].id, "instagram", "again", start, "Terpotong.");
      await stored(t, cakra.teamId, cakra.people[0].id, "pelajar", "accepted", start);
      await stored(t, cakra.teamId, cakra.people[0].id, "instagram", "waiting", start + minute);
      await stored(t, dirga.teamId, dirga.people[1].id, "pelajar", "waiting", start + 3 * minute);
      for (const person of elang.people) for (const kind of ["pelajar", "instagram", "twibbon"]) await stored(t, elang.teamId, person.id, kind, "accepted");
      return start;
    }
    const names = async (owner: Awaited<ReturnType<typeof account>>, args: Partial<Static<typeof reviewTeams.args>>) =>
      (await owner.query(reviewTeams, { ...list, ...args })).rows.map((row) => row.name.replace("Tim ", ""));

    it("narrows to one document kind: the tabs, the numbers and the wait are that kind's", async () => {
      const t = await setup();
      const owner = await account(t, "owner@example.com", { participant: false, member: true });
      const start = await season(t);
      const cards = await owner.query(reviewTeams, { ...list, kind: "pelajar", state: "waiting" });
      // Dirga's card has waited longer than alfa's; cakra's Instagram proof waits, but its card is accepted.
      expect(cards.rows.map((row) => row.name)).toEqual(["Tim dirga", "Tim alfa"]);
      expect(cards.counts).toEqual({ waiting: 2, again: 0, missing: 2, accepted: 1, withdrawn: 0 });
      expect(cards.rows[1]).toMatchObject({ members: 2, documents: { needed: 2, accepted: 0, waiting: 1, again: 0, missing: 1 }, waitingSince: start + 5 * minute, state: "waiting" });
      expect(await names(owner, { kind: "instagram", state: "waiting" })).toEqual(["cakra"]);
      expect(await names(owner, { kind: "instagram", state: "again" })).toEqual(["beta"]);
      // Alfa's twibbon is accepted, the other member's is missing: not every document is in.
      expect(await names(owner, { kind: "twibbon", state: "accepted" })).toEqual(["elang"]);
      // Without a kind, cakra waits too and every member's three documents count.
      expect(await names(owner, { state: "waiting" })).toEqual(["cakra", "dirga", "alfa"]);
    });

    it("narrows by registration, level and waiting requests, each alone", async () => {
      const t = await setup();
      const owner = await account(t, "owner@example.com", { participant: false, member: true });
      await season(t);
      const every = { state: "all" as const };
      expect(await names(owner, { ...every, registration: "paid" })).toEqual(["alfa", "elang"]);
      expect(await names(owner, { ...every, registration: "pending" })).toEqual(["beta"]);
      expect(await names(owner, { ...every, registration: "lapsed" })).toEqual(["cakra"]);
      expect(await names(owner, { ...every, registration: "none" })).toEqual(["dirga"]);
      expect(await names(owner, { ...every, level: "school" })).toEqual(["beta", "elang"]);
      expect(await names(owner, { ...every, level: "campus" })).toEqual(["dirga", "alfa"]);
      expect(await names(owner, { ...every, level: "mixed" })).toEqual(["cakra"]);
      expect(await names(owner, { ...every, requests: "waiting" })).toEqual(["dirga"]);
      expect(await names(owner, { ...every, requests: "none" })).toEqual(["cakra", "alfa", "beta", "elang"]);

      const all = await owner.query(reviewTeams, list);
      expect(all.rows.map((row) => [row.name, row.registration, row.paid, row.requests, row.accepted])).toEqual([
        ["Tim cakra", "lapsed", false, false, false], ["Tim dirga", "none", false, true, false], ["Tim alfa", "paid", true, false, false],
        ["Tim beta", "pending", false, false, false], ["Tim elang", "paid", true, false, true],
      ]);
      // Each select's options counted with the other filters as they are; the levels only once participants are read.
      expect(all.options).toEqual({
        kind: { all: 5, pelajar: 5, instagram: 5, twibbon: 5 }, registration: { all: 5, pending: 1, lapsed: 1, paid: 2, none: 1 },
        level: null, track: { all: 5, software: 3, uiux: 1, business: 1 }, requests: { all: 5, waiting: 1, none: 4 },
      });
      expect((await owner.query(reviewTeams, { ...list, level: "school" })).options.level).toEqual({ all: 5, school: 2, campus: 2, mixed: 1 });
      expect((await owner.query(reviewTeams, { ...list, search: "tim" })).options.level).toEqual({ all: 5, school: 2, campus: 2, mixed: 1 });
    });

    it("combines every filter with the search, the tabs and their counts", async () => {
      const t = await setup();
      const owner = await account(t, "owner@example.com", { participant: false, member: true });
      await season(t);
      expect(await names(owner, { state: "waiting", requests: "none" })).toEqual(["cakra", "alfa"]);
      expect(await names(owner, { state: "waiting", track: "software", registration: "paid", level: "campus" })).toEqual(["alfa"]);
      expect(await names(owner, { state: "waiting", track: "software", registration: "paid", level: "school" })).toEqual([]);
      expect(await names(owner, { state: "waiting", kind: "instagram", level: "mixed", registration: "lapsed" })).toEqual(["cakra"]);
      expect(await names(owner, { state: "all", search: "Nama dirga-1", requests: "waiting", kind: "pelajar" })).toEqual(["dirga"]);
      expect(await names(owner, { state: "all", search: "Nama dirga-1", requests: "none" })).toEqual([]);

      const paid = await owner.query(reviewTeams, { ...list, state: "accepted", registration: "paid" });
      expect(paid.rows.map((row) => row.name)).toEqual(["Tim elang"]);
      expect(paid).toMatchObject({ counts: { waiting: 1, again: 0, missing: 0, accepted: 1, withdrawn: 0 }, all: 2, total: 1 });
      // The kind's counts follow the tab: student cards waiting, per registration state.
      const cards = await owner.query(reviewTeams, { ...list, kind: "pelajar", state: "waiting" });
      expect(cards.options.registration).toEqual({ all: 2, pending: 0, lapsed: 0, paid: 1, none: 1 });
      expect(cards.options.kind).toEqual({ all: 3, pelajar: 2, instagram: 1, twibbon: 0 });
    });

    it("pages the filtered teams on the server, and pulls a page past the end back", async () => {
      const t = await setup();
      const owner = await account(t, "owner@example.com", { participant: false, member: true });
      await season(t);
      for (let index = 0; index < 11; index++) await team(t, `x${index.toString().padStart(2, "0")}`, { levels: ["campus", "campus"] });
      const args = { ...list, state: "all" as const, registration: "none" as const, level: "campus" as const, pageSize: 10 };
      const first = await owner.query(reviewTeams, args);
      // Dirga waits; the others, with nothing waiting, follow by name.
      expect(first).toMatchObject({ total: 12, page: 1, pageCount: 2 });
      expect(first.rows.map((row) => row.name).slice(0, 3)).toEqual(["Tim dirga", "Tim x00", "Tim x01"]);
      const second = await owner.query(reviewTeams, { ...args, page: 2 });
      expect(second.rows.map((row) => row.name)).toEqual(["Tim x09", "Tim x10"]);
      expect(await owner.query(reviewTeams, { ...args, page: 9 })).toMatchObject({ page: 2, pageCount: 2 });
      expect(await owner.query(reviewTeams, { ...args, requests: "waiting" })).toMatchObject({ total: 1, page: 1, pageCount: 1 });
    });

    it("refuses anyone without league.documents.review, whatever the filters, and refuses a value it does not know", async () => {
      const t = await setup();
      const owner = await account(t, "owner@example.com", { participant: false, member: true });
      const member = await account(t, "biasa@example.com", { participant: false, member: true });
      await season(t);
      expect(await code(member.query(reviewTeams, { ...list, kind: "pelajar", registration: "paid", level: "school", requests: "none" }))).toBe("FORBIDDEN");
      await expect(owner.query(reviewTeams, { ...list, level: "smp" } as unknown as typeof list)).rejects.toThrow(/Invalid argument/);
    });
  });

  it("shows one team's members with their own documents, the team's papers, and the next team waiting", async () => {
    const t = await setup();
    const owner = await account(t, "owner@example.com", { participant: false, member: true });
    const start = Date.now();
    const first = await team(t, "satu", { size: 3 });
    const next = await team(t, "dua");
    const [captain, bima] = first.people;
    const card = await stored(t, first.teamId, bima.id, "pelajar", "again", start, "Buram.");
    await stored(t, first.teamId, captain.id, "twibbon", "waiting", start);
    await stored(t, next.teamId, next.people[0].id, "pelajar", "waiting", start + minute);
    await t.run((db) => db.insert(leagueWithdrawals).values({ teamId: first.teamId, season: leagueSeason, ownerId: bima.id, kind: "member", key: "w", name: "surat.pdf", size: 100, state: "waiting", createdAt: start, checkedAt: start }));
    // The captain asking to remove a member (#672) names that member.
    await t.run((db) => db.insert(leagueWithdrawals).values({ teamId: first.teamId, season: leagueSeason, ownerId: captain.id, kind: "removal", targetId: first.people[2].id, captainReason: "Tidak aktif.", key: "r", name: "keluar.pdf", size: 100, state: "waiting", createdAt: start, checkedAt: start }));

    const seen = (await owner.query(reviewTeam, { code: "csatux" }))!;
    expect(seen).toMatchObject({ name: "Tim satu", code: "CSATUX", trackName: "Software Development", own: false, paid: false, accepted: false, state: "waiting", next: "CDUAXX" });
    expect(seen.progress).toMatchObject({ needed: 9, waiting: 1, again: 1, missing: 7 });
    expect(seen.members.map((member) => [member.name, member.captain, member.memberPage])).toEqual([["Nama satu-0", true, false], ["Nama satu-1", false, false], ["Nama satu-2", false, false]]);
    expect(seen.members[1].documents).toEqual([
      { kind: "pelajar", label: "Bukti pelajar atau mahasiswa aktif", file: { id: card, name: "pelajar.jpg", size: 2048, format: "jpg", review: "again", reason: "Buram.", uploadedAt: start, reviewedAt: null, reviewedBy: null } },
      { kind: "instagram", label: "Bukti mengikuti Instagram @gdgoc.ipb", file: null },
      { kind: "twibbon", label: "Bukti unggahan twibbon", file: null },
    ]);
    expect(seen.papers).toEqual([
      { id: expect.any(String), kind: "member", state: "waiting", member: "Nama satu-1", target: null, askedAt: start, decidedAt: null, reason: null },
      { id: expect.any(String), kind: "removal", state: "waiting", member: "Nama satu-0", target: "Nama satu-2", askedAt: start, decidedAt: null, reason: null },
    ]);
    expect(await owner.query(reviewTeam, { code: "NOPE00" })).toBeNull();
    // The last team waiting has no next one.
    expect((await owner.query(reviewTeam, { code: "CDUAXX" }))!.next).toBe("CSATUX");
  });

  it("accepts one member's waiting documents at once, leaving one asked again, and logs each", async () => {
    const t = await setup();
    const owner = await account(t, "owner@example.com", { participant: false, member: true });
    const member = await account(t, "biasa@example.com", { participant: false, member: true });
    const { teamId, people } = await team(t, "terima", { size: 2 });
    const [captain, bima] = people;
    const first = await stored(t, teamId, bima.id, "pelajar", "waiting");
    const second = await stored(t, teamId, bima.id, "instagram", "waiting");
    const asked = await stored(t, teamId, bima.id, "twibbon", "again", Date.now(), "Buram.");
    const captains = await stored(t, teamId, captain.id, "pelajar", "waiting");
    expect(await code(member.mutation(acceptMember, { teamId, ownerId: bima.id }))).toBe("FORBIDDEN");
    expect(await owner.mutation(acceptMember, { teamId, ownerId: bima.id })).toBe(2);
    const review = async (id: string) => (await t.run((db) => db.select().from(leagueDocuments).where(eq(leagueDocuments.id, id)).then(([row]) => row)))!.review;
    expect([await review(first), await review(second), await review(asked), await review(captains)]).toEqual(["accepted", "accepted", "again", "waiting"]);
    expect((await t.run((db) => db.select().from(accessLog))).map((row) => [row.targetId, row.change, row.to])).toEqual([[bima.id, "leagueDocumentReview", "accepted"], [bima.id, "leagueDocumentReview", "accepted"]]);
    // Someone not in the team, and the reviewer's own team, are refused.
    expect(await code(owner.mutation(acceptMember, { teamId, ownerId: member.id }))).toBe("NOT_FOUND");
    await t.run((db) => db.insert(leagueTeamMembers).values({ teamId, season: leagueSeason, ownerId: owner.id, joinedAt: Date.now() }));
    expect(await code(owner.mutation(acceptMember, { teamId, ownerId: captain.id }))).toBe("FORBIDDEN");
  });

  it("is for reviewers only, and tells a reviewer which team is their own", async () => {
    const t = await setup();
    const owner = await account(t, "owner@example.com", { member: true });
    const member = await account(t, "biasa@example.com", { participant: false, member: true });
    const mine = await team(t, "milik");
    expect(await code(member.query(reviewTeams, list))).toBe("FORBIDDEN");
    expect(await code(member.query(reviewTeam, { code: "CMILIK" }))).toBe("FORBIDDEN");
    await t.run((db) => db.insert(leagueTeamMembers).values({ teamId: mine.teamId, season: leagueSeason, ownerId: owner.id, joinedAt: Date.now() }));
    const seen = (await owner.query(reviewTeam, { code: "CMILIK" }))!;
    expect(seen.own).toBe(true);
    expect(seen.members.find((row) => row.you)?.memberPage).toBe(true);
  });
});
