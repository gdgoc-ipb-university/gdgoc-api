import { leagueHref } from "./league";
import type { LeagueTrack } from "./league-team";
import type { techLeague } from "./tech-league";

export type LeagueCategoryName = (typeof techLeague.categories)[number];

/**
 * Who may enter, the guidebooks' rule (Program & Development); chapter membership is not part of it. "di Indonesia" was
 * dropped on 8 December 2026 (P&D, #799), so it no longer limits entrants to schools and campuses in Indonesia.
 */
export const leagueEntrants = "siswa aktif SMA/SMK sederajat dan mahasiswa aktif D3, D4, atau S1";

type Criterion = { aspect: string; weight: number; detail?: string };
/** A stage's judging: its aspects by weight, in parts where the guidebook splits it, and how the parts combine. */
export type LeagueJudging = { parts: readonly { name?: string; items: readonly Criterion[] }[]; note?: string };
type Category = {
  slug: string; number: string; name: LeagueCategoryName; summary: string; lead: string; background: string; description: string;
  goals: readonly string[]; track: LeagueTrack; final: string; theme: string; agentHeading?: string; agentRules: readonly { title: string; text: string }[];
  criteria: { preliminary: LeagueJudging; final: LeagueJudging; note?: string };
  contact: { name: string; phone: string }; templates: readonly { label: string; href: string }[];
};

// The templates are the guidebooks' "Tautan Penting", at the short links Program & Development give there (#656), so
// they can point one at a new document without a change here. Their titles and order are P&D's revision of 7 December
// 2026 (#656).
/** P&D's view-only berkas folder, where the withdrawal letters are (`league-withdrawal.ts`). */
export const berkasFolder = "https://ipb.link/berkas-tech-league";
/** The statement of originality every team fills in. */
export const originalityTemplate = { label: "Template Surat Pernyataan Orisinalitas", href: "https://ipb.link/orisinalitas-tech-league" } as const;
/** The proposal's cover, which every category's proposal uses. */
export const coverTemplate = { label: "Template Cover Proposal", href: "https://ipb.link/cover-proposal-tech-league" } as const;

/**
 * The three categories (#549, #559). `summary` is the proposals' one line (Partnership, 5 December 2026), which the
 * partner page and the other categories' cards show. Everything else is Program & Development's guidebooks word for
 * word, as in the editions P&D shared in their guidebook folder on 7 December 2026 (#656), so the page and the
 * guidebook a team downloads say the same thing: `lead` is the first sentence of "Deskripsi Kegiatan", `background`,
 * `description` and `goals` are "Latar Belakang", "Deskripsi Kegiatan" and "Tujuan", `theme`, `agentHeading` and
 * `agentRules` are "Tentang Tema", `final` is from "Ketentuan Karya Tahap Final", `criteria` is "Kriteria Penilaian" in
 * the guidebook's order with each aspect's indicators as `detail`, and `contact` and `templates` are "Narahubung" and
 * "Tautan Penting". What a team hands in is `leagueWorks[track]` (`src/lib/league-submission.ts`), the same list
 * Dashboard Peserta's Karya takes. Each has a page of its own at `/kategori/<slug>`; `number` is its place in the
 * proposals. The order is `techLeague.categories`.
 */
