import { richField } from "./rich-text";

/**
 * Flag tasks (#240): the member finds a flag, for example in the chapter's Discord, and the site grades it. Points are
 * locked when a member solves the task and drop with each solve, down to a floor.
 */

/** Points as stored on a flag task: what the first solver gets, the floor, and how much each solve lowers the value. */
export type FlagPoints = { maxPoints: number; minPoints: number; decrement: number };
/**
 * The flag and points as typed in Kelola tugas; numbers become numbers on the server. `tutorial` is the optional tutorial's
 * plain-text copy and `tutorialDoc` its rich-text JSON (#970): an empty one removes it, and a form that sends none keeps it.
 */
export type FlagInput = { flag: string; maxPoints: string; minPoints: string; decrement: string; tutorial?: string; tutorialDoc?: string };
export type FlagErrors = Partial<Record<keyof FlagInput, string>>;

export const flagLimits = { flag: 200, points: 10_000, tutorial: 6000 } as const;
export const defaultFlagInput: FlagInput = { flag: "", maxPoints: "100", minPoints: "20", decrement: "10" };

/** What opening a task's tutorial before solving it costs, as a share of the task's maximum points (#970). */
export const tutorialCostRate = 0.2;

/**
 * Wrong flags per member and task: a bucket of 5 tries that refills one try a minute, so a member who mistypes has room
 * and a script gets at most one guess a minute after its first five.
 */
export const wrongFlagLimit = { tries: 5, refillMs: 60_000 } as const;
export type TryBucket = { tokens: number; tokensAt: number };

const points = new Intl.NumberFormat("id-ID");
const whole = (value: string) => /^\d+$/.test(value) && Number(value) <= flagLimits.points;

export function normalizeFlag(input: FlagInput): FlagInput {
  // As for the instructions: the document wins over the text sent with it, and one outside the allowlist is kept for validateFlag to refuse.
  const rich = input.tutorialDoc === undefined ? undefined : richField(input.tutorialDoc);
  const tutorial = rich ? rich.text : input.tutorial?.trim();
  const tutorialDoc = rich ? rich.json : input.tutorialDoc;
  return {
    flag: input.flag.trim(), maxPoints: input.maxPoints.trim(), minPoints: input.minPoints.trim(), decrement: input.decrement.trim(),
    ...(tutorial === undefined ? {} : { tutorial }), ...(tutorialDoc === undefined ? {} : { tutorialDoc }),
  };
}

/** Max ≥ min ≥ 0 and decrement ≥ 0, all whole numbers up to 10,000, and a flag on one line. */
export function validateFlag(input: FlagInput): FlagErrors {
  const v = normalizeFlag(input);
  const errors: FlagErrors = {};
  const range = `Isi bilangan bulat 0 sampai ${points.format(flagLimits.points)}.`;
  if (!v.flag) errors.flag = "Isi flag yang harus ditemukan member.";
  else if (v.flag.length > flagLimits.flag) errors.flag = `Maksimal ${flagLimits.flag} karakter.`;
  else if (/[\r\n]/.test(v.flag)) errors.flag = "Flag harus satu baris.";
  if (!whole(v.maxPoints)) errors.maxPoints = range;
  if (!whole(v.minPoints)) errors.minPoints = range;
  else if (!errors.maxPoints && Number(v.minPoints) > Number(v.maxPoints)) errors.minPoints = "Poin minimal tidak boleh melebihi poin maksimal.";
  if (!whole(v.decrement)) errors.decrement = range;
  const rich = input.tutorialDoc === undefined ? undefined : richField(input.tutorialDoc);
  if (rich === null) errors.tutorial = "Format tutorial tidak dikenali. Muat ulang halaman, lalu coba lagi.";
  else if ((rich?.length ?? v.tutorial?.length ?? 0) > flagLimits.tutorial) errors.tutorial = `Maksimal ${points.format(flagLimits.tutorial)} karakter.`;
  return errors;
}

export function parseFlagPoints(input: FlagInput): FlagPoints {
  const v = normalizeFlag(input);
  return { maxPoints: Number(v.maxPoints), minPoints: Number(v.minPoints), decrement: Number(v.decrement) };
}

/** A stored flag task's points. */
export function flagPointsOf(task: { maxPoints?: number | null; minPoints?: number | null; decrement?: number | null }): FlagPoints {
  return { maxPoints: task.maxPoints ?? 0, minPoints: task.minPoints ?? 0, decrement: task.decrement ?? 0 };
}

/** What the tutorial takes off a solve made after opening it. */
export function tutorialCost(value: FlagPoints) {
  return Math.round(value.maxPoints * tutorialCostRate);
}

/**
 * What the n-th solver (1-based) gets: max(min, max − decrement × (n − 1)). With the tutorial its cost comes off after the
 * floor, so late solvers still pay it and may end below the minimum, but never below 0.
 */
export function flagPointsFor(value: FlagPoints, place: number, withTutorial = false) {
  const base = Math.max(value.minPoints, value.maxPoints - value.decrement * (place - 1));
  return withTutorial ? Math.max(0, base - tutorialCost(value)) : base;
}

/** The first solver who gets only the minimum, or null when the value never drops. */
export function floorPlace(value: FlagPoints) {
  if (!value.decrement || value.maxPoints <= value.minPoints) return null;
  return Math.ceil((value.maxPoints - value.minPoints) / value.decrement) + 1;
}

/**
 * The form's live preview, e.g. "Solver ke-1: 100, ke-2: 90, ke-5: 60, minimum 20 mulai solver ke-9." A task with a
 * tutorial adds what the same solvers get with it, and "atau … dengan tutorial" when the value never drops (#970).
 */
export function flagPreview(value: FlagPoints, tutorial = false) {
  const floor = floorPlace(value);
  if (floor === null) return `Setiap solver mendapat ${points.format(value.maxPoints)} poin${tutorial ? `, atau ${points.format(flagPointsFor(value, 1, true))} poin dengan tutorial` : ""}.`;
  const places = [1, 2, 5].filter((place) => place === 1 || place < floor);
  const gets = (place: number, withTutorial: boolean) => points.format(flagPointsFor(value, place, withTutorial));
  const line = (withTutorial: boolean) => `${places.map((place) => `${place === 1 ? "Solver ke-1" : `ke-${place}`}: ${gets(place, withTutorial)}`).join(", ")}, minimum ${gets(floor, withTutorial)} mulai solver ke-${floor}.`;
  return tutorial ? `${line(false)} Dengan tutorial, ${line(true).replace("S", "s")}` : line(false);
}

/** Spaces at the ends are trimmed; then the match is exact and case-sensitive. */
export function flagMatches(input: string, flag: string) {
  return input.trim() === flag;
}

/** Tries available now from the stored bucket; a member who never missed has the full bucket. Fractional while refilling. */
export function triesAvailable(bucket: TryBucket | null, now: number) {
  if (!bucket) return wrongFlagLimit.tries;
  return Math.min(wrongFlagLimit.tries, bucket.tokens + Math.max(0, now - bucket.tokensAt) / wrongFlagLimit.refillMs);
}

/** When the next try opens, for a bucket with less than one try left. */
export function nextTryAt(available: number, now: number) {
  return now + Math.ceil((1 - available) * wrongFlagLimit.refillMs);
}
