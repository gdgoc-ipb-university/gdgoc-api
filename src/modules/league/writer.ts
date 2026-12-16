import { submissionClosed, submissionWindow } from "../../../packages/shared/src/lib/league-submission";
import { ApiError, type MutationCtx, type QueryCtx } from "../../functions";
import { myTeam } from "./manage";
import { paidAttempt, type Team } from "./mine";

export function fail(code: string, message: string, fields?: Record<string, string>): never {
  const status: Record<string, number> = {
    FORBIDDEN: 403, NOT_FOUND: 404, RATE_LIMITED: 429, RETRY: 503, UPLOADS_OFF: 503,
    CONFLICT: 409, CLOSED: 409, WITHDRAWN: 409, NOT_REGISTERED: 409,
  };
  throw new ApiError(code, message, status[code] ?? 400, fields);
}

/** Opening, confirming and saving each have their own request time, never a grace period from the previous step. */
export function requireSubmissionWindow({ config, receivedAt }: Pick<MutationCtx, "config" | "receivedAt">) {
  const closesAt = config.leagueSubmissionsClosesAt;
  const state = submissionWindow(receivedAt, config.leagueSubmissionsOpen, closesAt);
  if (state !== "open") fail("CLOSED", submissionClosed(state, closesAt));
}

/** A team hands in work once it is registered: its payment is confirmed, on the league or by staff's import. */
export const isRegistered = async (ctx: QueryCtx, team: Team) => Boolean(team.registration?.paid || await paidAttempt(ctx, team.id));

/**
 * The captain of a registered team that has not withdrawn (#589), inside the submission window on the server's clock. Uploading, confirming
 * and saving all pass here, so staging's close time (`leagueSubmissionsClosesAt`) holds for each.
 */
export async function writer(ctx: MutationCtx) {
  const mine = await myTeam(ctx);
  if (mine.team.withdrawnAt) fail("WITHDRAWN", "Timmu sudah mengundurkan diri, jadi tidak bisa lagi mengumpulkan karya.");
  if (mine.team.captainId !== mine.user.id) fail("FORBIDDEN", "Kapten timmu yang menyimpan dan mengumpulkan karya.");
  if (!(await isRegistered(ctx, mine.team))) fail("NOT_REGISTERED", "Karya bisa dikumpulkan setelah timmu terdaftar. Selesaikan pendaftaran di menu Pendaftaran.");
  requireSubmissionWindow(ctx);
  return mine;
}