export const leagueCategories = [
  {
    slug: "software-development",
    number: "01",
    name: "Software Development",
    track: "software",
    summary: "Aplikasi atau perangkat lunak untuk menyelesaikan masalah di sekitar.",
    lead: "Peserta membentuk tim beranggotakan 2–4 orang untuk menganalisis problem statement, merancang arsitektur sistem dan batas interaksi agen-manusia (human-in-the-loop), membangun produk perangkat lunak utuh, serta menyusun proposal teknis, poster, dan video demonstrasi selama periode pengerjaan.",
    background: "Pergeseran lanskap digital menuntut perangkat lunak tidak hanya bersifat reaktif, melainkan proaktif dalam membantu produktivitas manusia. Cabang Software Development hadir sebagai ruang implementasi nyata bagi developer pelajar SMA/SMK sederajat maupun mahasiswa untuk merancang solusi rekayasa modern yang relevan dengan kebutuhan industri.",
    description: "Peserta membentuk tim beranggotakan 2–4 orang untuk menganalisis problem statement, merancang arsitektur sistem dan batas interaksi agen-manusia (human-in-the-loop), membangun produk perangkat lunak utuh, serta menyusun proposal teknis, poster, dan video demonstrasi selama periode pengerjaan. Lima tim terbaik melaju ke babak Final untuk mempresentasikan dan mendemonstrasikan karyanya secara langsung di hadapan dewan juri.",
    goals: [
      "Menguji kecakapan teknis peserta dalam membangun aplikasi berskala produksi yang mengintegrasikan agen AI.",
      "Mendorong lahirnya solusi digital yang teruji dari aspek stabilitas, skalabilitas, dan keamanan data.",
      "Menghasilkan artefak perangkat lunak yang layak dipublikasikan sebagai portofolio profesional peserta.",
    ],
    final: "Pada Tahap Final, 5 tim finalis mengumpulkan Pitch Deck serta melakukan pemaparan materi dan demonstrasi langsung (live demo) di hadapan dewan juri. Karya yang dikumpulkan pada batas waktu Tahap Preliminary (6 Januari 2027 pukul 23.59 WIB) bersifat final dan dikunci, finalis hanya diperkenankan menyusun pitch deck tanpa mengubah arsitektur, kode program, maupun fitur inti aplikasi. Pitch deck diunggah melalui Dashboard Peserta sebelum 16 Januari 2027 pukul 23.59 WIB.",
    theme: "Dalam konteks kompetisi ini, solusi yang dirancang wajib mengintegrasikan agen AI dengan kriteria teknis sebagai berikut:",
    agentRules: [
      { title: "Bukan Sekadar Model/Chatbot Respons Teks (Beyond Text Generation)", text: "Sistem bukan sekadar antarmuka tanya-jawab (prompt-response wrapper) yang hanya mengembalikan teks tanpa memicu proses komputasi atau aksi sistem lanjutan." },
      { title: "Kemampuan Eksekusi Aksi (Tool Calling / Action Execution)", text: "Agen AI wajib dirancang mampu berinteraksi dengan lingkungannya secara terprogram, seperti memanggil API internal/eksternal, melakukan kueri ke basis data, membaca/menulis berkas, atau memicu webhook layanan pihak ketiga untuk menyelesaikan tujuan pengguna." },
      { title: "Perencanaan dan Siklus Otonomi (Reasoning & Task Decomposition)", text: "Agen memiliki logika untuk menerima instruksi tingkat tinggi dari pengguna, memecahnya menjadi tahapan kerja (sub-tasks), dan mengeksekusinya secara berurutan atau adaptif." },
      { title: "Kendali Manusia (Human-in-the-Loop)", text: "Sistem wajib memiliki gerbang persetujuan (approval gate/checkpoint). Manusia bertindak sebagai penentu tujuan akhir dan validator keputusan kritis (misalnya otorisasi transaksi, modifikasi data sensitif, atau pemicu aksi eksternal berisiko) sebelum aksi tersebut dieksekusi secara permanen oleh agen." },
    ],
    criteria: {
      preliminary: { parts: [{ items: [
        { aspect: "Implementasi Agen AI & Kolaborasi Manusia", weight: 25, detail: "Kemampuan tool calling/action execution, otonomi eksekusi tugas, serta batasan kendali manusia yang jelas dan teruji melalui video demonstrasi dan pengujian mandiri pada tautan deployment" },
        { aspect: "Fungsionalitas & Kualitas Teknis Produk", weight: 20, detail: "Kestabilan aplikasi (Web/Mobile/Desktop); pembuktian alur kerja end-to-end pada video demonstrasi; kualitas repositori kode (README, struktur, dokumentasi); kelengkapan fitur utama" },
        { aspect: "Identifikasi Masalah & Nilai Solusi", weight: 20, detail: "Ketajaman analisis masalah di sektor ekonomi digital, ketepatan target satu pelanggan utama, serta orisinalitas dan keunggulan solusi dibanding sistem eksisting" },
        { aspect: "Arsitektur Sistem & Rekayasa Teknis", weight: 15, detail: "Kejelasan dan kelogisan arsitektur pada proposal teknis, ketepatan pemilihan tech stack, serta integrasi API atau model AI yang efisien" },
        { aspect: "Rancangan UI/UX & Visual Poster", weight: 10, detail: "Kemudahan penggunaan (usability), konsistensi desain antarmuka, kejelasan informasi dan estetika poster karya, serta kelengkapan QR code menuju preview karya" },
        { aspect: "Potensi Dampak & Keberlanjutan", weight: 10, detail: "Manfaat terukur bagi pengguna sasaran serta kejelasan peta jalan (roadmap) pengembangan produk pasca-kompetisi" },
      ] }], note: "Evaluasi berbasis berkas: Proposal, Tautan Repository, Link Project, Video Demonstrasi, Poster, dan Lembar Orisinalitas." },
      final: { parts: [{ items: [
        { aspect: "Demonstrasi Live & Eksekusi Agen AI", weight: 30, detail: "Keberhasilan live demo tanpa kendala, keandalan eksekusi tugas otonom agen AI, dan responsivitas kendali manusia (human-in-the-loop)" },
        { aspect: "Penguasaan Teknis & Tanya Jawab", weight: 25, detail: "Kedalaman pemahaman arsitektur dan algoritma, kepemilikan kode sumber (code ownership), serta ketepatan menjawab pertanyaan teknis dewan juri" },
        { aspect: "Fungsionalitas & Stabilitas Aplikasi", weight: 20, detail: "Performa dan kinerja saat diuji langsung, ketahanan penanganan kesalahan (error handling), dan kelancaran alur kerja ujung ke ujung" },
        { aspect: "Kualitas Presentasi & Pitch Deck", weight: 15, detail: "Kejelasan struktur materi, efektivitas visual pitch deck, kelengkapan deklarasi AI/library, serta ketepatan manajemen waktu pemaparan (10 menit)" },
        { aspect: "UI/UX & Kesiapan Pengguna", weight: 10, detail: "Kemudahan navigasi antarmuka saat didemonstrasikan serta tingkat kesiapan solusi untuk diaplikasikan secara nyata" },
      ] }], note: "Evaluasi berbasis pemaparan pitch deck, live demo aplikasi, dan sesi tanya jawab dewan juri." },
    },
    contact: { name: "Cetta Ananta Maulana", phone: "+6281221939403" },
    templates: [originalityTemplate, coverTemplate],
  },
  {
    slug: "ui-ux-design",
    number: "02",
    name: "UI/UX Design",
    track: "uiux",
    summary: "Antarmuka dan pengalaman pengguna berbasis riset.",
    lead: "UI/UX Competition merupakan kompetisi perancangan antarmuka dan pengalaman pengguna yang mengangkat permasalahan nyata sebagai dasar pengembangan solusi digital.",
    background: "Perkembangan teknologi Artificial Intelligence (AI), khususnya Agentic AI, membuka peluang baru dalam pengembangan solusi digital. Kolaborasi manusia dan AI memungkinkan terciptanya produk yang lebih adaptif dan efisien. Dalam penerapannya, diperlukan perancangan UI/UX yang mampu menghadirkan pengalaman pengguna yang intuitif, fungsional, dan sesuai kebutuhan. Oleh karena itu, Tech League 2026 menghadirkan UI/UX Competition sebagai wadah bagi pelajar dan mahasiswa untuk mengembangkan inovasi desain digital sesuai tema \"Agentic Era: Human-AI Collaboration in the Digital Economy\".",
    description: "UI/UX Competition merupakan kompetisi perancangan antarmuka dan pengalaman pengguna yang mengangkat permasalahan nyata sebagai dasar pengembangan solusi digital. Kompetisi dilaksanakan secara berkelompok dengan jumlah anggota 2–4 orang, termasuk satu orang yang bertugas sebagai ketua tim. Kompetisi terdiri atas dua tahap, yaitu Preliminary dan Final. Pada tahap Preliminary, peserta menyusun Proposal, Link Prototype Figma, Poster, dan Lembar Orisinalitas, sedangkan pada tahap Final, finalis mempresentasikan dan mendemonstrasikan hasil rancangan yang telah dikumpulkan pada tahap Preliminary di hadapan dewan juri.",
    goals: [
      "Mendorong kreativitas dan inovasi dalam perancangan solusi digital.",
      "Mengembangkan kemampuan peserta dalam menerapkan prinsip UI/UX.",
      "Mendorong pemanfaatan AI sebagai bagian dari inovasi produk digital.",
      "Meningkatkan kemampuan analisis masalah dan kebutuhan pengguna.",
      "Menghasilkan rancangan produk digital yang inovatif dan berpotensi diimplementasikan.",
    ],
    final: "Pada Tahap Final, lima tim finalis mengumpulkan Pitch Deck serta melakukan pemaparan materi dan demonstrasi prototipe di hadapan dewan juri. Karya yang telah dikumpulkan pada Tahap Preliminary menjadi dasar penilaian dan tidak diperkenankan untuk diubah substansi utamanya. Pitch Deck diunggah melalui Dashboard Peserta sebelum 16 Januari 2027 pukul 23.59 WIB.",
    theme: "Tema ini berfokus pada pemanfaatan AI Agent sebagai agen cerdas yang mampu memahami instruksi, mengambil keputusan, dan menjalankan tugas secara mandiri untuk membantu manusia dalam menyelesaikan berbagai permasalahan di era ekonomi digital. Peserta diharapkan mampu mengeksplorasi integrasi AI Agent ke dalam produk digital melalui perancangan antarmuka dan pengalaman pengguna yang memungkinkan interaksi, kolaborasi, serta pembagian peran antara manusia dan agen AI. Dalam penerapannya, manusia tetap berperan sebagai pengarah dan pengendali, sementara AI Agent bertindak sebagai mitra yang mendukung otomatisasi dan pengambilan keputusan.",
    agentHeading: "Kriteria Wajib AI Agent pada UI/UX",
    agentRules: [
      { title: "AI Agent Integration", text: "Integrasi AI Agent sebagai bagian inti dari fitur dan fungsionalitas produk digital." },
      { title: "Agentic User Experience", text: "Perancangan pengalaman pengguna yang memungkinkan AI Agent memahami kebutuhan, memberikan rekomendasi, dan menjalankan tugas secara proaktif." },
      { title: "Human-AI Collaboration", text: "Kolaborasi manusia dan AI Agent melalui pendekatan Human-in-the-Loop, kendali dan keputusan akhir tetap berada pada manusia." },
    ],
    criteria: {
      preliminary: { parts: [
        { name: "Penilaian Proposal", items: [
          { aspect: "Identifikasi dan relevansi masalah", weight: 20 },
          { aspect: "Inovasi dan novelty solusi", weight: 25 },
          { aspect: "Kesesuaian solusi dengan tema kompetisi", weight: 20 },
          { aspect: "Analisis pengguna dan kebutuhan", weight: 15 },
          { aspect: "Kelayakan dan potensi implementasi", weight: 20 },
        ] },
        { name: "Penilaian Design UI/UX", items: [
          { aspect: "User Experience (UX) dan User Flow", weight: 25 },
          { aspect: "User Interface (UI) dan Visual Design", weight: 20 },
          { aspect: "Usability dan Accessibility", weight: 20 },
          { aspect: "Konsistensi dan Design System", weight: 15 },
          { aspect: "Kreativitas dan Inovasi Desain", weight: 20 },
        ] },
      ], note: "Penilaian tahap Preliminary ditentukan berdasarkan rata-rata nilai Proposal dan rancangan UI/UX yang diperoleh setiap tim. Masing-masing komponen penilaian memiliki bobot yang sama, yaitu 50%, sehingga nilai akhir Preliminary dihitung dari penjumlahan nilai Proposal dan nilai UI/UX yang kemudian dibagi dua. Hasil perhitungan tersebut menjadi dasar penentuan lima tim dengan nilai tertinggi untuk melaju ke tahap Final." },
      final: { parts: [{ items: [
        { aspect: "Sistematika dan Kejelasan Penyampaian", weight: 15 },
        { aspect: "Ketepatan dan Kualitas Argumentasi dalam Menjawab Pertanyaan", weight: 30 },
        { aspect: "User Experience dan Kualitas Demonstrasi Prototipe", weight: 30 },
        { aspect: "Kesesuaian Implementasi Prototipe dengan Proposal", weight: 15 },
        { aspect: "Ketepatan Waktu Presentasi", weight: 10 },
      ] }] },
      note: "Pemenang ditentukan berdasarkan akumulasi nilai Tahap Preliminary sebesar 60% dan Tahap Final sebesar 40%.",
    },
    contact: { name: "Rifqi Adli Hernawan", phone: "+6282226234351" },
    templates: [originalityTemplate, coverTemplate, { label: "Template Proposal UIUX", href: "https://ipb.link/proposal-uiux-tech-league" }],
  },
  {
    slug: "business-plan",
    number: "03",
    name: "Business Plan",
    track: "business",
    summary: "Rencana bisnis berbasis teknologi dan AI untuk kebutuhan pasar.",
    lead: "Peserta membentuk tim beranggotakan 2–4 orang untuk menganalisis peluang atau masalah, memvalidasi kebutuhan pelanggan, dan merancang model bisnis yang memadukan peran manusia dan agen AI.",
    background: "Perkembangan agen AI mengubah cara usaha beroperasi. Pekerjaan yang dulu sepenuhnya dikerjakan manusia, seperti melayani pelanggan, mengelola pesanan, dan menyusun laporan, kini dapat dijalankan bersama agen AI. Perubahan ini membuka peluang usaha baru dan efisiensi biaya. Namun, peluang tersebut baru bermakna jika pelanggannya jelas, kebutuhannya tervalidasi, dan usahanya layak secara finansial. Cabang Business Plan hadir sebagai ruang bagi pelajar dan mahasiswa untuk menguji gagasan usaha yang memadukan peran manusia dan AI, mulai dari analisis peluang hingga perhitungan kelayakan.",
    description: "Peserta membentuk tim beranggotakan 2–4 orang untuk menganalisis peluang atau masalah, memvalidasi kebutuhan pelanggan, dan merancang model bisnis yang memadukan peran manusia dan agen AI. Selama periode pengerjaan, tim menyusun Proposal, Business Model Canvas (BMC), Proyeksi Keuangan untuk horizon 3 tahun, Poster, dan Lembar Orisinalitas. Lima tim terbaik melaju ke babak Final untuk mempresentasikan pitch deck dan mempertahankan asumsi bisnisnya melalui tanya jawab di hadapan dewan juri.",
    goals: [
      "Menguji kemampuan peserta mengidentifikasi peluang, memvalidasi kebutuhan pelanggan, dan merancang model bisnis berbasis kolaborasi manusia dan AI.",
      "Mendorong lahirnya gagasan usaha yang layak secara finansial, dengan asumsi yang transparan dan dapat dipertanggungjawabkan.",
      "Menghasilkan rencana bisnis yang layak dikembangkan lebih lanjut dan dapat menjadi portofolio peserta.",
    ],
    final: "Pada Tahap Final, finalis mengumpulkan pitch deck sebagai bahan presentasi di hadapan dewan juri. Pitch deck merupakan ringkasan dan penyajian kembali dari Proposal, Business Model Canvas, dan Proyeksi Keuangan yang telah dikumpulkan pada Tahap Preliminary. Dalam penyusunannya, finalis hanya diperkenankan menyempurnakan tampilan visual dan sistematika penyampaian materi tanpa mengubah substansi, data, proyeksi keuangan, maupun asumsi bisnis yang telah dikumpulkan pada Tahap Preliminary. Pitch deck diunggah melalui Dashboard Peserta sebelum 16 Januari 2027 pukul 23.59 WIB.",
    theme: "Panitia tidak menetapkan kasus tertentu, sehingga peserta bebas memilih masalah atau peluang selama sesuai dengan tema. Setiap tim wajib menetapkan satu masalah utama, satu pelanggan utama, hipotesis yang jelas, dan ukuran keberhasilan usahanya. Dalam konteks kompetisi ini, usaha yang dirancang wajib menempatkan agen AI sebagai bagian nyata dari proposisi nilai atau operasional bisnis, dengan minimal satu tugas inti dijalankan oleh agen AI, dan memenuhi kriteria berikut:",
    agentRules: [
      { title: "Bukan Sekadar Label AI (Beyond the AI Buzzword)", text: "Usaha tidak cukup hanya menyebut diri \"berbasis AI\". Tim harus menjelaskan pekerjaan apa yang dikerjakan agen AI dan mengapa pekerjaan itu tidak cukup ditangani aplikasi biasa atau tenaga manusia saja." },
      { title: "Peran Agen AI yang Jelas (Agent Role Definition)", text: "Tim menjelaskan tugas yang dieksekusi agen AI, misalnya memproses pesanan, menindaklanjuti pelanggan, menyusun laporan, atau mengoordinasikan pemasok, serta bagaimana tugas itu menambah nilai bagi pelanggan atau menekan biaya." },
      { title: "Kendali Manusia dan Kepentingan Para Pihak (Human-in-the-Loop)", text: "Manusia menentukan tujuan akhir serta memutuskan kompromi ketika kepentingan para pihak berbenturan, sedangkan agen AI menjalankan tugas dalam mandat yang jelas. Tim menjelaskan di titik mana persetujuan manusia diperlukan, siapa yang bertanggung jawab atas hasil kerja agen, dan bagaimana data pelanggan dilindungi." },
    ],
    criteria: {
      preliminary: { parts: [{ items: [
        { aspect: "Inovasi dan Orisinalitas", weight: 10, detail: "Tingkat kebaruan ide, keunikan solusi, serta diferensiasi dari kompetitor" },
        { aspect: "Value Proposition", weight: 10, detail: "Kejelasan nilai yang ditawarkan kepada pelanggan dan relevansinya terhadap kebutuhan pasar" },
        { aspect: "Peran Agen AI dan Kolaborasi Manusia-AI", weight: 20, detail: "Kejelasan tugas inti dan alur kerja agen AI, alasan agen AI dibutuhkan, pembagian tanggung jawab dan titik persetujuan manusia, mekanisme pengawasan, serta perlindungan data pelanggan" },
        { aspect: "Analisis Pasar dan Kompetitor", weight: 15, detail: "Pemahaman mendalam terhadap pasar sasaran, ukuran pasar, tren, serta analisis kompetitor" },
        { aspect: "Model Bisnis dan Strategi", weight: 15, detail: "Kejelasan model bisnis, strategi pemasaran, operasional, dan rencana implementasi" },
        { aspect: "Proyeksi Keuangan", weight: 15, detail: "Kualitas perencanaan keuangan, kelayakan finansial, dan proyeksi pertumbuhan usaha" },
        { aspect: "Dampak dan Keberlanjutan", weight: 10, detail: "Dampak positif bisnis terhadap masyarakat, ekonomi, dan/atau lingkungan" },
        { aspect: "Risiko dan Mitigasi", weight: 5, detail: "Ketepatan identifikasi risiko utama, serta kejelasan cara menanganinya" },
      ] }] },
      final: { parts: [{ items: [
        { aspect: "Isi dan logika bisnis", weight: 30, detail: "Kejelasan masalah, solusi, peran agen AI dan kendali manusia, model bisnis, kelayakan keuangan, serta konsistensi dengan proposal, BMC, dan model keuangan" },
        { aspect: "Menjawab pertanyaan dan mempertahankan argumen", weight: 30, detail: "Ketepatan jawaban, kemampuan menjelaskan dasar argumen dan angka, dan kemampuan mengakui keterbatasan" },
        { aspect: "Presentasi verbal dan nonverbal", weight: 20, detail: "Kejelasan penyampaian, alur, penguasaan materi, kekompakan tim, dan kepercayaan diri" },
        { aspect: "Kreativitas, visual, dan relevansi materi", weight: 15, detail: "Kerapian dan daya tarik visual, serta kesesuaian slide dengan pesan yang disampaikan" },
        { aspect: "Manajemen waktu", weight: 5, detail: "Ketepatan memakai durasi presentasi" },
      ] }] },
    },
    contact: { name: "Radithya Dhiyaurrahman", phone: "+628211899027" },
    templates: [
      originalityTemplate,
      coverTemplate,
      { label: "Template Proposal BPC", href: "https://ipb.link/proposal-bpc-tech-league" },
      { label: "Template Business Model Canvas", href: "https://ipb.link/bmc-tech-league" },
      { label: "Template Model Keuangan", href: "https://ipb.link/modeluang-tech-league" },
    ],
  },
] as const satisfies readonly Category[];

