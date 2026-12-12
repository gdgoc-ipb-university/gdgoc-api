import { and, desc, eq, inArray, type SQL } from "drizzle-orm";
import { Elysia, t } from "elysia";
import { emptyAppreciation, fieldLimits, isInstagramPostUrl, matchesQueueFilter, normalizeAppreciation, queueSearchLimits, storyFormatError, storyLength, validateAppreciation, withRichStory } from "../../../packages/shared/src/lib/appreciation";
import { memberTypeLabels } from "../../../packages/shared/src/lib/onboarding";
import { permissionCatalog } from "../../../packages/shared/src/lib/permissions";
import { richField } from "../../../packages/shared/src/lib/rich-text";
import { after, cursorKey, pageLimit, paginationOpts, toPage } from "../../db/paginate";
import { authUser } from "../../db/schema/auth";
import { memberProfiles } from "../../db/schema/members";
import { appreciationReviews as reviews, appreciations as posts } from "../../db/schema/programs";
import { unique } from "../../db/unique";
import { ApiError, mutation, query, type QueryCtx } from "../../functions";
import { type RouteDeps, serve } from "../../routes";
import { shownAccess, unauthenticated } from "../access/permissions";
import { profileOf } from "../members/members";

const appreciationValues = t.Object({
  fullName: t.String(), memberType: t.String(), campus: t.String(), studyProgram: t.String(),
  instagram: t.String(), achievement: t.String(), eventName: t.String(), organizer: t.String(),
  level: t.String(), participation: t.String(), teamName: t.String(), teamMembers: t.String(),
  eventDate: t.String(), story: t.String(), documentationLinks: t.String(), publicationConsent: t.Boolean(),
  // The story's sanitized rich-text JSON (#288); `story` is then its plain-text copy. Drafts from before it have none.
  storyDoc: t.Optional(t.String()),
}, { additionalProperties: false });

// A verified account can draft before onboarding. Owners can review at that stage too.
async function requireUser(ctx: QueryCtx, reviewing = false) {
  const access = await shownAccess(ctx);
  if (!access?.user.emailVerified) throw unauthenticated();
  if (reviewing && !access.permissions.has("appreciations.review")) {
    throw new ApiError("FORBIDDEN", `Akses ini hanya untuk pemegang izin “${permissionCatalog["appreciations.review"].label}”.`, 403);
  }
  return access.user;
}

async function owned(ctx: QueryCtx, id: string) {
  const user = await requireUser(ctx);
  const [doc] = await ctx.db.select().from(posts).where(and(eq(posts.id, id), eq(posts.ownerId, user.id)));
  if (!doc) throw new ApiError("NOT_FOUND", "Kiriman tidak ditemukan.", 404);
  return doc;
}

async function reviewerNames({ db }: QueryCtx, ids: string[]) {
  const names = await db.select({ id: authUser.id, name: authUser.name, profile: memberProfiles.fullName }).from(authUser)
    .leftJoin(memberProfiles, eq(memberProfiles.ownerId, authUser.id)).where(inArray(authUser.id, [...new Set(ids)]));
  const byId = new Map(names.map((row) => [row.id, row.profile || row.name]));
  return (id: string) => byId.get(id) || "Peninjau";
}

async function queueRows(ctx: QueryCtx, rows: (typeof posts.$inferSelect)[]) {
  const name = await reviewerNames(ctx, rows.flatMap((row) => row.status === "reviewing" && row.reviewedBy ? [row.reviewedBy] : []));
  return rows.map((row) => ({ ...row, handlerName: row.status === "reviewing" && row.reviewedBy ? name(row.reviewedBy) : null }));
}

const newest = [desc(posts.updatedAt), desc(posts.creationTime), desc(posts.id)];
async function pageOf({ db }: QueryCtx, where: SQL, { cursor, numItems }: { cursor: string | null; numItems: number }) {
  const key = cursorKey(cursor);
  if (key && (key.length !== 3 || !Number.isFinite(key[0]) || !Number.isFinite(key[1]) || typeof key[2] !== "string")) {
    throw new ApiError("INVALID_ARGUMENT", "Halaman ini tidak dikenali. Muat ulang halaman.");
  }
  const start = key ? after([posts.updatedAt, posts.creationTime, posts.id], key, "desc") : undefined;
  const rows = await db.select().from(posts).where(and(where, start)).orderBy(...newest).limit(pageLimit(numItems));
  return toPage(rows, numItems, (row) => [row.updatedAt, row.creationTime, row.id]);
}

const queueStatus = t.Union([t.Literal("submitted"), t.Literal("reviewing"), t.Literal("revision"), t.Literal("published")]);

function conflict(): never {
  throw new ApiError("CONFLICT", "Draft ini berubah di tab atau perangkat lain. Muat versi terbaru sebelum melanjutkan.", 409);
}

export const mine = query({
  args: t.Object({ paginationOpts }),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    return pageOf(ctx, eq(posts.ownerId, user.id), args.paginationOpts);
  },
});

