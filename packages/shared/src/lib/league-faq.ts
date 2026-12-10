import { communityLinks } from "./community";
import type { FaqItem, FaqPart } from "./faq";
import { leagueHref } from "./league";
import { categoryHref, leagueCategories, leagueEntrants, leagueTheme, listLabel, originalityTemplate, whatsapp, workLabel } from "./league-categories";
import { leagueWorks } from "./league-submission";
import { rupiah } from "./league-prices";
import { anyGuidebook, type Guidebooks } from "./league-guidebook";
import type { LeagueLinkUrls } from "./league-status";
import { leagueTeamSize } from "./league-team";
import { windowLabels } from "./league-time";
import { dayLabel, rangeLabel } from "./schedule";
import { techLeague, techLeagueFees, techLeagueTwibbon } from "./tech-league";

/** The topics the Tanya jawab page groups its questions under, in order, each with its anchor. */
export const leagueFaqTopics = [
  { id: "pendaftaran", name: "Pendaftaran" },
  { id: "lomba", name: "Lomba" },
  { id: "lainnya", name: "Lainnya" },
] as const;

export type LeagueFaqItem = FaqItem & { topic: (typeof leagueFaqTopics)[number]["id"]; home?: true };

/** A day of `techLeague.timeline` by its label, so the answers follow the schedule when it moves. */
function step(label: string) {
  const item = techLeague.timeline.find((entry) => entry.label === label);
  if (!item) throw new Error(`No timeline item "${label}"`);
  return { start: item.start, end: "end" in item ? item.end : undefined };
}

/** A label as it reads mid-sentence: its first letter in lower case, except a name in title case ("Business Model Canvas"). */
const lower = (label: string) => /^[A-Z][a-z]+ [A-Z][a-z]/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1);

/** Every wave with a price: "Rp69.000 per tim untuk gelombang awal (7–9 Desember 2026)". */
function feeAnswer(): FaqPart[] {
  const waves = techLeagueFees.waves.filter((wave) => wave.price !== null);
  if (!waves.length) return ["Biayanya diumumkan di halaman ini setelah ditetapkan."];
  const prices = waves.map((wave) => `${rupiah(wave.price!)} per tim untuk ${lower(wave.label)} (${rangeLabel(wave.start, wave.end)})`);
  return [`${listLabel(prices)}. Harganya mengikuti gelombang saat kapten mendaftarkan tim, lalu kapten membayarnya di Dashboard Peserta, ditambah biaya layanan pembayaran dari penyedia pembayaran. Besarnya tergantung cara bayar, QRIS lebih murah daripada virtual account, dan terlihat sebelum membayar. Biaya pendaftaran dan biaya layanan pembayaran yang sudah dibayar tidak dapat dikembalikan, termasuk bila tim mengundurkan diri atau didiskualifikasi.`];
}

/** Where the full rules are: each guidebook that is set, linked; a category still without one says so (#512). */
function rulesAnswer(books: Guidebooks): FaqPart[] {
  if (!anyGuidebook(books)) return ["Di guidebook tiap kategori, yang ditautkan di halaman ini setelah terbit. Ringkasan syarat, karya, dan kriteria penilaiannya ada di halaman tiap kategori."];
  const own = leagueCategories.filter((category) => books[category.track] || !books.general);
  const list = own.flatMap((category, index): FaqPart[] => [index ? (index === own.length - 1 ? ", dan " : ", ") : "",
    books[category.track] ? { text: category.name, href: books[category.track]! } : `${category.name} (dibagikan setelah terbit)`]);
  if (!books.general) return ["Di guidebook tiap kategori: ", ...list, ". Tiap guidebook bisa dilihat atau diunduh di bagian Guidebook halaman ini."];
  return ["Di ", { text: "guidebook Tech League", href: books.general }, ...(own.length ? [". Kategori dengan guidebook sendiri: ", ...list] : []), "."];
}

/**
 * The league's questions (#548), on the home (those marked `home`) and on the Tanya jawab page, which also serialises
 * them as `FAQPage` JSON-LD. Who may enter and the rules on teams, AI, earlier work, deadlines, refunds and the awarding
 * are the guidebooks' (#559), and so is the theme; every date and price comes from `techLeague` and
 * `techLeagueFees`. The guidebook, rubric and helpdesk join once each is set, and the helpdesk then takes questions in
 * place of Bantuan and the contacts (PRD 8.11).
 */