/** What each place wins in every category, the guidebooks' "Prize Pool" word for word. */
export const leaguePrizes = [
  { place: "Juara 1", prize: "Uang pembinaan + Sertifikat + Piala" },
  { place: "Juara 2", prize: "Uang pembinaan + Sertifikat + Piala" },
  { place: "Juara 3", prize: "Uang pembinaan + Sertifikat + Piala" },
  { place: "Juara Favorit", prize: "Uang pembinaan + Sertifikat" },
] as const;

/** The theme every category answers, from the guidebooks. */
export const leagueTheme = "Agentic Era: Human-AI Collaboration in the Digital Economy";

/** What a category hands in, as a phrase mid-sentence: "proposal teknis", keeping "UI/UX" and "Business Model Canvas". */
export function workLabel(label: string) {
  return label === "Business Model Canvas" ? label : label.split(" ").map((word) => /^[A-Z][a-z]/.test(word) ? word.charAt(0).toLowerCase() + word.slice(1) : word).join(" ");
}

/** A phone number as a WhatsApp chat link. */
export const whatsapp = (phone: string) => `https://wa.me/${phone.replace(/\D/g, "")}`;

export type LeagueCategory = (typeof leagueCategories)[number];

/** A category's page on the league host, or under /league on the main host. */
export const categoryHref = (category: Pick<LeagueCategory, "slug">) => leagueHref(`/kategori/${category.slug}`);

/** The category with this name, which `techLeague.categories` and `leagueCategories` share. */
export const categoryNamed = (name: LeagueCategoryName) => leagueCategories.find((category) => category.name === name)!;

/** "a, b, dan c" (or "atau"), the way the answers list things. */
export function listLabel(items: readonly string[], and: "dan" | "atau" = "dan") {
  return items.length < 3 ? items.join(` ${and} `) : `${items.slice(0, -1).join(", ")}, ${and} ${items[items.length - 1]}`;
}