export const get = query({
  args: t.Object({ id: t.String() }),
  handler: async (ctx, { id }) => owned(ctx, id),
});

export const create = mutation({
  args: t.Object({ clientId: t.String() }),
  handler: async (ctx, { clientId }) => {
    const user = await requireUser(ctx);
    if (!/^[a-zA-Z0-9-]{16,80}$/.test(clientId)) throw new ApiError("VALIDATION", "ID draft tidak valid.");
    const existing = unique(await ctx.db.select({ id: posts.id }).from(posts).where(and(eq(posts.ownerId, user.id), eq(posts.clientId, clientId))).limit(2), "draft for client");
    if (existing) return existing.id;
    const drafts = await ctx.db.select({ id: posts.id }).from(posts).where(and(eq(posts.ownerId, user.id), eq(posts.status, "draft"))).limit(10);
    if (drafts.length >= 10) throw new ApiError("LIMIT", "Kamu sudah punya 10 draft. Lanjutkan atau hapus salah satunya terlebih dahulu.", 409);
    const profile = await profileOf(ctx.db, user.id);
    const [doc] = await ctx.db.insert(posts).values({
      ownerId: user.id, ownerName: user.name, ownerEmail: user.email, clientId,
      values: {
        ...emptyAppreciation, fullName: profile?.fullName || user.name, campus: profile?.campus ?? "", studyProgram: profile?.studyProgram ?? "",
        memberType: profile?.memberType ? memberTypeLabels[profile.memberType] : "",
      },
      status: "draft", revision: 0, updatedAt: Date.now(),
    }).returning({ id: posts.id });
    return doc.id;
  },
});

export const save = mutation({
  args: t.Object({ id: t.String(), revision: t.Number(), values: appreciationValues }),
  handler: async (ctx, args) => {
    const doc = await owned(ctx, args.id);
    if (!["draft", "revision"].includes(doc.status)) throw new ApiError("LOCKED", "Kiriman ini sudah terkirim dan sedang diproses.", 409);
    // The story's document is stored sanitized, with the plain text rebuilt from it (#288).
    const values = withRichStory(args.values);
    if (doc.revision !== args.revision) {
      // A transport retry after an acknowledged write must not create a false conflict.
      if ((Object.keys(emptyAppreciation) as (keyof typeof emptyAppreciation)[]).every((key) => doc.values[key] === values[key])
        && doc.values.storyDoc === values.storyDoc) return { revision: doc.revision, updatedAt: doc.updatedAt };
      return conflict();
    }
    // The story counts as its editor does.
    const story = storyLength(args.values);
    if (story === Infinity) throw new ApiError("VALIDATION", storyFormatError);
    for (const [field, limit] of Object.entries(fieldLimits)) {
      if ((field === "story" ? story : args.values[field as keyof typeof fieldLimits].length) > limit) throw new ApiError("VALIDATION", `Isian ${field} terlalu panjang.`);
    }
    const updatedAt = Date.now();
    const revision = doc.revision + 1;
    await ctx.db.update(posts).set({ values, updatedAt, revision }).where(eq(posts.id, args.id));
    return { revision, updatedAt };
  },
});

export const submit = mutation({
  args: t.Object({ id: t.String(), revision: t.Number() }),
  handler: async (ctx, args) => {
    const doc = await owned(ctx, args.id);
    if (!["draft", "revision"].includes(doc.status)) return doc.id;
    if (doc.revision !== args.revision) return conflict();
    const values = normalizeAppreciation(doc.values);
    const errors = validateAppreciation(values);
    if (values.memberType === "BoD" && !errors.memberType) {
      const profile = await profileOf(ctx.db, doc.ownerId);
      if (profile?.memberType !== "bod") errors.memberType = "Peran BoD hanya untuk pengurus yang ditetapkan admin.";
    }
    if (Object.keys(errors).length) throw new ApiError("VALIDATION", "Lengkapi isian yang ditandai sebelum mengirim.", 400, errors);
    const now = Date.now();
    await ctx.db.update(posts).set({ values, status: "submitted", submittedAt: now, updatedAt: now, revision: doc.revision + 1 }).where(eq(posts.id, doc.id));
    return doc.id;
  },
});

export const removeDraft = mutation({
  args: t.Object({ id: t.String(), revision: t.Number() }),
  handler: async (ctx, args) => {
    const doc = await owned(ctx, args.id);
    if (doc.status !== "draft") throw new ApiError("VALIDATION", "Hanya draft yang belum dikirim yang bisa dihapus.");
    if (doc.revision !== args.revision) return conflict();
    await ctx.db.delete(posts).where(eq(posts.id, doc.id));
    return null;
  },
});

export const queue = query({
  args: t.Object({ status: queueStatus, paginationOpts }),
  handler: async (ctx, args) => {
    await requireUser(ctx, true);
    const result = await pageOf(ctx, eq(posts.status, args.status), args.paginationOpts);
    return { ...result, page: await queueRows(ctx, result.page) };
  },
});

