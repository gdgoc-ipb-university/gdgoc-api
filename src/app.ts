import { openapi } from "@elysiajs/openapi";
import { Elysia, t } from "elysia";
import { authRoutes } from "./auth/server";
import type { Config } from "./config";
import type { Db } from "./db/client";

/**
 * The whole API. Modules (src/modules/<name>) are added with `.use()`; their routes appear in the spec at /openapi
 * (the reader) and /openapi/json (the document), which is the API spec CONTRIBUTING.md points to.
 */
export function createApp({ db, config }: { db: Db; config: Config }) {
  return new Elysia()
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
    .use(authRoutes(db, config));
}

/**
 * The API's type, for Eden Treaty in gdgoc-web (exported again from packages/shared). Elysia infers it from the routes,
 * so it can only be taken from the factory; writing it out by hand would drift from them.
 */
export type App = ReturnType<typeof createApp>;
