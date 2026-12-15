/**
 * Common English and Indonesian words, which a rule's trigger never is: "yang" would bring Gogo in on every message. A
 * copy of `ENGLISH_WORDS` and `INDONESIAN_WORDS` in gdgoc-bot `src/chat/language.ts`; `gogo-fact-vectors.json` checks
 * both repositories still agree.
 */
export const ENGLISH_WORDS: ReadonlySet<string> = new Set(
  "the a an is are was were am be been what where when why how who which can could would should will do does did you your yours i i'm im my me we our it it's its this that these those there here for with to of and or but have has had any anyone anybody someone about not don't dont isn't doesn't know need want get got just really".split(" "),
);

export const INDONESIAN_WORDS: ReadonlySet<string> = new Set(
  "aku saya kamu kau lu lo gue gw apa apakah gimana bagaimana dong ya yg yang di ke dari nggak ngga gak ga tidak enggak bisa ini itu mau kapan kok sih nih ada dan untuk buat sama juga udah sudah belum mana siapa kenapa mengapa tolong makasih terima kasih halo hai wkwk deh lagi aja banget kalau kalo jadi tapi atau kak bang mas mbak selamat pagi siang sore malam oke mantap gas yuk".split(" "),
);
