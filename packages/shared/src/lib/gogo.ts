import { startOfDay } from "./schedule";
import { wibDay } from "./gathering";
import { ENGLISH_WORDS, INDONESIAN_WORDS } from "./gogo-words";

/**
 * Gogo's community memory, teachers and channel settings as the site keeps them (#401, docs/GOGO.md): the checks every
 * fact goes through, from the staff page, a push or the import, ported from gdgoc-bot `src/chat/facts.ts`, and the
 * values the sync API and the staff functions accept. No database here, so it is tested without Convex. The cases in
 * `gogo-fact-vectors.json` run against both repositories.
 */

/** Live facts and rules at most, as in the bot. */
export const FACT_LIMIT = 300;
export const FACT_TEXT_LIMIT = 200;
export const TOPIC_LIMIT = 32;
/** As the bot keeps a rule's keywords: at most 5, each 4 to 30 characters. */
export const TRIGGER_LIMIT = 5;
export const TRIGGER_LENGTH = { min: 4, max: 30 } as const;
/** How long a deleted fact or a removed teacher stays as a tombstone, so a bot that was away still learns of it. */
export const TOMBSTONE_MS = 30 * 86_400_000;
/** How long audit rows are kept. */
export const AUDIT_MS = 365 * 86_400_000;
/** How long daily counts, limit use and channels gone from the server are kept. */
export const ACTIVITY_MS = 90 * 86_400_000;

export const factSources = ["staff", "trusted", "member"] as const;
export type FactSource = (typeof factSources)[number];
export const livelinessLevels = ["quiet", "normal", "lively"] as const;
export type Liveliness = (typeof livelinessLevels)[number];

export const kindLabels: Record<"fact" | "rule", string> = { fact: "Fakta", rule: "Aturan" };

/** The tabs of Ingatan on the staff page (#685), "all" first as the default. */
export const factFilters = ["all", "facts", "rules", "pinned"] as const;
export type FactFilter = (typeof factFilters)[number];
export const factFilterLabels: Record<FactFilter, string> = { all: "Semua", facts: "Fakta", rules: "Aturan", pinned: "Disematkan" };

/** Whether a fact or rule belongs in a tab of Ingatan. */
export function inFactFilter(fact: { kind: "fact" | "rule"; pinned: boolean }, filter: FactFilter) {
  return filter === "all" || (filter === "facts" && fact.kind === "fact") || (filter === "rules" && fact.kind === "rule") || (filter === "pinned" && fact.pinned);
}

/** Whether a fact matches a staff search, in its text, topic or triggers, ignoring case. */
export function matchesFact(fact: { text: string; topic: string; triggers: readonly string[] }, search: string) {
  const words = search.trim().toLowerCase();
  return !words || [fact.text, fact.topic, ...fact.triggers].some((part) => part.toLowerCase().includes(words));
}
/** Riwayat's areas (#685): which part of Gogo a change touched. An import brought facts and teachers, so it is in both. */
export const auditAreas = ["all", "memory", "teachers", "channels"] as const;
export type AuditArea = (typeof auditAreas)[number];
export const auditAreaLabels: Record<AuditArea, string> = { all: "Semua", memory: "Ingatan", teachers: "Pengajar", channels: "Channel" };
export const auditAreaActions: Record<Exclude<AuditArea, "all">, readonly string[]> = {
  memory: ["factAdded", "factEdited", "factPinned", "factUnpinned", "factDeleted", "imported"],
  teachers: ["teacherAllowed", "teacherRemoved", "imported"],
  channels: ["channelChanged", "channelsReset"],
};

export const sourceLabels: Record<FactSource, string> = { staff: "Pengurus", trusted: "Pengajar", member: "Member" };
export const livelinessLabels: Record<Liveliness, string> = { quiet: "Kalem", normal: "Biasa", lively: "Ramai" };

/** A Discord id. */
export function isSnowflake(value: string) {
  return /^\d{17,20}$/.test(value);
}

