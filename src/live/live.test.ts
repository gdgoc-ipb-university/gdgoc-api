import { afterAll, afterEach, beforeAll, expect, it } from "bun:test";
import { serializeSignedCookie } from "better-call";
import { eq, sql } from "drizzle-orm";
import { createLiveClient } from "../../packages/shared/live";
import { leagueSeason } from "../../packages/shared/src/lib/league-team";
import { account } from "../../test/accounts";
import { apiTest, type ApiTest } from "../../test/api";
import { testConfig } from "../../test/config";
import { createApp, type App } from "../app";
import { authSession } from "../db/schema/auth";
import { leagueParticipants, leagueTeamMembers, leagueTeams } from "../db/schema/league";
import { viewAs } from "../db/schema/members";
import { assignments, enrolments } from "../db/schema/programs";
import { mutation } from "../functions";
import { rename } from "../modules/league/manage";
import { boardIntervalMs, listenLive, notify } from "./notices";
import { canSubscribe } from "./topics";

let t: ApiTest;
let app: App;
let url: string;
const config = testConfig({ APPRECIATION_ADMIN_EMAILS: "owner@example.com", LEAGUE_URL: "http://localhost:4100" });
const sockets: WebSocket[] = [];
beforeAll(async () => {
  t = await apiTest({ APPRECIATION_ADMIN_EMAILS: "owner@example.com" });
  const db = t.database.db;
  app = createApp({ db, config });
  const stop = await listenLive(db, (topic, data) => app.server?.publish(topic, data));
  app.onStop(stop).listen({ hostname: "127.0.0.1", port: 0 });
  url = `ws://127.0.0.1:${app.server!.port}/live`;
  await account(t, "owner@example.com");
  await account(t, "ari@example.com");
});
afterEach(() => { for (const socket of sockets.splice(0)) socket.close(); });
afterAll(async () => { await app.stop(true); await t.database.drop(); });

const cookie = async (id: string) => (await serializeSignedCookie("better-auth.session_token", "t-" + id, config.betterAuthSecret)).split(";")[0]!;
// The DOM overload hides Bun's client headers, needed to send the test session cookie.
const Socket = WebSocket as typeof WebSocket & { new (url: string, options: Bun.WebSocketOptions): WebSocket };
async function connect(id: string, origin = config.siteUrl, target = url) {
  const socket = new Socket(target, { headers: { origin, cookie: id ? await cookie(id) : "" } });
  sockets.push(socket);
  const opened = Promise.withResolvers<void>();
  const messages: unknown[] = [];
  let next = Promise.withResolvers<unknown>();
  socket.onopen = () => opened.resolve();
  socket.onerror = () => opened.reject(new Error("Connection refused"));
  socket.onclose = () => opened.reject(new Error("Connection closed"));
  socket.onmessage = ({ data }) => {
    const item = JSON.parse(String(data));
    messages.push(item);
    next.resolve(item);
    next = Promise.withResolvers<unknown>();
  };
  await opened.promise;
  return {
    messages, receive: () => next.promise,
    subscribe(topic: string) {
      socket.send(JSON.stringify({ type: "subscribe", topic }));
      return next.promise;
    },
    unsubscribe(topic: string) { socket.send(JSON.stringify({ type: "unsubscribe", topic })); },
  };
}

it("rejects unsigned and cross-origin connections before upgrade", async () => {
  await expect(connect("")).rejects.toThrow();
  await expect(connect("ari", "https://elsewhere.example")).rejects.toThrow();
});

it("checks the current session again on an already open socket", async () => {
  const user = await account(t, "signout@example.com");
  const tab = await connect(user.id);
  expect(await tab.subscribe("board:challenge")).toMatchObject({ type: "subscribed" });
  await t.run((db) => db.delete(authSession).where(eq(authSession.userId, user.id)));
  expect(await tab.subscribe("board:run")).toMatchObject({ type: "refused" });
});

it("checks each team, member and staff subscription, including participants without onboarding", async () => {
  const entrant = await account(t, "participant@example.com", { onboarded: false });
  await t.run(async (db) => {
    await db.insert(leagueTeams).values({ id: "a", name: "A", season: leagueSeason, track: "software", code: "A", inviteToken: "invite", createdBy: entrant.id, createdAt: 1, updatedAt: 1 });
    await db.insert(leagueTeamMembers).values({ teamId: "a", season: leagueSeason, ownerId: entrant.id, joinedAt: 1 });
  });
  const participant = await connect(entrant.id, config.leagueUrl);
  expect(await participant.subscribe("team:a")).toMatchObject({ type: "subscribed" });
  expect(await participant.subscribe("board:run")).toMatchObject({ type: "refused" });
  const ari = await connect("ari");
  expect(await ari.subscribe("member:ari")).toMatchObject({ type: "subscribed" });
  expect(await ari.subscribe("member:owner")).toMatchObject({ type: "refused" });
  const owner = await connect("owner");
  for (const topic of ["team:a", "staff:documents", "staff:withdrawals", "staff:support"]) {
    expect(await ari.subscribe(topic)).toEqual({ type: "refused", topic });
    expect(await owner.subscribe(topic)).toEqual({ type: "subscribed", topic });
  }
  expect(await owner.subscribe("staff:unknown")).toEqual({ type: "refused" });
});