/** The queue filtered by search, level and campus. Scans the latest submissions of one status, so `truncated` says when older ones were not checked. */
export const search = query({
  args: t.Object({ status: queueStatus, search: t.String(), level: t.String(), campus: t.String() }),
  handler: async (ctx, args) => {
    await requireUser(ctx, true);
    const filter = { search: args.search.slice(0, 160), level: args.level, campus: args.campus.slice(0, 150) };
    const scanned = await ctx.db.select().from(posts).where(eq(posts.status, args.status)).orderBy(...newest).limit(queueSearchLimits.scanned);
    const matches = scanned.filter((doc) => matchesQueueFilter(doc, filter));
    return {
      results: await queueRows(ctx, matches.slice(0, queueSearchLimits.results)),
      truncated: scanned.length === queueSearchLimits.scanned || matches.length > queueSearchLimits.results,
    };
  },
});

/** Every review action on one submission, oldest first, with the reviewer's name. */
export const history = query({
  args: t.Object({ id: t.String() }),
  handler: async (ctx, { id }) => {
    await requireUser(ctx, true);
    const rows = await ctx.db.select().from(reviews).where(eq(reviews.appreciationId, id)).orderBy(reviews.createdAt, reviews.creationTime, reviews.id);
    const name = await reviewerNames(ctx, rows.map((row) => row.reviewerId));
    return rows.map(({ id, status, note, noteDoc, postUrl, createdAt, reviewerId }) =>
      ({ id, status, note, noteDoc, postUrl, createdAt, reviewerName: name(reviewerId) }));
  },
});

export const review = mutation({
  args: t.Object({
    id: t.String(), revision: t.Number(),
    status: t.Union([t.Literal("reviewing"), t.Literal("revision"), t.Literal("published")]),
    // `noteDoc` is the note's rich-text JSON (#288); a tab from before it sends plain text, which clears a stored document.
    note: t.String(), noteDoc: t.Optional(t.String()), postUrl: t.String(),
  }),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx, true);
    const [doc] = await ctx.db.select().from(posts).where(eq(posts.id, args.id));
    if (!doc || doc.status === "draft") throw new ApiError("NOT_FOUND", "Kiriman tidak ditemukan.", 404);
    if (doc.revision !== args.revision) return conflict();
    if (doc.status === "published" || doc.status === "revision") throw new ApiError("LOCKED", "Kiriman ini sudah selesai ditinjau. Tunggu pengirim mengirim ulang jika perlu revisi.", 409);
    const rich = args.noteDoc === undefined ? undefined : richField(args.noteDoc);
    if (rich === null) throw new ApiError("VALIDATION", "Format catatan tidak dikenali. Muat ulang halaman, lalu coba lagi.");
    const note = rich ? rich.text : args.note.trim();
    const postUrl = args.postUrl.trim();
    if ((rich?.length ?? note.length) > 1500) throw new ApiError("VALIDATION", "Catatan maksimal 1.500 karakter.");
    if (args.status === "revision" && !note) throw new ApiError("VALIDATION", "Jelaskan apa yang perlu dilengkapi pengirim.");
    if (args.status === "published" && !isInstagramPostUrl(postUrl)) throw new ApiError("VALIDATION", "Cantumkan link postingan Instagram yang sudah terbit.");
    const now = Date.now();
    await ctx.db.update(posts).set({
      status: args.status, reviewNote: note, reviewNoteDoc: rich?.json ?? null, postUrl: args.status === "published" ? postUrl : null,
      reviewedAt: now, reviewedBy: user.id, updatedAt: now, revision: doc.revision + 1,
    }).where(eq(posts.id, args.id));
    await ctx.db.insert(reviews).values({
      appreciationId: doc.id, reviewerId: user.id, status: args.status,
      note, noteDoc: rich?.json, postUrl: args.status === "published" ? postUrl : "", createdAt: now,
    });
    return null;
  },
});

const detail = { tags: ["Apresiasi"] };
export const appreciationsRoutes = (deps: RouteDeps) => new Elysia({ prefix: "/appreciations" })
  .post("/mine", serve(deps, mine), { body: mine.args, detail })
  .post("/get", serve(deps, get), { body: get.args, detail })
  .post("/create", serve(deps, create), { body: create.args, detail })
  .post("/save", serve(deps, save), { body: save.args, detail })
  .post("/submit", serve(deps, submit), { body: submit.args, detail })
  .post("/removeDraft", serve(deps, removeDraft), { body: removeDraft.args, detail })
  .post("/queue", serve(deps, queue), { body: queue.args, detail })
  .post("/search", serve(deps, search), { body: search.args, detail })
  .post("/history", serve(deps, history), { body: history.args, detail })
  .post("/review", serve(deps, review), { body: review.args, detail });
