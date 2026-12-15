import { Value } from "@sinclair/typebox/value";
import { eq } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { finalStep, instagramStep, normalizeOnboarding, type OnboardingStep, resumeStep, stepAfter, validateOnboarding } from "../../../packages/shared/src/lib/onboarding";
import { changedProfileFields, normalizeProfile, type ProfileValues, validateProfile } from "../../../packages/shared/src/lib/profile-edit";
import type { Tx } from "../../db/client";
import { memberProfiles } from "../../db/schema/members";
import { unique } from "../../db/unique";
import { ApiError, ArgumentError, mutation, type MutationCtx, query, type QueryCtx } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { requireMember, shownAccess, unauthenticated } from "../access/permissions";
import { insertProfile, patchProfile } from "./counts";
import { admitCompletion } from "./oprec";

// Onboarding (the kenalan) and a member's own profile, from convex/members.ts. A function returns a profile as its row:
// `id` and `creationTime` for Convex's `_id` and `_creationTime`, and `null` for a field Convex left out.

type Profile = typeof memberProfiles.$inferSelect;

/** Why a save from an older tab is refused, in onboarding and in profile edits alike. */
const staleProfile = () => new ApiError("STALE_PROFILE", "Profil berubah di tab atau perangkat lain. Muat ulang halaman untuk memakai versi terbaru.", 409);

export async function profileOf(db: Tx, ownerId: string) {
  return unique(await db.select().from(memberProfiles).where(eq(memberProfiles.ownerId, ownerId)).limit(2), "profile for owner");
}

/** The account the request acts as (the viewed one during a view), verified, before it has a profile. */
async function verifiedUser(ctx: QueryCtx) {
  const user = (await shownAccess(ctx))?.user;
  return user?.emailVerified ? user : null;
}

export const profile = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const user = await verifiedUser(ctx);
    return user ? profileOf(ctx.db, user.id) : null;
  },
});

const institutionKind = t.Union([t.Literal("campus"), t.Literal("school")]);

// No community tag here: members register as Member, and only staff set Core Team, BoD or a division.
const onboardingValues = t.Object({
  fullName: t.String(), campus: t.String(), studyProgram: t.String(),
  // The kind is optional so a page from before it was asked keeps saving.
  institutionKind: t.Optional(institutionKind), instagram: t.Optional(t.String()),
}, { additionalProperties: false });

export const saveStep = mutation({
  args: t.Object({
    step: t.Union([t.Literal(1), t.Literal(2), t.Literal(3), t.Literal(4), t.Literal(5), t.Literal(6)]),
    revision: t.Number(),
    values: onboardingValues,
    // "league" when the kenalan was started from Tech League's Daftar or an invite link (gdgoc-web#464): the member
    // oprec's one exception while closed.
    via: t.Optional(t.Literal("league")),
  }),
  handler: async (ctx, { step, revision, values, via }) => {
    const user = await verifiedUser(ctx);
    if (!user) throw unauthenticated();
    const existing = await profileOf(ctx.db, user.id);
    if (existing?.completedAt) return existing;
    const resume = resumeStep(existing?.nextStep, existing?.instagram ?? undefined);
    if (step > resume) throw new ApiError("STEP_ORDER", "Lengkapi langkah sebelumnya terlebih dahulu.");
    const clean = normalizeOnboarding(values);
    // The education screen sets the kind; later screens keep the saved one. No kind stays no kind.
    const kind = step === 2 && clean.institutionKind ? clean.institutionKind : existing?.institutionKind ?? undefined;
    // Screen 3 sets the username; later screens keep the saved one.
    const instagram = step === instagramStep ? clean.instagram : existing?.instagram ?? undefined;
    const data = {
      fullName: step === 1 ? clean.fullName : existing?.fullName ?? "",
      campus: step === 2 ? clean.campus : existing?.campus ?? "",
      studyProgram: step === 2 ? clean.studyProgram : existing?.studyProgram ?? "",
      ...(kind ? { institutionKind: kind } : {}),
      ...(instagram ? { instagram } : {}),
    };
    const errors = validateOnboarding(data, step);
    if (Object.keys(errors).length) throw new ApiError("VALIDATION", "Lengkapi isian yang ditandai sebelum melanjutkan.", 400, errors);
    const nextStep = Math.max(resume, stepAfter(step)) as OnboardingStep;
    if (revision !== (existing?.revision ?? 0)) {
      // Accept a repeated acknowledged request, but never overwrite another tab's edits.
      const same = existing && (["fullName", "campus", "studyProgram"] as const).every((field) => data[field] === existing[field])
        && kind === (existing.institutionKind ?? undefined) && instagram === (existing.instagram ?? undefined);
      if (existing && resume >= nextStep && same) return existing;
      throw staleProfile();
    }
    // Finishing registers the account as Member, unless staff already gave it a tag. Only while the member oprec lets it
    // in (gdgoc-web#464): the save that first completes a kenalan is the one gated.
    const now = Date.now();
    const completion = step === finalStep
      ? { ...(await admitCompletion(ctx, user, via)), completedAt: now, ...(existing?.memberType ? {} : { memberType: "member" as const }) }
      : {};
    const changes = { ...data, nextStep, revision: revision + 1, updatedAt: now, ...completion };
    const saved = existing ? (await patchProfile(ctx.db, existing.id, changes))! : await insertProfile(ctx.db, { ownerId: user.id, ...changes });
    // Discord linked on the community screen: finishing brings the Member role (gdgoc-web#243), through #13's job.
    if (step === finalStep) await ctx.scheduler.runAfter(0, "discordRoles.syncOwner", { ownerId: user.id });
    return saved;
  },
});