it("delivers a captain's committed rename to a signed league tab, not a rejection or rollback", async () => {
  const captain = await account(t, "captain@example.com", { onboarded: false });
  const ownerId = captain.id, teamId = "hujan", topic = `team:${teamId}`;
  await t.run(async (db) => {
    await db.insert(leagueParticipants).values({
      ownerId, season: leagueSeason, fullName: "Nama Kapten", institutionKind: "campus", campus: "IPB University",
      studyProgram: "Ilmu Komputer", completedAt: 1, updatedAt: 1,
    });
    await db.insert(leagueTeams).values({
      id: teamId, season: leagueSeason, name: "Tim Hujan", track: "software", code: "ABC234", inviteToken: "ABCD2345",
      captainId: ownerId, createdBy: ownerId, createdAt: 1, updatedAt: 1,
    });
    await db.insert(leagueTeamMembers).values({ ownerId, teamId, season: leagueSeason, joinedAt: 1 });
  });
  const tab = await connect(ownerId, config.leagueUrl);
  expect(await tab.subscribe(topic)).toEqual({ type: "subscribed", topic });
  const headers = { cookie: await cookie(ownerId), origin: config.leagueUrl!, "content-type": "application/json" };
  const url = `http://127.0.0.1:${app.server!.port}/league/rename`;
  const rollback = mutation({
    args: rename.args,
    handler: async (ctx, args) => {
      await rename.handler(ctx, args);
      throw new Error("rollback after rename");
    },
  });
  await expect(captain.mutation(rollback, { name: "Tim Sementara" })).rejects.toThrow("rollback after rename");
  const rejected = await fetch(url, { method: "POST", headers, body: JSON.stringify({ name: "" }) });
  expect(rejected.status).toBe(400);
  // A distinct committed notice fences both failed transactions without a timing assumption.
  const marker = tab.receive();
  await t.run((db) => notify(db, topic, ["league.teamsRegistered"]));
  expect(await marker).toEqual({ topic, queries: ["league.teamsRegistered"] });
  expect(tab.messages).toEqual([{ type: "subscribed", topic }, { topic, queries: ["league.teamsRegistered"] }]);
  const notice = tab.receive();
  const committed = await fetch(url, { method: "POST", headers, body: JSON.stringify({ name: "Tim Awan" }) });
  expect(committed.status).toBe(200);
  expect(await notice).toEqual({ topic, queries: ["league.mine"] });
});

it("checks flag task visibility, active enrolment and the selected cohort roles", async () => {
  const user = await account(t, "student@example.com");
  const base = { kind: "flag" as const, status: "published" as const, title: "Challenge", description: "", revision: 1, createdAt: 1, updatedAt: 1, createdBy: "owner" };
  await t.run(async (db) => {
    await db.insert(assignments).values([
      { ...base, id: "public", audience: ["member"] }, { ...base, id: "draft", status: "draft", audience: ["member"] }, { ...base, id: "committee", audience: ["core"] },
      { ...base, id: "task", cohortId: "batch", cohortRoles: ["dev"] }, { ...base, id: "other", cohortId: "batch", cohortRoles: ["pm"] },
    ]);
    await db.insert(enrolments).values({ ownerId: user.id, email: "student@example.com", name: "Student", role: "dev", cohortId: "batch", status: "active", importedAt: 1, importedBy: "owner" });
  });
  const can = (id: string) => user.query(canSubscribe, { topic: "challenge:" + id });
  for (const id of ["public", "task"]) expect(await can(id)).toBe(true);
  for (const id of ["draft", "committee", "other", "missing"]) expect(await can(id)).toBe(false);
  await t.run((db) => db.update(enrolments).set({ status: "withdrawn" }));
  expect(await can("task")).toBe(false);
});

