// What gdgoc-web's DM tab and this API agree on (gdgoc-web#929). gdgoc-web imports it from here, as it does live.ts.

/** Discord's limit for one message. */
export const DM_REPLY_LIMIT = 2_000;
/** How long the text of a DM is kept, from when it was sent. */
export const DM_KEPT_MS = 30 * 86_400_000;
/** Gogo's own answers stay off this long after the last staff reply; a reply that waited as long fails instead of arriving late. */
export const DM_TAKEOVER_MS = 12 * 3_600_000;

/** Characters staff type before members are searched for a new chat, and how many it finds: enough to pick someone, not to browse. */
export const DM_SEARCH_MIN = 3;
export const DM_SEARCH_LIMIT = 5;
/** New chats a WIB day, by one staff member and by all. Discord limits, and flags, bots that open many DMs. */
export const DM_STARTS_PER_STAFF = 5;
export const DM_STARTS_PER_DAY = 20;

/** Who wrote a message: the person, Gogo's language model, or staff writing as Gogo. */
export const dmAuthors = ["person", "gogo", "staff"] as const;
export type DmAuthor = (typeof dmAuthors)[number];
/** Where a staff reply is. */
export const dmStates = ["waiting", "sent", "failed"] as const;
export type DmState = (typeof dmStates)[number];
/** Why a reply failed: DMs closed or no server in common, the account is gone, Discord refused it, or Gogo was away too long. */
export const dmFailures = ["closed", "gone", "refused", "expired"] as const;
export type DmFailure = (typeof dmFailures)[number];
/** What the DM audit trail records, never with any text. An open counts once per viewer, conversation and WIB day. */
export const dmActions = ["opened", "started", "replied", "takenOver", "handedBack", "deleted"] as const;
export type DmAction = (typeof dmActions)[number];
/** An attachment's name and type; the file stays on Discord. */
export type DmAttachment = { name: string; type: string | null };
/** Who reacts in a DM. A staff reply's reactions from the bot's side are Gogo's. */
export const dmReactors = ["person", "gogo"] as const;
export type DmReactor = (typeof dmReactors)[number];
/** An emoji: `name` is the character itself, or a custom emoji's name, which may be empty, beside its Discord `id`. */
export type DmEmoji = { id: string | null; name: string; animated: boolean };
/** One emoji on a message, and who reacted with it (gdgoc-web#945). */
export type DmReaction = DmEmoji & { by: DmReactor[] };
/** Characters of a quoted message's text that come with the reply to it. */
export const DM_QUOTE_LENGTH = 200;
/**
 * The message a Discord reply answers. `missing`: the inbox doesn't have it, as it is from before the notice, purged or
 * not here yet. `file` is its first attachment.
 */
export type DmQuote =
  | { state: "missing" }
  | { state: "deleted"; id: string; author: DmAuthor; staff: string | null }
  | { state: "kept"; id: string; author: DmAuthor; staff: string | null; text: string; file: DmAttachment | null };
