import { cors } from "@elysiajs/cors";
import { openapi } from "@elysiajs/openapi";
import { Elysia, t } from "elysia";
import type { PgBoss } from "pg-boss";
import { authFunctionRoutes } from "./auth/functions";
import { authServer } from "./auth/server";
import type { Config } from "./config";
import type { Db } from "./db/client";
import { liveRoutes } from "./live/routes";
import { rolesRoutes } from "./modules/access/roles";
import { viewAsRoutes } from "./modules/access/view-routes";
import { botRoutes } from "./modules/bot/read";
import { bogorRunRoutes } from "./modules/bogor-run/routes";
import { discordLinking } from "./modules/discord/linking";
import { discordRoleRoutes } from "./modules/discord/staff";
import { discordRoutes } from "./modules/discord/routes";
import { dashboardRoutes } from "./modules/dashboard/routes";
import { gogoRoutes } from "./modules/gogo/routes";
import { syncRoutes } from "./modules/gogo/sync";
import { memoryRoutes } from "./modules/gogo/search";
import { downloadRoutes } from "./modules/league/download-routes";
import { leagueRoutes, staffRoutes } from "./modules/league/routes";
import { webhook, webhookPath } from "./modules/league/ngonlenin";
import { logRoutes, paymentRoutes } from "./modules/league/payments";
import { cardPrintRoutes } from "./modules/members/card-print";
import { cardsRoutes } from "./modules/members/cards";
import { membersRoutes } from "./modules/members/members";
import { memberOprecRoutes } from "./modules/members/oprec";
import { photosRoutes } from "./modules/members/photos";
import { techSupportRoutes } from "./modules/programs/tech-support";
import { appreciationsRoutes } from "./modules/programs/appreciations";
import { gatheringsRoutes } from "./modules/programs/gatherings";
import { cohortsRoutes } from "./modules/programs/cohorts";
import { flagsRoutes } from "./modules/programs/flags";
import { assignmentsRoutes } from "./modules/programs/assignments";
import { errorAnswer, type RouteDeps } from "./routes";

/**
 * The whole API. Modules (src/modules/<name>) are added with `.use()`; their routes appear in the spec at /openapi
 * (the reader) and /openapi/json (the document), which is the API spec CONTRIBUTING.md points to.
 */
export function createApp({ db, config, boss }: { db: Db; config: Config; boss?: PgBoss }) {
  const auth = authServer(db, config, discordLinking({ db, config, boss }));
  const deps: RouteDeps = { db, config, boss, identityOf: auth.identityOf };
  return new Elysia()
    // The site and the league call the API from the browser with the member's cookie (AUTH_COOKIE_DOMAIN).
    .use(cors({ origin: [config.siteUrl, ...(config.leagueUrl ? [config.leagueUrl] : [])].map((url) => new URL(url).origin), credentials: true }))
    // Every answer is JSON, as Convex's were: Elysia sends objects as JSON but null as an empty body and a string as
    // text, so a signed-out `null` would reach gdgoc-web as "".
    .mapResponse(({ responseValue, set }) => {
      if (responseValue instanceof Response || (typeof responseValue === "object" && responseValue !== null)) return;
      return new Response(JSON.stringify(responseValue ?? null), {
        status: typeof set.status === "number" ? set.status : 200, headers: { "content-type": "application/json;charset=utf-8" },
      });
    })
    .onError(({ error, code, set }) => {
      const answer = errorAnswer(error, code);
      set.status = answer.status;
      return answer.body;
    })
    .use(openapi({
      documentation: {
        info: {
          title: "gdgoc-api",
          version: "0",
          description: "The backend of gdgocipb.com and league.gdgocipb.com (gdgoc-web ADR 0025).",
        },
      },
    }))
    .get("/health", () => ({ ok: true as const }), {
      response: t.Object({ ok: t.Literal(true) }),
      detail: { summary: "Whether the API process is up", tags: ["Health"] },
    })
    .use(liveRoutes(deps))
    .use(auth.routes)
    .use(gogoRoutes(deps))
    .use(syncRoutes(deps))
    .use(botRoutes(deps))
    .use(memoryRoutes(deps))
    .use(authFunctionRoutes(deps))
    .use(rolesRoutes(deps))
    .use(viewAsRoutes(deps))
    .use(bogorRunRoutes(deps))
    .use(downloadRoutes(deps))
    .use(leagueRoutes(deps))
    .use(staffRoutes(deps))
    // Verify the exact bytes sent by the provider before any JSON parser runs.
    .post(webhookPath, ({ request }) => webhook(deps, request), { parse: "none", detail: { tags: ["League"] } })
    .use(paymentRoutes(deps))
    .use(logRoutes(deps))
    .use(membersRoutes(deps))
    .use(memberOprecRoutes(deps))
    .use(photosRoutes(deps))
    .use(cardsRoutes(deps))
    .use(cardPrintRoutes(deps))
    .use(techSupportRoutes(deps))
    .use(appreciationsRoutes(deps))
    .use(gatheringsRoutes(deps))
    .use(cohortsRoutes(deps))
    .use(flagsRoutes(deps))
    .use(assignmentsRoutes(deps))
    .use(discordRoutes(deps))
    .use(discordRoleRoutes(deps))
    .use(dashboardRoutes(deps));
}

/**
 * The API's type, for Eden Treaty in gdgoc-web (exported again from packages/shared). Elysia infers it from the routes,
 * so it can only be taken from the factory; writing it out by hand would drift from them.
 */
export type App = ReturnType<typeof createApp>;