it("matches assignments.get on a signed socket when two active roles share a cohort", async () => {
  const user = await account(t, "dual@example.com");
  const roles = ["dev", "pm"];
  const cohortId = "dual-cohort";
  await t.run(async (db) => {
    await db.insert(enrolments).values(roles.map((role) => ({
      cohortId, ownerId: user.id, email: `${role}@example.com`, name: "Student", role, status: "active" as const, importedAt: 1, importedBy: "owner",
    })));
    await db.insert(assignments).values(roles.map((role) => ({
      id: `dual-${role}`, cohortId, cohortRoles: [role], kind: "flag" as const, status: "published" as const,
      title: role, description: "", revision: 1, createdAt: 1, updatedAt: 1, createdBy: "owner",
    })));
  });
  const tab = await connect(user.id);
  const headers = { cookie: await cookie(user.id), origin: config.siteUrl, "content-type": "application/json" };
  const decisions = [];
  // Do not assume which enrolment wins. Only the role selected by the HTTP read may subscribe.
  for (const role of roles) {
    const id = `dual-${role}`, topic = `challenge:${id}`;
    const response = await fetch(`http://127.0.0.1:${app.server!.port}/assignments/get`, {
      method: "POST", headers, body: JSON.stringify({ id }),
    });
    expect(response.status).toBe(200);
    const type = await response.json() === null ? "refused" : "subscribed";
    expect(await tab.subscribe(topic)).toEqual({ type, topic });
    decisions.push(type);
  }
  expect(decisions.sort()).toEqual(["refused", "subscribed"]);
});

it("publishes committed query names only and stops on unsubscribe", async () => {
  const tab = await connect("ari");
  const topic = "member:ari";
  await tab.subscribe(topic);
  await expect(t.run(async (db) => { await notify(db, topic, ["viewAs.current"]); throw new Error("rollback"); })).rejects.toThrow("rollback");
  const notice = tab.receive();
  await t.run(async (db) => {
    await db.execute(sql`select pg_notify('live', ${JSON.stringify({ topic, queries: ["auth.viewer"], extra: "private" })})`);
    await Bun.sleep(30);
    expect(tab.messages).toHaveLength(1);
  });
  expect(await notice).toEqual({ topic, queries: ["auth.viewer"] });
  tab.unsubscribe(topic);
  await tab.subscribe("board:run"); // the unsubscribe has been processed
  const board = tab.receive();
  const start = performance.now();
  await t.run(async (db) => {
    await notify(db, topic, ["viewAs.current"]);
    await notify(db, "board:run", ["bogorRun.board"]);
    await notify(db, "board:run", ["bogorRun.leaderboard", "bogorRun.board"]);
  });
  expect(await board).toEqual({ topic: "board:run", queries: ["bogorRun.board", "bogorRun.leaderboard"] });
  expect(performance.now() - start).toBeGreaterThanOrEqual(boardIntervalMs - 100);
});

it("delivers a view ending over HTTP to a tab on a separate API process", async () => {
  const [row] = await t.database.db.$client`select current_database() as name`;
  const dbUrl = new URL(process.env.DATABASE_URL!);
  dbUrl.pathname = "/" + row.name;
  const ready = Promise.withResolvers<number>();
  const child = Bun.spawn(["bun", "test/live-process.ts"], {
    env: { ...process.env, DATABASE_URL: dbUrl.toString() },
    ipc: (port) => ready.resolve(Number(port)),
    onExit: () => ready.reject(new Error("The second API process exited")),
  });
  try {
    const tab = await connect("ari", config.siteUrl, `ws://127.0.0.1:${await ready.promise}/live`);
    await tab.subscribe("member:ari");
    await t.run((db) => db.insert(viewAs).values({ sessionId: "s-ari", actorId: "ari", mode: "role", detail: "role:", reason: "Tiket", startedAt: 1, expiresAt: 2 }));
    const notice = tab.receive();
    const response = await fetch(`http://127.0.0.1:${app.server!.port}/viewAs/stop`, {
      method: "POST", headers: { cookie: await cookie("ari"), origin: config.siteUrl, "content-type": "application/json" }, body: "{}",
    });
    expect(response.status).toBe(200);
    expect(await notice).toEqual({ topic: "member:ari", queries: ["viewAs.current"] });
  } finally {
    child.kill();
    await child.exited;
  }
}, 15000);

it("refetches through the browser client on acknowledgement, committed notice and reconnect", async () => {
  const headers = { cookie: await cookie("ari"), origin: config.siteUrl };
  const watch = createLiveClient(`http://127.0.0.1:${app.server!.port}`, {
    connect(path) {
      const socket = new Socket(path, { headers });
      sockets.push(socket);
      return socket;
    },
    after(ms, task) {
      const timer = setTimeout(task, ms);
      return () => clearTimeout(timer);
    },
  });
  let read = Promise.withResolvers<void>();
  const topic = "member:ari";
  const stop = watch(topic, "viewAs.current", () => read.resolve());
  try {
    await read.promise;
    read = Promise.withResolvers<void>();
    await t.run((db) => notify(db, topic, ["viewAs.current"]));
    await read.promise;
    read = Promise.withResolvers<void>();
    sockets[0]!.close(4001, "Refresh session");
    await read.promise;
    expect(sockets).toHaveLength(2);
  } finally { stop(); }
});