export function leagueFaq(urls: LeagueLinkUrls): LeagueFaqItem[] {
  const { opens } = windowLabels(techLeague.registration);
  const size = `${leagueTeamSize.min} sampai ${leagueTeamSize.max} orang`;
  const rules = rulesAnswer(urls.guidebooks);
  const rubric: FaqPart[] = urls.rubricUrl ? [" Karya dinilai dengan ", { text: "rubrik penilaian", href: urls.rubricUrl }, "."] : [];
  const [preliminary, finalists, vote, final, winners, awarding] = ["Seleksi preliminary", "Pengumuman finalis", "Voting juara favorit", "Final daring", "Pengumuman hasil akhir", "Awarding luring"].map(step);
  // Each category's required items, as Karya takes them; an optional one (UI/UX's separate design system link) is left out.
  const deliverables = leagueCategories.map((category) => `${category.name}: ${listLabel(leagueWorks[category.track].filter((field) => field.required).map((field) => workLabel(field.label)))}.`).join(" ");
  const deadline = `${dayLabel(techLeague.submission.closesAt)}, pukul 23.59 WIB`;
  const contacts = leagueCategories.flatMap((category, index): FaqPart[] => [index ? "; " : "", `${category.name}, `, { text: category.contact.name, href: whatsapp(category.contact.phone) }]);
  return [
    { topic: "pendaftaran", home: true, question: "Siapa yang bisa ikut?", answer: [`${leagueEntrants.charAt(0).toUpperCase()}${leagueEntrants.slice(1)}, dalam tim ${size}. Tidak harus member GDGoC IPB, dan ikut Tech League tidak menjadikanmu member. Setiap anggota tim masuk dengan akun Google-nya sendiri dan melengkapi profil peserta.`] },
    { topic: "pendaftaran", home: true, question: "Bagaimana cara mendaftar?", answer: [`Pilih Daftar, masuk dengan akun Google, lalu lengkapi profil peserta. Mulai ${opens}, bentuk tim atau bergabung dengan kode atau tautan undangan dari kaptenmu. Setelah tim berisi ${size} dan profil semua anggota lengkap, kapten mendaftarkan tim, lalu membayar biaya pendaftaran di Dashboard Peserta. Setiap anggota juga mengunggah twibbon Tech League ke Instagram, yang bisa dibuat di halaman `, { text: "Twibbon", href: leagueHref(techLeagueTwibbon.path) }, "."] },
    { topic: "pendaftaran", question: "Bagaimana cara bergabung ke tim teman?", answer: ["Minta kode undangan ke kapten timmu, lalu masukkan di kotak “Diajak teman?” di halaman Daftar, atau buka tautan undangannya. Sebelum bergabung, kamu melihat nama tim, kategori, dan kaptennya."] },
    { topic: "pendaftaran", home: true, question: "Berapa biaya pendaftarannya?", answer: feeAnswer() },
    { topic: "pendaftaran", question: "Apakah anggota tim boleh dari sekolah atau kampus berbeda?", answer: ["Boleh. Anggota tim boleh berasal dari sekolah, perguruan tinggi, jurusan, dan angkatan yang berbeda, termasuk tim gabungan siswa SMA/SMK dan mahasiswa. Susunan anggota dikunci saat registrasi ditutup."] },
    { topic: "pendaftaran", question: "Bolehkah ikut lebih dari satu kategori?", answer: ["Tidak. Setiap peserta hanya boleh tergabung dalam satu tim, di satu kategori."] },
    { topic: "pendaftaran", question: "Bolehkah tim didampingi mentor?", answer: ["Boleh. Tim boleh didampingi mentor atau guru/dosen pembimbing, yang tidak dihitung sebagai anggota tim."] },
    { topic: "lomba", question: "Apa saja kategorinya?", answer: ["Ada tiga: ", ...leagueCategories.flatMap((category, index): FaqPart[] => [index ? (index === leagueCategories.length - 1 ? ", dan " : ", ") : "", { text: category.name, href: categoryHref(category) }]), ". Setiap tim terdaftar di satu kategori, dan tiap kategori punya halaman dengan penjelasan lengkapnya."] },
    { topic: "lomba", question: "Masalah apa yang bisa diangkat?", answer: [`Tidak ada kasus dari panitia. Peserta memilih masalah sendiri sesuai tema “${leagueTheme}” dan wajib menetapkan satu masalah utama. Agen AI wajib menjadi bagian nyata dari solusinya, dengan kendali dan keputusan akhir tetap di tangan manusia; kriteria agen AI tiap kategori ada di halaman kategorinya.`] },
    { topic: "lomba", home: true, question: "Apa yang dikumpulkan?", answer: [`Tergantung kategorinya. ${deliverables} Semuanya diunggah di Dashboard Peserta paling lambat ${deadline}, lalu finalis menambahkan pitch deck.`] },
    { topic: "lomba", question: "Bolehkah memakai AI saat mengerjakan karya?", answer: ["Boleh, sebagai alat bantu, dan wajib dideklarasikan di ", { text: "Surat Pernyataan Orisinalitas", href: originalityTemplate.href }, ". Isi karya tetap menjadi tanggung jawab tim."] },
    { topic: "lomba", question: "Bolehkah mengajukan karya yang pernah dibuat?", answer: ["Boleh, selama karya itu belum pernah memenangi kompetisi tingkat mana pun, disesuaikan dengan tema Tech League, dan dideklarasikan di Surat Pernyataan Orisinalitas."] },
    { topic: "lomba", question: "Bagaimana jika terlambat mengumpulkan karya?", answer: [`Dashboard Peserta menutup unggahan otomatis pada ${deadline}, dan karya yang belum terunggah tidak diterima, kecuali ada gangguan Dashboard Peserta yang diakui panitia. Karya terkunci sejak batas itu dan tidak bisa direvisi.`] },
    { topic: "lomba", home: true, question: "Apakah lombanya daring?", answer: [`Ya. Dari pendaftaran sampai final pada ${dayLabel(final.start)}, yang berlangsung lewat Zoom, semuanya daring. Hanya awarding dan talk show pada ${dayLabel(awarding.start)} yang luring; tempatnya diumumkan kemudian.`] },
    { topic: "lomba", question: "Bagaimana finalis dan pemenang dipilih?", answer: [`Juri menilai semua karya pada seleksi preliminary, ${rangeLabel(preliminary.start, preliminary.end)}. Lima finalis tiap kategori diumumkan ${dayLabel(finalists.start)}, lalu mempresentasikan karyanya di hadapan juri pada final ${dayLabel(final.start)}. Pemenang diumumkan ${dayLabel(winners.start)}. Kriteria dan bobot penilaiannya ada di halaman tiap kategori.`] },
    { topic: "lomba", question: "Apa hadiahnya?", answer: ["Juara 1, 2, dan 3 serta Juara Favorit di tiap kategori mendapat uang pembinaan dan sertifikat."] },
    { topic: "lomba", question: "Ada juara favorit?", answer: [`Ada. Pada ${rangeLabel(vote.start, vote.end)}, poster lima finalis tiap kategori divoting di `, { text: "Instagram @gdgoc.ipb", href: communityLinks.instagram }, "."] },
    { topic: "lainnya", question: "Apakah panitia menanggung biaya ke awarding?", answer: ["Tidak. Biaya perjalanan, penginapan, dan konsumsi ditanggung peserta. Tim pemenang wajib mengirim minimal satu perwakilan ke awarding; tanpa perwakilan, hadiahnya hangus."] },
    { topic: "lainnya", question: "Di mana aturan lengkapnya?", answer: [...rules, ...rubric] },
    { topic: "lainnya", question: "Saya punya pertanyaan lain.", answer: urls.helpdeskUrl ? ["Tanyakan lewat ", { text: "helpdesk Tech League", href: urls.helpdeskUrl }, "."]
      : ["Laporkan lewat menu ", { text: "Bantuan di Dashboard Peserta", href: leagueHref("/peserta/bantuan") }, ", atau hubungi narahubung kategorimu lewat WhatsApp: ", ...contacts, ". Kabar terbaru ada di ", { text: "Instagram @gdgoc.ipb", href: communityLinks.instagram }, "."] },
  ];
}

export const techLeagueFaq = leagueFaq(techLeague);
