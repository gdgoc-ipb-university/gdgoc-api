import { desc } from "drizzle-orm";
import { Elysia, t } from "elysia";
import {
  changesOverlapMs, eventView, parseSince, programEvents, programViews, type SiteLinks,
} from "../../../packages/shared/src/lib/bot-api";
import { leagueCache, leagueCategoryGuide, leagueGuide } from "../../../packages/shared/src/lib/bot-league";
import { botEventVersions } from "../../db/schema/discord";
import { cohorts as cohortRows } from "../../db/schema/programs";
import { type FunctionDeps, query, type QueryCtx, runQuery } from "../../functions";
import { readOprec } from "../members/oprec";
import { reply, serveRead } from "./access";
import { discordStatus, discordMember } from "./discord";
import { type Cohort, links, openTasks, type TaskView } from "./tasks";

type EventView = ReturnType<typeof eventView>;
async function eventViews(ctx: QueryCtx, site: SiteLinks): Promise<EventView[]> {
  const updated = new Map((await ctx.db.select().from(botEventVersions)).map((row) => [row.eventId, row.updatedAt || null]));
  return programEvents().map((event) => eventView(event, site, updated.get(event.id) ?? null));
}

/** The program events, each with when it was first served as it is now. */
const events = query({
  internal: true,
  args: t.Object({}),
  handler: async (ctx): Promise<EventView[]> => eventViews(ctx, links(ctx)),
});

function cohortView(cohort: Cohort) {
  return {
    id: cohort.id, slug: cohort.slug, name: cohort.name, status: cohort.status,
    roles: cohort.roles.map((role) => ({ key: role.key, name: role.name })),
    // The cohort's Discord channel, once the site creates one (#244).
    discordChannelId: null,
  };
}

/** Every cohort, newest first. */
const cohorts = query({
  internal: true,
  args: t.Object({}),
  handler: async (ctx): Promise<ReturnType<typeof cohortView>[]> => (await ctx.db.select().from(cohortRows).orderBy(desc(cohortRows.creationTime), desc(cohortRows.id))).map(cohortView),
});

const tasks = query({
  internal: true,
  args: t.Object({}),
  handler: async (ctx): Promise<TaskView[]> => openTasks(ctx, links(ctx)),
});

/**
 * Open tasks and program events created or changed after `since`. Only tasks that are open now come, so a task closed
 * since then is simply absent; `/tasks` is the whole list.
 */
const changes = query({
  internal: true,
  args: t.Object({ since: t.Number() }),
  handler: async (ctx, { since }): Promise<{ since: number; next: number; tasks: TaskView[]; events: EventView[]; serverTime: number }> => {
    const site = links(ctx), now = Date.now();
    return {
      since, next: Math.max(since, now - changesOverlapMs),
      tasks: (await openTasks(ctx, site)).filter((task) => task.updatedAt > since),
      events: (await eventViews(ctx, site)).filter((event) => event.updatedAt !== null && event.updatedAt > since),
      serverTime: now,
    };
  },
});

/**
 * The member oprec (#464): whether new members can sign up, the owners' message beside it ("" for none), when it last
 * changed (null before the first change: closed since the release), and the page that explains how to join.
 */
const memberOprec = query({
  internal: true,
  args: t.Object({}),
  handler: async (ctx): Promise<{ open: boolean; message: string; updatedAt: number | null; url: string }> => {
    const oprec = await readOprec(ctx.db);
    return { open: oprec.open, message: oprec.message ?? "", updatedAt: oprec.updatedAt, url: links(ctx).page("/bergabung") };
  },
});

// Public lists cache briefly. Changes and errors are never cached.
const listCache = "private, max-age=60";

const discordIdPattern = /^\d{17,20}$/;

async function read(deps: FunctionDeps, request: Request) {
  const url = new URL(request.url), serverTime = Date.now();
  const path = url.pathname.slice("/bot/v1/".length);
  const site = links(deps);
  // Look-ups by Discord ID: /discord/<id>/status (#630) and /discord/<id>/member (#450).
  const lookUp = /^discord\/([^/]+)\/(status|member)$/.exec(path);
  if (lookUp) {
    const [, discordId, kind] = lookUp;
    if (!discordIdPattern.test(discordId)) return reply(400, { error: "bad_request", message: "discordId must be a Discord user ID" });
    if (kind === "member") return reply(200, { member: await runQuery(deps, null, discordMember, { discordId }), serverTime });
    return reply(200, { status: await runQuery(deps, null, discordStatus, { discordId }), serverTime });
  }
  // Tech League's guidebooks, fees and FAQ (#674), from the site's own files: no database.
  const category = /^league\/categories\/([^/]+)$/.exec(path);
  if (category) {
    const guide = leagueCategoryGuide(category[1], site);
    return guide ? reply(200, { category: guide, serverTime }, leagueCache) : reply(404, { error: "not_found" });
  }
  switch (path) {
    case "programs": return reply(200, { programs: programViews(site), serverTime }, listCache);
    case "events": return reply(200, { events: await runQuery(deps, null, events, {}), serverTime }, listCache);
    case "tasks": return reply(200, { tasks: await runQuery(deps, null, tasks, {}), serverTime }, listCache);
    case "cohorts": return reply(200, { cohorts: await runQuery(deps, null, cohorts, {}), serverTime }, listCache);
    case "league": return reply(200, { league: leagueGuide(site), serverTime }, leagueCache);
    case "member-oprec": return reply(200, { memberOprec: await runQuery(deps, null, memberOprec, {}), serverTime }, listCache);
    case "changes": {
      const since = parseSince(url.searchParams.get("since"));
      if (since === null) return reply(400, { error: "bad_request", message: "since must be epoch milliseconds" });
      return reply(200, await runQuery(deps, null, changes, { since }));
    }
    default: return reply(404, { error: "not_found" });
  }
}

export const botRoutes = (deps: FunctionDeps) => new Elysia()
  .get("/bot/v1/*", serveRead(deps, (request) => read(deps, request)), {
    detail: { tags: ["Bot"], summary: "Read program, task and recruitment information" },
  });