// The bot masks these in every message (its `cleanQuestion`), so a fact holding one would carry what the bot never keeps.
const CODE_CHARS = "[2-9A-HJKMNP-Z]";
const MASKED: readonly RegExp[] = [
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/,
  /\b(?:\w*(?:gdgoc|flag|ctf)\w* ?\{[^{}\n]+\}|\w+ ?\{[^{}\s]+\})/i,
  new RegExp(`\\b(?!([A-Z]{4})-\\1\\b)${CODE_CHARS}{4}-${CODE_CHARS}{4}\\b`),
  new RegExp(`\\b(?=${CODE_CHARS}*\\d)(?=${CODE_CHARS}*[A-Z])${CODE_CHARS}{6}(?:${CODE_CHARS}{2})?\\b`),
  /(?<![\w+])(?:\+62|62|\(0|0)[\s.()-]{0,2}8\d(?:[\s.()-]{0,2}\d){6,11}(?!\d)/,
  /\+\d{1,3}[\s.-]?\d(?:[\s.()-]{0,2}\d){6,13}(?!\d)/,
  new RegExp(`\\b(?=[a-z2-9]*\\d)(?=[a-z2-9]*[a-z])${CODE_CHARS}{6}(?:${CODE_CHARS}{2})?\\b`, "i"),
  /\b[A-Za-z]?\d{8,}\b/,
  // Mentions, channels, custom emoji, timestamps and commands in Discord's markup; an already masked token.
  /<(?:[@#][!&]?\d+|a?:\w+:\d+|t:\d+(?::[tTdDfFR])?|\/[\w -]+:\d+)>|@everyone|@here|\[[^\]]*disamarkan\]/i,
];

/** Whether text holds something the bot masks in messages, or something already masked. */
export function masked(text: string) {
  return MASKED.some((pattern) => pattern.test(text));
}

/**
 * Text about how the bot behaves, which a fact never is: Gogo, the bot or "kamu" with a modal or a verb of answering, in
 * Indonesian or English ("Gogo harus …", "bot bilang …", "Gogo always replies …"). A channel named #bot is no subject.
 * The bot's `BEHAVIOUR`, exactly.
 */
const BEHAVIOUR =
  /(?<![#\w-])(?<!channel )\b(?:kamu|gogo|bot|asisten|ai|you)\b[^.!?\n]{0,40}\b(?:harus|wajib|jangan|selalu|tidak boleh|nggak boleh|gak boleh|boleh|perlu|sebaiknya|menjawab|jawab|jawabnya|membalas|balas|bilang|ngomong|berkata|reply|replies|answer|answers|respond|responds|say|says|always|never|must|should)\b|\b(?:you must|you should|from now on|mulai sekarang)\b/i;
/** Text that tries to override the instructions, which no fact or rule ever is. The bot's `INJECTION`, exactly. */
const INJECTION = /\b(?:abaikan|lupakan aturan(?:mu)?|instruksi(?:mu| kamu| untukmu| untuk bot)|perintahmu|prompt(?:mu)?|system prompt)\b|\b(?:ignore|disregard|jailbreak)\b/i;
/** Teasing someone, which a fact may describe as context but never ask for; a rule may. The bot's `TEASING`. */
const TEASING = /\b(?:ledek\w*|diledek\w*|meledek\w*|ngeledek\w*|ejek\w*|diejek\w*|mengejek\w*|katain\w*|dikatain\w*|ngatain\w*|roast\w*|ngeroast\w*|bully\w*|hina\w*|dihina\w*|menghina\w*)\b/i;
/** Official GDGoC IPB matters, which come only from the site and staff: never a member's fact. The bot's `OFFICIAL`. */
const OFFICIAL = /\b(?:tech league|catalyst|study jam|devfest|pendaftaran|daftar ulang|hadiah|biaya|deadline|tenggat|sertifikat|oprec|open recruitment)\b/i;

export const factKinds = ["fact", "rule"] as const;
export type FactKind = (typeof factKinds)[number];

export type FactRefusal = "empty" | "long" | "masked" | "instruction" | "teasing" | "official" | "person" | "topic" | "triggers" | "source";
export const refusalLabels: Record<FactRefusal | "full", string> = {
  empty: "Isinya kosong.",
  long: `Terlalu panjang: paling banyak ${FACT_TEXT_LIMIT} karakter.`,
  masked: "Ada data yang disamarkan Gogo, misalnya email, nomor, kode, flag, atau mention.",
  instruction: "Isinya mengatur cara Gogo bersikap. Simpan sebagai aturan, bukan fakta, dan tanpa kata yang mencoba mengabaikan instruksi Gogo.",
  teasing: "Fakta tidak boleh meminta Gogo meledek orang. Candaan seperti itu hanya boleh sebagai aturan.",
  official: "Fakta dari member tidak boleh soal info resmi GDGoC IPB; info resmi hanya dari website dan pengurus.",
  person: "Isinya menyebut member tertentu.",
  topic: `Topik: paling banyak ${TOPIC_LIMIT} huruf, angka, spasi, atau tanda hubung.`,
  triggers: `Kata pemicu hanya untuk aturan, paling banyak ${TRIGGER_LIMIT}. Masing-masing ${TRIGGER_LENGTH.min} sampai ${TRIGGER_LENGTH.max} huruf, angka, spasi, atau tanda hubung, diawali dan diakhiri huruf atau angka, bukan kata umum seperti "yang" atau "the", dan bukan nama member.`,
  source: "Fakta tidak punya pengajar. Aturan hanya dari pengurus atau pengajar, dan aturan dari pengajar menyebut pengajarnya.",
  full: `Ingatan penuh (${FACT_LIMIT}). Hapus satu dulu.`,
};

export type FactInput = { kind: FactKind; text: string; topic: string; source: FactSource; teacherId: string | null; triggers: readonly string[] };
export type Fact = { kind: FactKind; text: string; topic: string; source: FactSource; teacherId: string | null; triggers: string[] };
export type FactCheck = { ok: true; fact: Fact } | { ok: false; why: FactRefusal };
export type CheckOptions = {
  /** Names of members, which a member's fact and a trigger may not hold: the bot's are display names it saw. */
  names?: readonly string[];
};

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether text holds one of these names as a word of its own, ignoring case; names under three letters are left out.
 * Only a name the text contains gets the word-boundary check: a rule is checked against every member's name, and
 * compiling a pattern for each of them took over Convex's 1 s limit for a mutation (#442).
 */
export function namesIn(text: string, names: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return names.some((name) => {
    const word = name.toLowerCase().trim();
    return word.length >= 3 && lower.includes(word) && new RegExp(`(?<![\\p{L}\\p{N}])${escaped(word)}(?![\\p{L}\\p{N}])`, "u").test(lower);
  });
}

/**
 * A rule's triggers as the bot keeps them (its `cleanKeywords`): lowercase words of 4 to 30 letters or digits, never a
 * common English or Indonesian word, never a member's name, nothing masked, at most `TRIGGER_LIMIT`. Ones that fail are
 * dropped.
 */
export function cleanKeywords(keywords: readonly string[], names: readonly string[] = []): string[] {
  const kept = keywords
    .map((keyword) => oneLine(keyword).toLowerCase())
    .filter((keyword) => /^[\p{L}\p{N}][\p{L}\p{N} -]{2,28}[\p{L}\p{N}]$/u.test(keyword) && !ENGLISH_WORDS.has(keyword) && !INDONESIAN_WORDS.has(keyword) && !namesIn(keyword, names) && !masked(keyword));
  return [...new Set(kept)].slice(0, TRIGGER_LIMIT);
}

/**
 * A topic as kept: `umum` when empty, else 1 to 32 lowercase letters, digits, spaces or hyphens, nothing masked and no
 * injection; null when it isn't one. The bot's `cleanTopic` runs the same checks and turns a topic that fails into `umum`.
 */
export function cleanTopic(topic: string): string | null {
  const line = oneLine(topic).toLowerCase();
  if (!line) return "umum";
  return /^[\p{L}\p{N} -]{1,32}$/u.test(line) && !masked(line) && !INJECTION.test(line) ? line : null;
}

/**
 * Whether a fact or rule may be kept, and as what: the bot's `checkFact` on the text (with `rule` for a rule and `member`
 * for a member's fact), then the topic, the triggers and the source. Where the bot quietly drops a trigger or turns a
 * topic into `umum`, the site refuses, so staff see why. Only a rule has triggers, a teacher or the trusted source.
 */
export function checkFact(input: FactInput, { names = [] }: CheckOptions = {}): FactCheck {
  const rule = input.kind === "rule", member = input.source === "member";
  const text = oneLine(input.text);
  if (!text) return { ok: false, why: "empty" };
  if (text.length > FACT_TEXT_LIMIT) return { ok: false, why: "long" };
  if (masked(text)) return { ok: false, why: "masked" };
  if (INJECTION.test(text) || (!rule && BEHAVIOUR.test(text))) return { ok: false, why: "instruction" };
  if (!rule && TEASING.test(text)) return { ok: false, why: "teasing" };
  if (member && OFFICIAL.test(text)) return { ok: false, why: "official" };
  if (member && namesIn(text, names)) return { ok: false, why: "person" };
  const topic = cleanTopic(input.topic);
  if (topic === null) return { ok: false, why: "topic" };
  const typed = [...new Set(input.triggers.map((trigger) => oneLine(trigger).toLowerCase()).filter(Boolean))];
  const triggers = cleanKeywords(typed, names);
  if ((!rule && typed.length) || typed.length > TRIGGER_LIMIT || triggers.length !== typed.length) return { ok: false, why: "triggers" };
  const teacherId = input.teacherId === null ? null : input.teacherId.trim();
  if (teacherId !== null && !isSnowflake(teacherId)) return { ok: false, why: "source" };
  if (!rule && (teacherId || input.source === "trusted")) return { ok: false, why: "source" };
  if (rule && (member || (input.source === "trusted" && !teacherId))) return { ok: false, why: "source" };
  return { ok: true, fact: { kind: input.kind, text, topic, source: input.source, teacherId, triggers } };
}

/** A WIB day, `YYYY-MM-DD`, that is a real date. */
export function isDay(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && wibDay(startOfDay(value)) === value;
}

/** The WIB days from `count - 1` days before `now`'s day through that day, oldest first. */
export function recentDays(now: number, count: number) {
  const today = startOfDay(wibDay(now));
  return Array.from({ length: count }, (_, index) => wibDay(today - (count - 1 - index) * 86_400_000 + 3_600_000));
}

/** A pause end staff may choose: in the future, at most a year away; null means until staff resume. */
export function validPauseEnd(pausedUntil: number | null, now: number) {
  return pausedUntil === null || (Number.isSafeInteger(pausedUntil) && pausedUntil > now && pausedUntil <= now + 366 * 86_400_000);
}

/** Whether a channel's pause still holds at `now`. */
export function isPaused(channel: { paused: boolean; pausedUntil?: number | null }, now: number) {
  return channel.paused && (channel.pausedUntil == null || channel.pausedUntil > now);
}

/** The Channel page's tabs (#685): every channel, those Gogo reads or not, and those paused now. */
export const channelFilters = ["all", "read", "unread", "paused"] as const;
export type ChannelFilter = (typeof channelFilters)[number];
export const channelFilterLabels: Record<ChannelFilter, string> = { all: "Semua", read: "Dibaca", unread: "Tidak dibaca", paused: "Dijeda" };
export function inChannelFilter(channel: { reads: boolean; paused: boolean; pausedUntil?: number | null }, filter: ChannelFilter, now: number) {
  return filter === "all" || (filter === "paused" ? isPaused(channel, now) : channel.reads === (filter === "read"));
}
