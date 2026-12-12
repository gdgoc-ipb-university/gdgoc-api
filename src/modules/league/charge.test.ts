import { describe, it, expect, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { chargeFor, claimTimeoutMs, paymentReferencePattern, qrisLifetimeMs, testAmount } from "../../../packages/shared/src/lib/league-payment";
import { leagueSeason } from "../../../packages/shared/src/lib/league-team";
import { testConfig } from "../../../test/config";
import { leaguePayments, leagueTeams } from "../../db/schema";
import { pay, current, store } from "./charge";
import { paymentTests, runDue, wave, regularPrice, refused } from "./charge.testing";
import { qris } from "./gateway.testing";
import { mine } from "./mine";
import { clock } from "./payments";
import { maintenance } from "./teams";
import { at } from "./teams.testing";

const { world } = paymentTests();

describe("paying a team's registration", () => {
  it("claims an attempt, then asks Ngonlenin for a QRIS payment with only what it needs, and shows the captain the QR", async () => {
    const { t, ngonlenin, captain, member, attempts } = await world();
    const id = await captain.mutation(pay, { method: "qris" });
    expect(await attempts()).toMatchObject([{ id: id, status: "claimed", method: "qris", amount: qris.total, price: 150000, fee: qris.fee, wave: "regular", startedBy: captain.id }]);
    expect(await captain.query(current, {})).toMatchObject({ status: "claimed", qrCode: null });
    await runDue(t);

    const [row] = await attempts();
    expect(row.reference).toMatch(paymentReferencePattern);
    // Ngonlenin is asked for the total, the registration fee and the service fee, and keeps its gateway fee default.
    expect(ngonlenin.creates).toEqual([{
      amount: qris.total, method: "qris", customerName: "Nama kapten", customerEmail: "kapten@example.com", externalId: row.reference,
      returnUrl: "https://league.example.com/daftar", gatewayFeePaidByMerchant: true,
    }]);
    // Ngonlenin sends no expiry for QRIS: the code lives 5 minutes from its answer (#675, #834).
    expect(row).toMatchObject({ status: "pending", paymentTransactionId: "0193a1b2-0000-7000-8000-000000000001", expiresAt: Date.now() + qrisLifetimeMs });
    expect(await captain.query(current, {})).toMatchObject({ status: "pending", method: "qris", amount: qris.total, price: 150000, fee: qris.fee, reference: row.reference, qrCode: row.qrCode });
    // Teammates see that the captain pays, never the QR.
    expect(await member.query(current, {})).toBeNull();
    await expect(member.mutation(pay, { method: "qris" })).rejects.toMatchObject(refused("FORBIDDEN"));
  });

  it("pays by virtual account at a bank the gateway has, and refuses one it lacks", async () => {
    const { t, ngonlenin, captain, attempts } = await world();
    await expect(captain.mutation(pay, { method: "va" })).rejects.toMatchObject(refused("VALIDATION"));
    await expect(captain.mutation(pay, { method: "va", bank: "bjb" })).rejects.toMatchObject(refused("VALIDATION"));
    await expect(captain.mutation(pay, { method: "qris", bank: "bca" })).rejects.toMatchObject(refused("VALIDATION"));
    await captain.mutation(pay, { method: "va", bank: "bca" });
    await runDue(t);
    const va = chargeFor(150000, "va");
    expect(ngonlenin.creates[0]).toMatchObject({ method: "va", bank: "bca", amount: va.total });
    expect(await attempts()).toMatchObject([{ status: "pending", method: "va", bank: "bca", vaNumber: "8808100000000000", amount: va.total, price: 150000, fee: va.fee }]);
  });

  it("refuses to pay while LEAGUE_MAINTENANCE pauses payment, until LEAGUE_MAINTENANCE_UNTIL", async () => {
    const { captain, attempts } = await world({ LEAGUE_MAINTENANCE: "payment", LEAGUE_MAINTENANCE_UNTIL: "2026-12-10T11:00:00+07:00" });
    await expect(captain.mutation(pay, { method: "qris" })).rejects.toMatchObject({ code: "MAINTENANCE", message: expect.stringMatching(/^Pembayaran Tech League sedang dalam pemeliharaan sampai .*11\.00 WIB/) });
    expect(await attempts()).toEqual([]);
    expect(await captain.query(maintenance, {})).toEqual({ parts: ["payment"], from: null, until: Date.parse("2026-12-10T11:00:00+07:00"), kind: "pemeliharaan" });
    at("2026-12-10T11:00:00+07:00");
    await captain.mutation(pay, { method: "qris" });
    expect(await attempts()).toHaveLength(1);
  });

  it("pauses payment only from LEAGUE_MAINTENANCE_FROM, in the wording LEAGUE_MAINTENANCE_KIND chooses (#826)", async () => {
    const from = Date.parse("2026-12-10T11:00:00+07:00");
    const { captain, attempts } = await world({ LEAGUE_MAINTENANCE: "payment", LEAGUE_MAINTENANCE_FROM: new Date(from).toISOString().replace(".000Z", "Z"), LEAGUE_MAINTENANCE_KIND: "jeda" });
    expect(await captain.query(maintenance, {})).toEqual({ parts: ["payment"], from, until: null, kind: "jeda" });
    setSystemTime(from);
    await expect(captain.mutation(pay, { method: "qris" })).rejects.toMatchObject({ code: "MAINTENANCE", message: "Pembayaran Tech League sedang dijeda. Coba lagi nanti." });
    expect(await attempts()).toEqual([]);
    setSystemTime(from - 1);
    await captain.mutation(pay, { method: "qris" });
    expect(await attempts()).toHaveLength(1);
  });

  it("makes one payment for a double tap", async () => {
    const { t, ngonlenin, captain, attempts } = await world();
    const [first, second] = [await captain.mutation(pay, { method: "qris" }), await captain.mutation(pay, { method: "qris" })];
    expect(second).toBe(first);
    await runDue(t);
    // A tap once the QR is there returns the same payment, QR and all.
    expect(await captain.mutation(pay, { method: "qris" })).toBe(first);
    await runDue(t);
    expect(ngonlenin.creates).toHaveLength(1);
    expect(await attempts()).toHaveLength(1);
  });

  it("makes one payment for two devices at once, whatever method the second picks", async () => {
    const { t, ngonlenin, captain, attempts } = await world();
    const ids = await Promise.all([captain.mutation(pay, { method: "qris" }), captain.mutation(pay, { method: "va", bank: "bni" })]);
    expect(ids[1]).toBe(ids[0]);
    await runDue(t);
    expect(ngonlenin.creates).toHaveLength(1);
    expect(await attempts()).toMatchObject([{ id: ids[0], status: "pending" }]);
  });

  it("makes a new payment once the last one expired, leaving one live payment", async () => {
    const { t, ngonlenin, captain, attempts } = await world();
    const first = await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    setSystemTime(Date.now() + qrisLifetimeMs - 1000);
    expect(await captain.mutation(pay, { method: "va", bank: "bri" })).toBe(first);
    setSystemTime(Date.now() + 1000);
    const second = await captain.mutation(pay, { method: "va", bank: "bri" });
    expect(second).not.toBe(first);
    await runDue(t);
    expect(ngonlenin.creates).toHaveLength(2);
    const rows = await attempts();
    expect(rows.filter((row) => row.status === "claimed" || (row.status === "pending" && row.expiresAt! > Date.now()))).toHaveLength(1);
    expect(await captain.query(current, {})).toMatchObject({ id: second, method: "va", bank: "bri", status: "pending" });
  });

  it("tells the payment step the server's time, the clock pay judges a live code by (#807)", async () => {
    const { t, captain, attempts } = await world();
    // Anyone may ask: it says only the time.
    expect(await t.mutation(clock, {})).toBe(Date.now());
    const first = await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    const expiresAt = (await attempts())[0].expiresAt!;
    // Each call reads the clock again, never a cached answer. Until the code's expiry by that clock, pay hands it back.
    setSystemTime(expiresAt - 1);
    expect(await captain.mutation(clock, {})).toBe(expiresAt - 1);
    expect(await captain.mutation(pay, { method: "qris" })).toBe(first);
    setSystemTime(expiresAt);
    expect(await captain.mutation(clock, {})).toBe(expiresAt);
    expect(await captain.mutation(pay, { method: "qris" })).not.toBe(first);
  });

  it("releases the claim when Ngonlenin fails, so the captain can try again at once", async () => {
    const { t, ngonlenin, captain, attempts } = await world();
    ngonlenin.fail = () => Response.json({ code: "INTERNAL_ERROR", message: "AsteriPay checkout ditolak: Invalid parameters" }, { status: 500 });
    const first = await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    expect(await attempts()).toMatchObject([{ id: first, status: "failed", error: "AsteriPay checkout ditolak: Invalid parameters (HTTP 500)" }]);
    expect(await captain.query(current, {})).toMatchObject({ status: "failed" });
    expect(await captain.query(current, {})).not.toHaveProperty("error");

    ngonlenin.fail = null;
    const second = await captain.mutation(pay, { method: "qris" });
    expect(second).not.toBe(first);
    await runDue(t);
    expect(await captain.query(current, {})).toMatchObject({ id: second, status: "pending" });
  });

  it("holds a claim with no answer for two minutes, then lets the captain retry", async () => {
    const { captain, attempts } = await world();
    // The action never runs, as when it died midway.
    const first = await captain.mutation(pay, { method: "qris" });
    setSystemTime(Date.now() + claimTimeoutMs - 1);
    expect(await captain.mutation(pay, { method: "qris" })).toBe(first);
    setSystemTime(Date.now() + 1);
    const second = await captain.mutation(pay, { method: "qris" });
    expect(second).not.toBe(first);
    expect((await attempts()).map((row) => [row.id, row.status])).toEqual([[first, "failed"], [second, "claimed"]]);
    expect((await attempts())[0].error).toMatch(/tidak diketahui/);
  });

  it("keeps a late answer on a claim that timed out, so a payment on it is still found", async () => {
    const { t, captain, attempts } = await world();
    const first = await captain.mutation(pay, { method: "qris" });
    setSystemTime(Date.now() + claimTimeoutMs);
    await captain.mutation(pay, { method: "qris" });
    // The first call's answer arrives after the second claim replaced it.
    await t.mutation(store, { paymentId: first, paymentTransactionId: "tx-late", qrCode: "000201", vaNumber: null, paymentUrl: null, expiresAt: null });
    expect((await attempts()).find((row) => row.id === first)).toMatchObject({ status: "failed", paymentTransactionId: "tx-late" });
  });

  it("opens only with a key, from the day payment opens, for a registered team with a price", async () => {
    const { t, captain, teamId } = await world();
    const config = t.config.ngonlenin;
    t.config.ngonlenin = null;
    await expect(captain.mutation(pay, { method: "qris" })).rejects.toMatchObject(refused("CLOSED"));
    t.config.ngonlenin = config;
    const lock = (await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))!.registrationLock!;
    await t.run((db) => db.update(leagueTeams).set({ registrationLock: { ...lock, price: null } }).where(eq(leagueTeams.id, teamId)));
    wave.price = null;
    await expect(captain.mutation(pay, { method: "qris" })).rejects.toMatchObject(refused("NO_PRICE"));
    wave.price = 150000;
    // The deadline to pay passed: the lock lapsed, and Daftar comes first.
    setSystemTime(Date.now() + 4 * 86400000);
    await expect(captain.mutation(pay, { method: "qris" })).rejects.toMatchObject(refused("NOT_REGISTERED"));
    await t.run((db) => db.update(leagueTeams).set({ registrationLock: null }).where(eq(leagueTeams.id, teamId)));
    await expect(captain.mutation(pay, { method: "qris" })).rejects.toMatchObject(refused("NOT_REGISTERED"));
  });

  it("is closed before payment opens, even for a team registered early where the deployment opens teams early", async () => {
    at("2026-12-06T10:00:00+07:00");
    const { captain } = await world({ LEAGUE_TEAMS_OPEN: "true" });
    await expect(captain.mutation(pay, { method: "qris" })).rejects.toMatchObject(refused("CLOSED"));
  });

  it("charges a lock's null price at its wave's price once set", async () => {
    wave.price = null;
    const { t, ngonlenin, captain, teamId } = await world();
    expect((await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))!.registrationLock).toMatchObject({ wave: "regular", price: null });
    wave.price = regularPrice;
    expect(await captain.query(mine, {})).toMatchObject({ team: { lock: { wave: "regular", price: null } } });
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    expect(ngonlenin.creates[0]).toMatchObject({ amount: chargeFor(regularPrice!, "qris").total });
    expect(await t.run((db) => db.select().from(leaguePayments))).toMatchObject([{ amount: chargeFor(regularPrice!, "qris").total, price: regularPrice, wave: "regular" }]);
  });

  it("opens early at the test amount only where LEAGUE_PAYMENT_TEST is true, as on staging", async () => {
    at("2026-12-04T10:00:00+07:00");
    const { t, ngonlenin, captain, member, teamId } = await world({ LEAGUE_TEAMS_OPEN: "true" });
    expect((await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))!.registrationLock).toMatchObject({ wave: "early", price: 69000 });
    for (const value of [undefined, "1", "false"]) {
      t.config.leaguePaymentTest = testConfig({ LEAGUE_PAYMENT_TEST: value ?? "" }).leaguePaymentTest;
      expect(await member.query(mine, {})).toMatchObject({ paymentTest: false });
      await expect(captain.mutation(pay, { method: "qris" })).rejects.toMatchObject(refused("CLOSED"));
    }
    t.config.leaguePaymentTest = true;
    expect(await member.query(mine, {})).toMatchObject({ paymentTest: true });
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    expect(ngonlenin.creates).toMatchObject([{ amount: chargeFor(testAmount, "qris").total }]);
  });

  it("charges the test amount and the service fee on top, never the wave's real price, while LEAGUE_PAYMENT_TEST is on", async () => {
    wave.price = regularPrice;
    const { t, ngonlenin, captain, teamId, attempts } = await world({ LEAGUE_PAYMENT_TEST: "true" });
    expect((await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)).then(([row]) => row)))!.registrationLock).toMatchObject({ wave: "regular", price: regularPrice });
    await captain.mutation(pay, { method: "qris" });
    await runDue(t);
    expect(ngonlenin.creates).toMatchObject([{ amount: 1033 }]);
    // The attempt holds the test total, so it is what Ngonlenin's paid read is checked against.
    expect(await attempts()).toMatchObject([{ amount: 1033, price: testAmount, fee: 33, status: "pending" }]);
  });

  it("refuses a team that is already paid", async () => {
    const { t, captain, teamId } = await world();
    await t.run((db) => db.insert(leaguePayments).values({
      teamId: teamId as string, season: leagueSeason, reference: "TL23456789ABCDEFGHJK", status: "paid", method: "transfer", amount: 150000, wave: "regular",
      startedBy: "staff", createdAt: Date.now(), updatedAt: Date.now(), paidAt: Date.now(), confirmedVia: "staff", confirmedBy: "staff", reason: "Transfer BCA",
    }));
    await expect(captain.mutation(pay, { method: "qris" })).rejects.toMatchObject(refused("PAID"));
  });
});