/**
 * Gives an account onboarded before community tags existed the Member tag. It never sets another tag: Core Team, BoD
 * and divisions come from staff only (`dashboard.setMemberType`), and a tag already set is left as it is.
 */
export const registerAsMember = mutation({
  args: t.Object({}),
  handler: async (ctx) => {
    const user = await verifiedUser(ctx);
    if (!user) throw unauthenticated();
    const existing = await profileOf(ctx.db, user.id);
    if (!existing?.completedAt) throw new ApiError("ONBOARDING", "Selesaikan perkenalan terlebih dahulu.", 403);
    if (!existing.memberType) await patchProfile(ctx.db, existing.id, { memberType: "member", updatedAt: Date.now() });
    return null;
  },
});

/** The answers a completed profile can change (gdgoc-web#235); the kind is required here, as the education screen asks for it. */
export const profileValues = t.Object({ fullName: t.String(), institutionKind, campus: t.String(), studyProgram: t.String(), instagram: t.String() });

/**
 * Changes a completed profile's answers, for the member (`updateProfile`) or for staff correcting it (#8): onboarding's
 * normalisation and rules, and its revision check, so two tabs never overwrite each other. `instagramChangedAt` is set
 * only when the normalised username differs. Returns the profile and the fields that changed; no change writes nothing,
 * and a retried save that already went through is accepted.
 */
export async function editProfile(ctx: MutationCtx, profile: Profile, revision: number, values: ProfileValues) {
  const clean = normalizeProfile(values);
  const errors = validateProfile(clean);
  if (Object.keys(errors).length) throw new ApiError("VALIDATION", "Periksa isian yang ditandai, lalu simpan lagi.", 400, errors);
  const stored = { ...profile, institutionKind: profile.institutionKind ?? undefined, instagram: profile.instagram ?? undefined };
  const changed = changedProfileFields(stored, clean);
  if (!changed.length) return { profile, changed };
  if (revision !== profile.revision) throw staleProfile();
  const now = Date.now();
  const saved = await patchProfile(ctx.db, profile.id, { ...clean, revision: revision + 1, updatedAt: now, ...(changed.includes("instagram") ? { instagramChangedAt: now } : {}) });
  return { profile: saved!, changed };
}

/**
 * A member edits their own completed profile from /dashboard/profil (gdgoc-web#235): name, school or campus, study
 * program and Instagram. Onboarding stays with `saveStep`, which never changes a completed profile.
 */
export const updateProfile = mutation({
  args: t.Object({ revision: t.Number(), values: profileValues }),
  handler: async (ctx, { revision, values }) => {
    const { profile } = await requireMember(ctx);
    return (await editProfile(ctx, profile, revision, values)).profile;
  },
});

export const membersRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/members" })
  .post("/profile", serve(deps, profile), { body: profile.args, detail: { tags: ["Members"] } })
  .post("/saveStep", serve(deps, saveStep), {
    body: saveStep.args, detail: { tags: ["Members"] },
    // Reject extra answers before Elysia strips unknown fields during body validation.
    transform: ({ body }) => {
      if (!Value.Check(onboardingValues, body?.values)) throw new ArgumentError("Invalid argument at /values");
    },
  })
  .post("/registerAsMember", serve(deps, registerAsMember), { body: registerAsMember.args, detail: { tags: ["Members"] } })
  .post("/updateProfile", serve(deps, updateProfile), { body: updateProfile.args, detail: { tags: ["Members"] } });
