import { Elysia, t } from "elysia";
import { query } from "../functions";
import { shownAccess } from "../modules/access/permissions";
import { type RouteDeps, serve } from "../routes";

/** Whether Google sign-in is set up, so the sign-in pages can say so instead of failing. */
export const configuration = query({
  args: t.Object({}),
  handler: async ({ config }) => ({ googleEnabled: Boolean(config.google) }),
});

/** The account shown to the site, including the review and onboarding flags for this session. */
export const viewer = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await shownAccess(ctx);
    if (!access) return null;
    const { user, profile, permissions, role } = access;
    return {
      id: user.id, name: profile?.fullName || user.name, email: user.email, memberType: profile?.memberType ?? null,
      isAdmin: permissions.has("appreciations.review"), owner: role === "owner",
    };
  },
});

export const authFunctionRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/auth" })
  .post("/configuration", serve(deps, configuration), { body: configuration.args, detail: { tags: ["Auth"] } })
  .post("/viewer", serve(deps, viewer), { body: viewer.args, detail: { tags: ["Auth"] } });
