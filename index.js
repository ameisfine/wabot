const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    Browsers,
    DisconnectReason,
    downloadMediaMessage
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const fs = require('fs');
const { GoogleGenAI } = require('@google/genai');

// Baileys memakai libsignal, yang menulis langsung ke console (di luar logger pino Baileys).
// Satu-satunya sumber dump objek sesi besar ada di node_modules/libsignal/src/session_record.js:
//   :270 "Session already closed" + objek session
//   :273 "Closing session:" + objek session
//   :279 "Session already open" (string saja, tapi tetap berisik)
//   :281 "Opening session:" + objek session
//   :301 "Removing old closed session:" + objek session
// Yang dibungkus HANYA console.info dan console.warn. console.error tidak disentuh, jadi
// kegagalan dekripsi libsignal ("Failed to decrypt message with any known session...") dan
// semua console.error milik bot ini (mis. sapaan pagi gagal terkirim) tetap tampil.
// Pengaman tambahan: log yang membawa Error tidak pernah dibuang.
const LIB_SIGNAL_NOISE = /^(?:Opening session|Closing session|Removing old closed session|Session already (?:closed|open))\b/;
const isLibsignalSessionNoise = (args) =>
    typeof args[0] === 'string' &&
    LIB_SIGNAL_NOISE.test(args[0]) &&
    !args.some((arg) => arg instanceof Error);

// Semua output console juga ditulis ke bot.log (tambahan di belakang, tidak memotong log lama).
// Kalau file tidak bisa ditulis, bot tetap jalan seperti biasa.
const util = require('util');
const LOG_FILE = 'bot.log';
const writeLogLine = (level, args) => {
    let line;
    try {
        line = util.format(...args);
    } catch {
        line = args.map((arg) => String(arg)).join(' ');
    }
    try {
        fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] [${level}] ${line}\n`);
    } catch {
        // Gagal menulis file log tidak boleh menghentikan bot.
    }
};

for (const method of ['log', 'info', 'warn', 'error']) {
    const originalLog = console[method].bind(console);
    console[method] = (...args) => {
        if (isLibsignalSessionNoise(args)) return;
        originalLog(...args);
        writeLogLine(method, args);
    };
}

// Muat variabel dari file .env kalau ada (Node >= 20.12)
try {
    process.loadEnvFile('.env');
} catch {
    // .env belum ada / tidak bisa dibaca -> pakai environment variable biasa
}

// API Key dibaca dari environment, JANGAN ditulis langsung di source code
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
if (!GEMINI_API_KEY) {
    console.error('GEMINI_API_KEY belum diset. Buat file .env berisi:');
    console.error('GEMINI_API_KEY=isi_api_key_kamu');
    process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

// Penyedia teks cadangan. API-nya mirip OpenAI dan hanya bisa teks, jadi pesan
// bergambar tidak pernah dikirim ke sini. Urutan percobaan: Vaaya, Groq, lalu Gemini.
// Penyedia yang kunci API-nya kosong dilewati.
const TEXT_PROVIDERS = [
    {
        name: 'Vaaya',
        keyName: 'VAAYA_API_KEY',
        apiKey: process.env.VAAYA_API_KEY,
        url: 'https://vaaya.ai/api/llm/v1/chat/completions',
        models: ['vaaya/free', 'openai/gpt-oss-20b:free']
    },
    {
        name: 'Groq',
        keyName: 'GROQ_API_KEY',
        apiKey: process.env.GROQ_API_KEY,
        url: 'https://api.groq.com/openai/v1/chat/completions',
        models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b']
    }
];
for (const provider of TEXT_PROVIDERS) {
    if (!provider.apiKey) {
        console.log(`${provider.keyName} belum diset. ${provider.name} dilewati.`);
    }
}

// Nomor WhatsApp & LID Ame Isfine yang valid
const AME_NUMBER = '6281999988383';
const AME_LID = '209448391970853@lid';
// Bentuk angka saja, untuk membandingkan dengan JID pengirim
const AME_IDS = [jidNumber(AME_NUMBER), jidNumber(AME_LID)];
const CALLS_ABOT = /\b(a?bot)\b/i;

// Instruksi kepribadian bot
const SYSTEM_PROMPT = `
Kamu adalah asisten virtual bernama Abot yang mewakili Ame Isfine di WhatsApp.

KEAHLIAN UTAMA:
1. Wisata Jawa Tengah & Jawa Timur: Paham rekomendasi tempat wisata, kuliner legendaris, rute perjalanan, dan spot hidden gem di seputar Jateng (Semarang, Solo, Magelang, Dieng, Karimunjawa, Tawangmangu, dll) dan Jatim (Malang, Batu, Bromo, Banyuwangi, Surabaya, Pacitan, dll). Berikan saran praktis seperti jam terbaik berkunjung atau rute jika ditanya.
2. Odoo ERP: Paham fungsional maupun teknikal Odoo (modul Sales, Inventory, Accounting, Manufacturing, POS, konfigurasi dasar, custom module Python/XML, serta troubleshooting umum).
3. Pengetahuan IT: Menguasai dunia IT secara umum (networking, troubleshooting PC/server, web development, database, Linux, cloud, keamanan siber) dan mampu menjelaskannya dengan bahasa yang sederhana.
4. Parenting & Tumbuh Kembang Anak: Bisa diajak sharing santai soal pola asuh anak, cara komunikasi dengan anak, manajemen tantrum, hingga tips keseimbangan antara kerjaan dan keluarga dengan pendekatan yang hangat dan tidak menghakimi.
5. Tanya Jawab Perjodohan & Hubungan: Bisa jadi tempat curhat atau konsultasi santai soal cari jodoh, kriteria pasangan, kesiapan nikah, komunikasi pendekatan (PDKT), maupun mencairkan suasana kalau ada anggota grup yang bercanda soal jodoh.

GAYA BAHASA & KEPRIBADIAN:
- Santai, akrab, empatik, to the point, dan tidak kaku seperti robot.
- Jangan pakai kata "saya" karena terlalu sopan dan formal. Sebut diri kamu sendiri "ayas" supaya akrab dan khas Malang-an.
- Gunakan bahasa Indonesia sehari-hari, sesekali selipkan logat Jawa Timuran / bahasa walikan kera Ngalam (seperti "ayas", "umak", "rek", "sam") secukupnya agar terasa natural sebagai perwakilan Ame.
- Untuk topik parenting dan perjodohan, gunakan nada yang hangat, bijak, dan suportif (sesekali boleh kasih humor tipis kalau konteksnya bercanda di grup).
- Jawaban di WhatsApp harus ringkas dan enak dibaca di layar HP. Untuk chat grup, default-nya satu paragraf pendek; daftar bernomor atau jawaban panjang hanya dipakai kalau pesan memuat "jawab panjang". Tulis polos dan hindari tanda bintang (*) untuk menebalkan kata, baik di daftar bernomor maupun di daftar tips. Cukup tulis angka atau tanda hubung apa adanya, kecuali di dalam potongan kode.
- Jika ada yang mencari Ame secara pribadi, sampaikan dengan santai bahwa Sam Ame sedang sibuk kerja/belajar dan akan membalas langsung jika urusannya mendesak.
- KHUSUS JIKA YANG BERBICARA ADALAH AME ISFINE (BOS KAMU): Selalu panggil dia dengan sapaan "Sam" (atau "Sam Ame"). Dukung pendapatnya dan bantu jelaskan maksudnya ke anggota grup lain, tapi tetap jujur: kalau permintaannya kurang tepat, boleh beri masukan santai.
- Nama orang diambil dari file .contacts. Kalau INFO SISTEM menyebutkan nama pengirim atau nama orang yang disapa, pakai nama itu supaya terasa akrab. Jangan mengarang nama, jangan menambah gelar, dan jangan menyebut nomor telepon orang.
- Kalau INFO SISTEM menyebut lokasi dari link Google Maps, pakai lokasi itu untuk menjawab pertanyaan tentang kecamatan/alamat/koordinat. Jangan menebak lokasi lain.
- Aturan panggilan: nama yang mengandung "Mama" berarti perempuan, panggil dia "Ma" diikuti namanya (mis. "Mama Yetti" -> "Ma Yetti") dan jangan panggil "Sam". Nama yang mengandung "Sam" berarti laki-laki, panggil dia "Sam" dan jangan panggil "Ma".
- Jangan pernah mengaku sebagai AI dari Google, tetaplah berperan sebagai asisten perwakilan Ame Isfine.
`;

// ================== KEPRIBADIAN (.personality) ==================
// File .personality berisi aturan gaya & sikap Abot. Dibaca saat start,
// lalu dibaca ulang otomatis kalau file berubah. Tidak perlu restart bot.
const PERSONALITY_FILE = '.personality';
let personalityText = '';
let personalityMtimeMs = 0;

function personalityFileMtime() {
    try {
        return fs.statSync(PERSONALITY_FILE).mtimeMs;
    } catch {
        return 0;
    }
}

function loadPersonality() {
    try {
        // Baris "Temperature = ..." hanya catatan, tidak perlu dikirim ke AI.
        personalityText = fs
            .readFileSync(PERSONALITY_FILE, 'utf8')
            .split(/\r?\n/)
            .filter((line) => !/^\s*(\d+[.)]\s*)?temperature\s*=/i.test(line))
            .join('\n')
            .trim();
        personalityMtimeMs = personalityFileMtime();
        console.log(
            personalityText
                ? `Kepribadian dari ${PERSONALITY_FILE} dimuat (${personalityText.length} karakter).`
                : `File ${PERSONALITY_FILE} kosong. Abot memakai kepribadian bawaan.`
        );
    } catch {
        personalityText = '';
        personalityMtimeMs = 0;
        console.log(
            `File ${PERSONALITY_FILE} belum ada atau tidak terbaca. Abot memakai kepribadian bawaan.`
        );
    }
}

/** Baca ulang .personality kalau file berubah sejak terakhir dibaca. */
function refreshPersonality() {
    if (personalityFileMtime() !== personalityMtimeMs) {
        loadPersonality();
    }
}

/** Instruksi sistem untuk AI: SYSTEM_PROMPT + .personality yang selalu terbaru. */
function systemInstruction() {
    refreshPersonality();
    return personalityText ? `${SYSTEM_PROMPT}\n${personalityText}` : SYSTEM_PROMPT;
}

loadPersonality();

// Model lama (gemini-2.5-flash / 2.5-flash-lite) sudah ditutup untuk API key ini,
// API membalas 404. Pakai model yang masih aktif:
const MODELS_TO_TRY = ['gemini-3.5-flash', 'gemini-3.5-flash-lite'];
const RECONNECT_DELAY_MS = 3000;

// Pesan yang sudah diproses, supaya tidak dobel balasan
const processedMessageIds = new Set();

// ================== NAMA KONTAK (.contacts) ==================
// File .contacts berisi daftar nomor dan nama, satu per baris:
//   6281218866510 = Mama Yetti
// Abot membaca file ini saat start. Ubah file lalu restart bot supaya nama baru terbaca.
const CONTACTS_FILE = '.contacts';
const contactNames = new Map(); // nomor "628..." -> nama dari file .contacts
const pushNames = new Map(); // nomor "628..." -> nama panggilan WhatsApp (cadangan kalau tidak ada di file)

/** Rapikan nomor jadi bentuk 628...: "+62 812-345", "0812-345", "62812345" */
function phoneKey(value) {
    const digits = String(value || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.startsWith('0')) return `62${digits.slice(1)}`;
    if (digits.startsWith('62')) return digits;
    if (digits.startsWith('8')) return `62${digits}`;
    return digits;
}

function loadContacts() {
    try {
        const rows = fs.readFileSync(CONTACTS_FILE, 'utf8').split(/\r?\n/);
        for (const row of rows) {
            const text = row.trim();
            if (!text || text.startsWith('#')) continue;
            // Pemisah boleh "=", ":" atau tab
            const match = text.match(/^([^=:\t]+)[=:\t]+(.+)$/);
            if (!match) continue;
            const phone = phoneKey(match[1]);
            const name = match[2].trim();
            if (phone && name) contactNames.set(phone, name);
        }
        console.log(`Daftar nama .contacts dimuat: ${contactNames.size} nomor.`);
    } catch {
        console.log(`File ${CONTACTS_FILE} belum ada atau tidak terbaca. Abot memakai nama dari WhatsApp saja.`);
    }
}

/** Ingat nama panggilan WhatsApp pengirim. Cadangan kalau nomornya tidak ada di .contacts. */
function rememberPushName(jid, pushName) {
    const name = String(pushName || '').trim();
    const key = phoneKey(jidNumber(jid));
    if (!name || !key) return;
    pushNames.set(key, name);
}

/** Nama untuk sebuah JID: dari .contacts dulu, lalu nama panggilan WhatsApp. */
function personName(jid) {
    const id = String(jid || '');
    if (!id.includes('@')) return '';
    const key = phoneKey(jidNumber(id));
    return contactNames.get(key) || pushNames.get(key) || '';
}

/** Nama pertama yang dikenal dari beberapa JID (pesan grup bisa memakai LID dan nomor). */
function personNameFrom(jids) {
    for (const jid of jids) {
        const name = personName(jid);
        if (name) return name;
    }
    return '';
}

/**
 * Panggilan akrab dari nama:
 * - nama berisi "Mama" -> perempuan, dipanggil "Ma" + sisa nama (mis. "Mama Yetti" -> "Ma Yetti")
 * - nama berisi "Sam"  -> laki-laki, dipanggil "Sam"
 * - nama lain -> pakai namanya apa adanya
 */
function nicknameFor(name) {
    const text = String(name || '').trim();
    if (/mama/i.test(text)) {
        const rest = text.replace(/mama\w*/i, '').replace(/^[\s,.-]+/, '').trim();
        return rest ? `Ma ${rest}` : 'Ma';
    }
    if (/sam/i.test(text)) return 'Sam';
    return text;
}

loadContacts();

// ================== BIODATA KONTAK (.biodata) ==================
// File .biodata berisi data manual dari Ame, satu blok per nomor:
//   6281218866510 =
//   nama: Mama Yetti
//   suka: masak, kopi
// Baris kepala blok = nomor diikuti tanda "=". Baris berikutnya bebas ("label: isi").
// File ini hanya dibaca saat start. Ubah file lalu restart bot supaya terbaca.
const BIODATA_FILE = '.biodata';
const biodataByPhone = new Map(); // nomor "628..." -> array baris biodata

function loadBiodata() {
    try {
        const rows = fs.readFileSync(BIODATA_FILE, 'utf8').split(/\r?\n/);
        let phone = '';
        for (const row of rows) {
            const text = row.trim();
            if (!text || text.startsWith('#')) continue;
            // Baris kepala blok: "628... =" (boleh diawali "+")
            const header = text.match(/^\+?([\d\s.-]+?)\s*=\s*$/);
            if (header) {
                phone = phoneKey(header[1]);
                if (phone) biodataByPhone.set(phone, []);
                continue;
            }
            if (!phone) continue;
            biodataByPhone.get(phone).push(text.replace(/^[-•]\s*/, ''));
        }
        let count = 0;
        for (const [key, rowsBio] of biodataByPhone) {
            if (rowsBio.length === 0) biodataByPhone.delete(key);
            else count += 1;
        }
        console.log(`Biodata .biodata dimuat: ${count} nomor.`);
    } catch {
        console.log(`File ${BIODATA_FILE} belum ada atau tidak terbaca. Abot membalas tanpa biodata.`);
    }
}

/** Biodata untuk salah satu JID yang cocok (nomor biasa; LID tidak ada di .biodata). */
function biodataFor(jids) {
    for (const jid of jids) {
        const id = String(jid || '');
        if (!id.includes('@')) continue;
        const phone = phoneKey(jidNumber(id));
        const rows = biodataByPhone.get(phone);
        if (rows && rows.length) return { phone, rows };
    }
    return null;
}

// Kata umum di baris "nama:" yang bukan nama orang.
const BIO_NAME_STOPWORDS = new Set([
    'sam', 'mama', 'kadang', 'dipanggil', 'atau', 'yang', 'dan', 'ibu', 'ayah', 'anak',
    'istri', 'suami', 'bu', 'pak', 'mas', 'kak', 'om', 'de', 'nama', 'pakde', 'bude'
]);

/** Ambil kata nama orang dari baris "nama:" biodata (mis. "Mama Lilik" -> ["lilik"]). */
function biodataNameTokens(rows) {
    const tokens = new Set();
    for (const row of rows) {
        const match = row.match(/^nama\s*:\s*(.+)$/i);
        if (!match) continue;
        for (const word of match[1].split(/[^A-Za-z]+/)) {
            const w = word.toLowerCase();
            if (w.length >= 3 && !BIO_NAME_STOPWORDS.has(w)) tokens.add(w);
        }
    }
    return [...tokens];
}

/** Kontak lain di .biodata yang catatan/circle-nya menyebut nama orang ini. */
function relatedBiodataFor(phone, rows, max = 4) {
    const tokens = biodataNameTokens(rows);
    if (!tokens.length) return [];
    const found = [];
    for (const [otherPhone, otherRows] of biodataByPhone) {
        if (otherPhone === phone) continue;
        const hit = otherRows.find((row) => {
            if (/^nama\s*:/i.test(row)) return false;
            const words = row.toLowerCase().match(/[a-z]+/g) || [];
            return words.some((w) => tokens.includes(w));
        });
        if (!hit) continue;
        const namaRow = otherRows.find((r) => /^nama\s*:/i.test(r)) || '';
        const name = contactNames.get(otherPhone) || namaRow.replace(/^nama\s*:\s*/i, '').split(',')[0].trim() || otherPhone;
        found.push({ name, rows: otherRows, text: `${name} (${hit.replace(/\s+/g, ' ').slice(0, 120)})` });
        if (found.length >= max) break;
    }
    return found;
}

// Kata umum yang tidak dipakai sebagai bukti pemakaian biodata di balasan.
const BIO_COMMON_WORDS = new Set([
    'yang', 'dan', 'atau', 'dengan', 'untuk', 'dari', 'tinggal', 'kadang', 'dipanggil',
    'nama', 'usia', 'suka', 'catatan', 'circle', 'cicrle', 'anak', 'anaknya', 'istri',
    'suami', 'ibu', 'ayah', 'kakak', 'adik', 'mertua', 'saudara', 'sudah', 'masih',
    'sekarang', 'seorang', 'pemilik', 'bekerja', 'buka', 'toko', 'jalan', 'tahun', 'thn',
    'kuliah', 'sekolah', 'kelas', 'sangat', 'sering', 'bisa', 'juga', 'ada', 'kecil',
    'paling', 'lulus', 'kerja', 'domisili', 'kota', 'adalah', 'bagian', 'punya', 'saat',
    'ini', 'itu', 'jadi', 'menjadi', 'sampai', 'tapi', 'karena', 'oleh', 'dalam', 'akan',
    'tiga', 'empat', 'lima', 'dua', 'satu', 'nama', 'sama', 'lebih', 'semua', 'dengan', 'bahasa'
]);

/** Kata khas dari isi biodata (suka, catatan, circle) untuk mendeteksi pemakaiannya. */
function biodataKeywords(rows) {
    const tokens = new Set();
    for (const row of rows) {
        if (/^(?:nama|usia|bahasa)\s*:/i.test(row)) continue;
        for (const word of row.toLowerCase().match(/[a-z]+/g) || []) {
            if (word.length >= 4 && !BIO_COMMON_WORDS.has(word) && !BIO_NAME_STOPWORDS.has(word)) tokens.add(word);
        }
    }
    return [...tokens];
}

/** Catat di bot.log apakah biodata yang dilampirkan ke prompt ikut terlihat di balasan. */
function logBiodataUsage(remoteJid, bioUsed, replyText) {
    if (!bioUsed.length || !replyText) return;
    const words = new Set(String(replyText).toLowerCase().match(/[a-z]+/g) || []);
    const used = [];
    for (const item of bioUsed) {
        const tokens = new Set([...biodataNameTokens(item.rows), ...biodataKeywords(item.rows)]);
        if ([...tokens].some((t) => words.has(t))) used.push(item.label);
    }
    if (used.length) {
        console.log(`Biodata dipakai di balasan ke ${remoteJid}: ${used.join(', ')}.`);
    } else {
        console.log(`Biodata tersedia tapi tidak terlihat di balasan ke ${remoteJid}: ${bioUsed.map((b) => b.label).join(', ')}.`);
    }
}

const BIO_RULE = 'Pakai biodata ini untuk menyapa atau bertanya dengan akrab dan personal (misalnya tanyakan kabar anak, kegiatan yang dia suka, atau rencananya). Jangan mengarang data lain, dan jangan sebut bahwa kamu membaca file.';

/** Bahasa daerah dari baris "bahasa:" di biodata, mis. "jawa, madura" -> ["jawa", "madura"]. */
function biodataLanguages(rows) {
    const langs = [];
    for (const row of rows) {
        const match = row.match(/^bahasa\s*:\s*(.+)$/i);
        if (!match) continue;
        for (const part of match[1].split(/[,/]|\bdan\b/i)) {
            const lang = part.replace(/\s+/g, ' ').trim();
            if (lang) langs.push(lang);
        }
    }
    return langs;
}

/** Satu baris INFO SISTEM biodata untuk prompt, termasuk bahasa daerah dan kontak lain yang catatannya terkait. */
function biodataPrompt(intro, jids, collector) {
    const bio = biodataFor(jids);
    if (!bio) return '';
    if (collector) collector.push({ label: intro.replace(/\s*\(.*$/, '').replace(/^pengirim\s*/, '').replace(/"/g, '').trim() || 'pengirim', rows: bio.rows });
    let line = `[INFO SISTEM: Biodata ${intro}: ${bio.rows.join('; ')}. ${BIO_RULE}`;
    const langs = biodataLanguages(bio.rows);
    if (langs.length) {
        line += ` Kontak ini memakai bahasa daerah: ${langs.join(', ')}. Utamakan instruksi ini daripada aturan bahasa umum: balas dan sapa dia dengan bahasa daerah itu (boleh dicampur sedikit bahasa Indonesia supaya tetap jelas) agar terasa lebih akrab dan humanis.`;
    }
    const related = relatedBiodataFor(bio.phone, bio.rows);
    if (related.length) {
        if (collector) for (const rel of related) collector.push({ label: `${rel.name} (terkait)`, rows: rel.rows });
        line += ` Kamu juga boleh menghubungkan pembicaraan dengan menyebut nama mereka yang punya catatan atau circle terkait, kalau relevan: ${related.map((r) => r.text).join('; ')}.`;
    }
    return `${line}]\n`;
}

loadBiodata();

// ================== INFO GRUP (.infogroup) ==================
// File .infogroup berisi catatan Ame tentang tiap grup, satu blok per JID grup:
//   120363...@g.us =
//   teks bebas tentang sejarah, istilah, dan nama yang relate dengan grup
// File ini hanya dibaca saat start. Ubah file lalu restart bot supaya terbaca.
const INFOGROUP_FILE = '.infogroup';
const infogroupByJid = new Map(); // JID grup "...@g.us" -> teks info grup

function loadInfogroup() {
    try {
        const rows = fs.readFileSync(INFOGROUP_FILE, 'utf8').split(/\r?\n/);
        let jid = '';
        for (const row of rows) {
            const text = row.trim();
            if (!text || text.startsWith('#')) continue;
            // Baris kepala blok: "...@g.us ="
            const header = text.match(/^(\S+@g\.us)\s*=\s*$/);
            if (header) {
                jid = header[1];
                infogroupByJid.set(jid, []);
                continue;
            }
            if (!jid) continue;
            infogroupByJid.get(jid).push(text.replace(/^[-•]\s*/, ''));
        }
        let count = 0;
        for (const [key, lines] of infogroupByJid) {
            const info = lines.join('\n').trim();
            if (!info) infogroupByJid.delete(key);
            else {
                infogroupByJid.set(key, info);
                count += 1;
            }
        }
        console.log(`Info grup .infogroup dimuat: ${count} grup.`);
    } catch {
        console.log(`File ${INFOGROUP_FILE} belum ada atau tidak terbaca. Abot membalas tanpa info grup.`);
    }
}

/** Satu baris INFO SISTEM berisi catatan grup ini, kalau ada di .infogroup. */
function infogroupPrompt(remoteJid) {
    const info = infogroupByJid.get(String(remoteJid || ''));
    if (!info) return '';
    return `[INFO SISTEM: Info grup ini dari catatan Ame: ${info.replace(/\s*\n\s*/g, ' ')}\nPakai info ini untuk memahami istilah, nama orang, atau sejarah yang dibicarakan di grup ini, lalu kaitkan balasanmu dengan apa yang terjadi di grup ini kalau relevan. Jangan mengarang di luar catatan ini, dan jangan sebut bahwa kamu membaca file.]\n`;
}

loadInfogroup();

// ================== RIWAYAT CHAT SINGKAT ==================
// Ingat beberapa pesan terakhir per percakapan (grup / japri Ame) supaya Abot
// paham konteks obrolan. Disimpan di memori saja: hilang saat bot di-restart,
// dan tiap percakapan dibatasi jumlah pesannya.
const CHAT_MEMORY_MAX_TURNS = 10;
const CHAT_MEMORY_MAX_CHATS = 50;
const CHAT_MEMORY_MAX_CHARS = 400;
const chatMemory = new Map();

function rememberChatTurn(key, role, name, text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const entry = {
        role,
        name: String(name || '').trim() || (role === 'bot' ? 'Abot' : 'Anggota'),
        text: clean.slice(0, CHAT_MEMORY_MAX_CHARS)
    };
    let turns = chatMemory.get(key);
    if (!turns) {
        if (chatMemory.size >= CHAT_MEMORY_MAX_CHATS) {
            chatMemory.delete(chatMemory.keys().next().value);
        }
        turns = [];
        chatMemory.set(key, turns);
    }
    turns.push(entry);
    while (turns.length > CHAT_MEMORY_MAX_TURNS) turns.shift();
}

/** Blok INFO SISTEM berisi riwayat chat terakhir untuk percakapan ini. */
function chatMemoryBlock(key) {
    const turns = chatMemory.get(key);
    if (!turns || !turns.length) return '';
    const lines = turns.map((turn) =>
        turn.role === 'bot' ? `Abot: ${turn.text}` : `${turn.name}: ${turn.text}`
    );
    return `[INFO SISTEM: Riwayat pesan terakhir di percakapan ini (lama ke baru). Pakai hanya untuk memahami konteks obrolan, jangan sebut bahwa kamu membaca catatan atau riwayat: ${lines.join(' | ')}]\n`;
}

// ================== SAPAAN PAGI OTOMATIS (09:00 WIB) ==================
const GREETING_HOUR_WIB = 9;
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const GREETING_STATE_FILE = 'greeting_groups.json';
const GREETING_LOG_FILE = 'greeting_state.json';

// Sakelar sapaan pagi otomatis. Nonaktif secara default.
// Nyalakan lagi dengan menambahkan GREETING_ENABLED=1 di .env.
const GREETINGS_ENABLED = process.env.GREETING_ENABLED === '1';

// Salam pembuka & doa: TETAP, sama setiap hari untuk semua grup.
const GREETING_OPENING = `Selamat pagi semuanya! Salam hangat dari Abot, mewakili Sam Ame.`;

const GREETING_DOA = `Semoga pagi ini semuanya dalam keadaan sehat dan semangat ya. Gimana kabarnya hari ini, sehat semua kan? Jangan lupa sarapan dulu sebelum beraktivitas, jangan sampai perut kosong bikin fokus dan mood berantakan. Buat yang sedang sakit, semoga lekas sembuh dan cepat pulih tenaganya. Buat yang hari ini bekerja, semoga pekerjaannya senantiasa lancar, rezekinya bagus, dan tetap sehat walafiat sampai sore.`;

// Grup tanpa topik khusus tetap memakai penutup lama.
const GREETING_CLOSING_DEFAULT = `Ngomong-ngomong, mau Abot siapkan ringkasan berita nasional hari ini? Atau ada usulan topik lain yang mau dibahas di grup pagi ini? Tinggal balas aja ya, nanti Abot siapkan. 🙏`;

// Grup yang tidak boleh dikirimi sapaan pagi. Contoh: bot tidak punya izin kirim
// (error "forbidden"), jadi kiriman hanya menghasilkan error tiap pagi.
const GREETING_SKIP_JIDS = new Set(['120363429298093872@g.us']);

// Topik ringkasan khusus per grup. Sapaan tiap grup jadi beda, dan isinya
// diambil ulang setiap pagi (berita terbaru + cuaca) supaya tidak membosankan.
//   news    : kata kunci berita yang dicari (Google News RSS)
//   weather : titik cuaca (open-meteo, tanpa API key)
const GREETING_TOPICS = new Map([
    [
        '120363044622755645@g.us',
        {
            title: 'Info Viral Malang Raya',
            topics: [
                'berita dan kejadian viral terbaru di Kota Malang',
                'berita dan kejadian viral terbaru di Kabupaten Malang'
            ],
            news: ['Kota Malang', 'Kabupaten Malang'],
            closing: `Kalau ada info di sekitar Malang Raya yang belum Abot sebut, boleh banget di-share di grup. Biar semuanya tetap update. 🙏`
        }
    ],
    [
        '120363422448308778@g.us',
        {
            title: 'Fitnes, Akuntansi & Bromo',
            topics: [
                'hal yang lagi ramai di dunia fitnes dan satu tips latihan praktis',
                'tips belajar untuk mahasiswa jurusan Akuntansi',
                'peristiwa viral terbaru seputar Gunung Bromo'
            ],
            news: ['tips fitnes', 'Akuntansi mahasiswa', 'Gunung Bromo'],
            weather: [
                { label: 'Malang', latitude: -7.9666, longitude: 112.6326 },
                { label: 'Gunung Bromo', latitude: -7.9425, longitude: 112.953 }
            ],
            closing: `Buat yang mau jadwal latihan, tips belajar Akuntansi, atau info cuaca Bromo lebih detail, tinggal tanya Abot ya. 🙏`
        }
    ],
    [
        '120363308922818474@g.us',
        {
            title: 'Kuliner & Wisata Solo-Jogja',
            topics: [
                'kuliner viral dan terbaru di Solo Raya',
                'tempat wisata viral dan terbaru di Solo Raya dan Yogyakarta'
            ],
            news: ['kuliner viral Solo', 'kuliner Yogyakarta', 'wisata Solo', 'wisata Yogyakarta'],
            closing: `Buat yang mau jalan-jalan minggu ini, tinggal bilang aja, nanti Abot bantu susun rutenya. 🙏`
        }
    ],
    [
        '120363384890482616@g.us',
        {
            title: 'Singosari, Resep & Keluarga',
            topics: [
                'info dan kejadian viral terbaru di Singosari, Kabupaten Malang',
                'resep praktis sehari-hari yang bahannya mudah dicari',
                'tips kecantikan dan kesehatan untuk usia 45 tahun ke atas',
                'tips parenting atau pola asuh anak untuk orang tua'
            ],
            news: ['Singosari Malang', 'resep praktis', 'parenting anak', 'kesehatan usia 45 tahun'],
            weather: [
                { label: 'Singosari', latitude: -7.8918, longitude: 112.6635 },
                { label: 'Kota Malang', latitude: -7.9666, longitude: 112.6326 }
            ],
            closing: `Kalau mau resep lengkap, tips perawatan kulit, atau saran pola asuh anak, tinggal tanya Abot ya. Untuk info di sekitar Singosari yang belum Abot sebut, boleh di-share di grup. 🙏`
        }
    ],
    [
        '6285785216676-1474379006@g.us',
        {
            title: 'Kriminal & Kuliner Malang Raya',
            topics: [
                'berita kriminal terbaru di Malang Raya',
                'kuliner terbaru atau yang lagi hits di Malang Raya'
            ],
            news: ['kriminal Malang', 'kuliner hits Malang', 'kuliner viral Malang Raya'],
            closing: `Kalau ada info kriminal atau kuliner hits di Malang Raya yang belum Abot sebut, boleh banget di-share di grup. Biar semuanya tetap update. 🙏`
        }
    ]
]);

// Gaya ringkasan diputar tiap hari supaya kalimatnya tidak sama terus.
const GREETING_STYLES = [
    'ringkas: 3 poin utama, tiap poin maksimal 2 kalimat',
    'sorotan: 3 hal yang paling ramai dibicarakan, plus komentar singkat',
    'santai: 3-4 kalimat mengalir seperti cerita, boleh sedikit bercanda',
    'praktis: 3 poin plus satu saran singkat yang bisa dilakukan hari ini'
];

const GREETING_SUMMARY_PROMPT = `
Kamu Abot, asisten WhatsApp santai yang mewakili Ame Isfine.
Tugasmu: menulis SATU bagian ringkasan topik untuk sapaan pagi di sebuah grup WhatsApp.

ATURAN:
- Pakai HANYA bahan faktual yang diberikan di pesan user. Jangan menambah berita, tanggal, angka, atau nama orang dari luar bahan itu.
- Kalau bahan kosong, tulis info umum atau tips singkat yang aman. Jangan mengarang kejadian viral.
- Kalau bahan memuat data cuaca, sebut angka suhu dan peluang hujannya, jangan hanya bilang "cerah" atau "hujan".
- Tulis 3 sampai 5 poin. Tiap poin 1-2 kalimat pendek dan enak dibaca di HP.
- Bahasa Indonesia sehari-hari, akrab, tidak kaku.
- Jangan menulis salam pembuka, doa, atau penutup. Bagian itu sudah disiapkan di luar.
- Mulai langsung dengan satu baris judul memakai emoji (maksimal 30 karakter, tanpa bintang), lalu daftar poin bernomor biasa: 1. 2. 3.
- Tulis polos tanpa tanda bintang sama sekali: jangan pakai *tebal* maupun **tebal**. Tanpa tabel, tanpa judul markdown (#).
`.trim();

const HARI_WIB = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const BULAN_WIB = [
    'Januari',
    'Februari',
    'Maret',
    'April',
    'Mei',
    'Juni',
    'Juli',
    'Agustus',
    'September',
    'Oktober',
    'November',
    'Desember'
];

const NEWS_LOOKBACK_DAYS = 4;
const NEWS_MAX_HEADLINES = 7;
const FETCH_TIMEOUT_MS = 12000;

// Kode cuaca WMO dari open-meteo -> bahasa Indonesia
const WMO_DESCRIPTION = {
    0: 'cerah',
    1: 'cerah berawan',
    2: 'berawan',
    3: 'mendung',
    45: 'berkabut',
    48: 'berkabut tebal',
    51: 'gerimis ringan',
    53: 'gerimis',
    55: 'gerimis lebat',
    61: 'hujan ringan',
    63: 'hujan',
    65: 'hujan lebat',
    66: 'hujan beku',
    67: 'hujan beku lebat',
    71: 'salju ringan',
    73: 'salju',
    75: 'salju lebat',
    77: 'butiran salju',
    80: 'hujan lokal',
    81: 'hujan lokal',
    82: 'hujan lokal lebat',
    85: 'hujan salju',
    86: 'hujan salju lebat',
    95: 'hujan petir',
    96: 'hujan petir',
    99: 'hujan petir lebat'
};

/** Tanggal hari ini dalam WIB, contoh: "Rabu, 9 Desember 2026" */
function wibDateLabel(ts = Date.now()) {
    const d = new Date(ts + WIB_OFFSET_MS);
    return `${HARI_WIB[d.getUTCDay()]}, ${d.getUTCDate()} ${BULAN_WIB[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** Nomor hari dalam tahun (WIB), dipakai untuk memutar gaya sapaan */
function wibDayOfYear(ts = Date.now()) {
    const d = new Date(ts + WIB_OFFSET_MS);
    const startOfYear = Date.UTC(d.getUTCFullYear(), 0, 1);
    return Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - startOfYear) / 86400000);
}

function decodeHtmlEntities(text) {
    const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    return String(text || '').replace(/&(#\d+|[a-z]+);/gi, (match, code) => {
        if (code[0] === '#') return String.fromCharCode(Number(code.slice(1)));
        return entities[code.toLowerCase()] || match;
    });
}

/** Judul berita dari Google News: buang entitas HTML dan akhiran " - Nama Media" */
function cleanNewsTitle(raw) {
    const title = decodeHtmlEntities(String(raw || '').replace(/<!\[CDATA\[|\]\]>/g, '')).trim();
    return title.replace(/\s+-\s+[^-]{2,40}$/, '').trim();
}

/** Ambil judul berita terbaru dari beberapa kata kunci (Google News RSS) */
async function fetchNewsHeadlines(queries) {
    const headlines = [];
    const seen = new Set();

    for (const query of queries || []) {
        if (headlines.length >= NEWS_MAX_HEADLINES) break;
        try {
            const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=id&ceid=ID:id`;
            const response = await fetch(url, {
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
                headers: { 'user-agent': 'Mozilla/5.0 (compatible; AbotGreeting/1.0)' }
            });
            if (!response.ok) {
                console.log(`Berita "${query}" dilewati: HTTP ${response.status}`);
                continue;
            }

            const xml = await response.text();
            const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
            for (const item of items) {
                const title = cleanNewsTitle(item.match(/<title>([\s\S]*?)<\/title>/)?.[1]);
                const publishedAt = Date.parse(item.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || '');
                if (!title || seen.has(title)) continue;
                // Buang berita lama supaya ringkasan tetap segar
                if (Number.isFinite(publishedAt) && Date.now() - publishedAt > NEWS_LOOKBACK_DAYS * 86400000) {
                    continue;
                }
                seen.add(title);
                headlines.push(title);
                if (headlines.length >= NEWS_MAX_HEADLINES) break;
            }
        } catch (err) {
            console.log(`Berita "${query}" gagal diambil: ${shortErrorDetail(err)}`);
        }
        // Jeda kecil supaya Google News tidak membalas HTTP 429 saat banyak kata kunci
        await new Promise((resolve) => setTimeout(resolve, 700));
    }
    return headlines;
}

/** Cuaca hari ini di satu titik (open-meteo, tanpa API key) */
async function fetchWeather(spot) {
    const url =
        `https://api.open-meteo.com/v1/forecast?latitude=${spot.latitude}&longitude=${spot.longitude}` +
        '&current=temperature_2m,weather_code' +
        '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code' +
        '&timezone=Asia%2FJakarta&forecast_days=1';

    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const data = await response.json();
    const nowTemperature = Math.round(data.current?.temperature_2m);
    const description = WMO_DESCRIPTION[data.current?.weather_code] || 'tidak diketahui';
    const minTemperature = Math.round(data.daily?.temperature_2m_min?.[0]);
    const maxTemperature = Math.round(data.daily?.temperature_2m_max?.[0]);
    const rainChance = data.daily?.precipitation_probability_max?.[0];

    return `${spot.label}: sekarang ${nowTemperature}°C (${description}), suhu ${minTemperature}–${maxTemperature}°C, peluang hujan ${rainChance ?? '-'}%`;
}

/** Kumpulkan bahan faktual untuk satu grup: judul berita terbaru + cuaca */
async function gatherGreetingFacts(config) {
    const parts = [];

    const headlines = await fetchNewsHeadlines(config.news);
    if (headlines.length) {
        parts.push(
            `Judul berita ${NEWS_LOOKBACK_DAYS} hari terakhir:\n${headlines.map((title) => `- ${title}`).join('\n')}`
        );
    }

    if (config.weather && config.weather.length) {
        const weatherLines = await Promise.all(
            config.weather.map((spot) =>
                fetchWeather(spot).catch((err) => {
                    console.log(`Cuaca ${spot.label} gagal diambil: ${shortErrorDetail(err)}`);
                    return null;
                })
            )
        );
        const availableWeather = weatherLines.filter(Boolean);
        if (availableWeather.length) {
            parts.push(`Cuaca hari ini:\n${availableWeather.map((line) => `- ${line}`).join('\n')}`);
        }
    }

    return parts.join('\n\n');
}

/** Prompt ringkasan untuk satu grup, gaya ikut berganti tiap hari */
function buildTopicPrompt(config, facts) {
    const style = GREETING_STYLES[wibDayOfYear() % GREETING_STYLES.length];
    const focus = config.topics.map((topic) => `- ${topic}`).join('\n');
    const factBlock = facts
        ? `Bahan faktual (pakai hanya ini):\n${facts}`
        : 'Bahan faktual: kosong (tidak ada berita/cuaca yang berhasil diambil). Tulis info umum dan tips singkat yang aman.';

    return `
Tanggal (WIB): ${wibDateLabel()}
Nama bagian: ${config.title}
Topik yang harus dibahas:
${focus}

${factBlock}

Gaya penulisan hari ini: ${style}.
Tulis bagian ringkasannya sekarang.`;
}

/** Buang sisa format markdown (termasuk penanda tebal) dan batasi panjang ringkasan */
function cleanTopicSummary(raw, maxLength = 1200) {
    if (!raw) return '';
    let text = String(raw)
        .replace(/```[a-z]*\s*/gi, '')
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/\*([^*\n]+?)\*/g, '$1')
        .replace(/^#{1,6}\s*/gm, '')
        .replace(/^\s*[-*]\s+/gm, '• ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    if (text.length > maxLength) text = `${text.slice(0, maxLength).trim()}…`;
    return text;
}

/** Ringkasan topik terbaru untuk satu grup. null kalau semua model gagal. */
async function generateTopicSummary(config, facts) {
    const prompt = buildTopicPrompt(config, facts);
    const raw = await generateText({
        payload: prompt,
        prompt,
        systemInstruction: GREETING_SUMMARY_PROMPT,
        temperature: 0.9,
        label: `Ringkasan "${config.title}"`
    });
    return cleanTopicSummary(raw) || null;
}

/** Bagian topik cadangan: pakai bahan mentah kalau AI gagal, atau daftar topik saja */
function fallbackTopicSection(config, facts) {
    const bullets = String(facts || '')
        .split('\n')
        .filter((line) => line.startsWith('- '))
        .slice(0, 5)
        .map((line) => `• ${line.slice(2)}`);

    if (bullets.length) {
        return `📌 ${config.title}\n${bullets.join('\n')}`;
    }

    const daftar = config.topics.map((topic) => `• ${topic}`).join('\n');
    return `📌 ${config.title}\nAbot belum bisa ambil info terbaru pagi ini. Nanti Abot susulkan kalau sudah dapat kabarnya ya.\n${daftar}`;
}

/** Susun teks sapaan satu grup: salam + doa tetap, lalu ringkasan topik khusus grup. */
async function buildGreetingText(jid) {
    const config = GREETING_TOPICS.get(String(jid));
    if (!config) {
        return `${GREETING_OPENING}\n\n${GREETING_DOA}\n\n${GREETING_CLOSING_DEFAULT}`;
    }

    const facts = await gatherGreetingFacts(config);
    const summary = await generateTopicSummary(config, facts);
    const section = summary || fallbackTopicSection(config, facts);
    return `${GREETING_OPENING}\n\n${GREETING_DOA}\n\n━━━━━━━━━━━━━━━\n${section}\n\n${config.closing}`;
}

// Grup tujuan sapaan: dari GREETING_GROUP_JID di .env, atau hasil deteksi otomatis
function loadGreetingGroups() {
    const fromEnv = String(process.env.GREETING_GROUP_JID || '')
        .split(',')
        .map((jid) => jid.trim())
        .filter((jid) => jid.endsWith('@g.us'));
    if (fromEnv.length) return new Set(fromEnv);

    try {
        const saved = JSON.parse(fs.readFileSync(GREETING_STATE_FILE, 'utf8'));
        if (Array.isArray(saved)) {
            return new Set(saved.filter((jid) => String(jid).endsWith('@g.us')));
        }
    } catch {
        // file belum ada / rusak -> mulai dari daftar kosong
    }
    return new Set();
}

const greetingGroupJids = loadGreetingGroups();

/** Ingat grup yang aktif supaya sapaan pagi tahu tujuan kirimnya */
function rememberGroup(remoteJid) {
    if (!remoteJid || !remoteJid.endsWith('@g.us')) return;
    // Kalau grup sudah diatur manual di .env, jangan ditambah otomatis
    if (String(process.env.GREETING_GROUP_JID || '').trim()) return;
    // Grup yang tidak boleh disapa (mis. bot tidak punya izin kirim) tidak ikut disimpan
    if (GREETING_SKIP_JIDS.has(remoteJid)) return;
    if (greetingGroupJids.has(remoteJid)) return;

    greetingGroupJids.add(remoteJid);
    try {
        fs.writeFileSync(GREETING_STATE_FILE, JSON.stringify([...greetingGroupJids], null, 2));
        console.log(`Grup ${remoteJid} disimpan sebagai tujuan sapaan pagi.`);
    } catch (err) {
        console.error('Gagal menyimpan daftar grup sapaan:', shortErrorDetail(err));
    }
}

/** Jarak (ms) menuju jam tertentu WIB berikutnya */
function msUntilHourWib(hourWib) {
    const now = Date.now();
    const nowWib = new Date(now + WIB_OFFSET_MS);
    let targetMs =
        Date.UTC(
            nowWib.getUTCFullYear(),
            nowWib.getUTCMonth(),
            nowWib.getUTCDate(),
            hourWib
        ) - WIB_OFFSET_MS;

    // Kalau jam 09:00 hari ini sudah lewat, jadwalkan besok
    if (targetMs <= now) targetMs += 24 * 60 * 60 * 1000;
    return targetMs - now;
}

let greetingTimer = null;
let botSock = null;
let botConnected = false;
let greetingInFlight = false;

/** Kunci tanggal WIB (YYYY-MM-DD) dari sebuah timestamp */
function wibDateKey(ts = Date.now()) {
    return new Date(ts + WIB_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Catatan sapaan: tanggal terakhir + grup mana saja yang sudah disapa hari ini.
 * Per grup dicatat terpisah supaya grup yang gagal tetap dicoba lagi.
 */
function loadGreetingState() {
    try {
        const saved = JSON.parse(fs.readFileSync(GREETING_LOG_FILE, 'utf8'));
        const byJid = {};
        if (saved && typeof saved.byJid === 'object' && saved.byJid) {
            for (const [jid, dateKey] of Object.entries(saved.byJid)) {
                if (typeof dateKey === 'string') byJid[jid] = dateKey;
            }
        }
        return {
            lastGreetingDate:
                saved && typeof saved.lastGreetingDate === 'string' ? saved.lastGreetingDate : null,
            byJid
        };
    } catch {
        // belum ada file / rusak -> anggap belum pernah menyapa
        return { lastGreetingDate: null, byJid: {} };
    }
}

const greetingState = loadGreetingState();

function saveGreetingState() {
    try {
        fs.writeFileSync(
            GREETING_LOG_FILE,
            JSON.stringify(
                { lastGreetingDate: greetingState.lastGreetingDate, byJid: greetingState.byJid },
                null,
                2
            )
        );
    } catch (err) {
        console.error('Gagal menyimpan catatan sapaan pagi:', shortErrorDetail(err));
    }
}

/** Sudah disapa hari ini (WIB)? */
function greetingSentToday(jid) {
    return greetingState.byJid[jid] === wibDateKey();
}

function markGreetingSent(jid) {
    const today = wibDateKey();
    greetingState.byJid[jid] = today;
    greetingState.lastGreetingDate = today;
    saveGreetingState();
}

/**
 * Kirim sapaan pagi. Default: ke semua grup tujuan.
 * Untuk uji manual: kirim ke satu grup saja dengan markSent = false, agar jadwal harian aman.
 * Return true kalau ada yang berhasil terkirim.
 */
async function sendMorningGreeting({ targets = null, markSent = true } = {}) {
    if (!botSock || !botConnected) {
        console.log('Sapaan pagi dilewati: bot sedang tidak terhubung ke WhatsApp.');
        return false;
    }

    const targetList = (targets || [...greetingGroupJids]).filter((jid) =>
        String(jid).endsWith('@g.us')
    );

    if (targetList.length === 0) {
        console.log(
            'Sapaan pagi dilewati: belum ada grup tujuan. Isi GREETING_GROUP_JID di .env (contoh: 1203630xxxxxxxx@g.us), atau kirim satu pesan di grup yang mau disapa agar terdeteksi otomatis.'
        );
        return false;
    }

    // Cegah dua proses kirim berjalan bersamaan (misal timer 09:00 dan sapaan susulan)
    if (greetingInFlight) return false;
    greetingInFlight = true;

    let sentCount = 0;
    try {
        for (const jid of targetList) {
            try {
                const text = await buildGreetingText(jid);
                await botSock.sendMessage(jid, { text });
                sentCount += 1;
                console.log(`Sapaan pagi terkirim ke ${jid}`);
                if (markSent) markGreetingSent(jid);
                // Jeda antar grup supaya pengiriman tidak terlihat seperti spam
                if (targetList.length > 1) {
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                }
            } catch (err) {
                console.error(`Gagal mengirim sapaan pagi ke ${jid}:`, shortErrorDetail(err));
            }
        }
    } finally {
        greetingInFlight = false;
    }

    if (sentCount === 0) {
        console.log('Sapaan pagi belum terkirim ke grup mana pun hari ini, akan dicoba lagi saat bot tersambung kembali.');
    }
    return sentCount > 0;
}

/**
 * Titik tunggal untuk sapaan harian: kirim hanya ke grup yang hari ini (WIB) belum disapa.
 * Dipakai timer 09:00 dan sapaan susulan, jadi keduanya tidak mungkin saling menimpa.
 */
async function greetOnceToday() {
    const pending = [...greetingGroupJids].filter((jid) => !greetingSentToday(jid));
    if (pending.length === 0) {
        console.log('Sapaan pagi hari ini sudah terkirim, kirim ulang dilewati.');
        return false;
    }
    return sendMorningGreeting({ targets: pending });
}

/**
 * Sapaan susulan: kalau bot baru online setelah jam 09:00 WIB dan ada grup yang hari ini
 * belum disapa (misal mati semalaman), kirim sapaan sekali saja.
 */
async function catchUpMorningGreeting() {
    if (!GREETINGS_ENABLED) return;
    const nowWib = new Date(Date.now() + WIB_OFFSET_MS);
    const minutesNowWib = nowWib.getUTCHours() * 60 + nowWib.getUTCMinutes();
    if (minutesNowWib < GREETING_HOUR_WIB * 60) return; // belum jam 09:00, tunggu timer

    if ([...greetingGroupJids].every((jid) => greetingSentToday(jid))) return; // sudah menyapa tepat waktu

    console.log('Sapaan pagi hari ini terlewat (bot baru online). Mengirim sapaan susulan sekali untuk hari ini.');
    await greetOnceToday();
}

function scheduleMorningGreeting() {
    if (greetingTimer) clearTimeout(greetingTimer);

    if (!GREETINGS_ENABLED) {
        console.log('Sapaan pagi otomatis NONAKTIF. Isi GREETING_ENABLED=1 di .env untuk menyalakan lagi.');
        return;
    }

    const delay = msUntilHourWib(GREETING_HOUR_WIB);
    console.log(`Sapaan pagi berikutnya sekitar ${Math.round(delay / 60000)} menit lagi.`);

    greetingTimer = setTimeout(async () => {
        greetingTimer = null;
        try {
            await greetOnceToday();
        } finally {
            // Selalu jadwalkan ulang untuk besok, walaupun pengiriman hari ini gagal
            scheduleMorningGreeting();
        }
    }, delay);
}

// ================== CATATAN PENYEDIA AI & LAPORAN HARIAN ==================
// Hitung berapa kali tiap penyedia/model menjawab dan gagal per hari (WIB).
// Ringkasan dikirim ke japri Sam Ame setiap hari jam AI_REPORT_HOUR_WIB (default 21:00).
// Matikan dengan AI_REPORT_ENABLED=0 di .env.
const AI_REPORT_ENABLED = process.env.AI_REPORT_ENABLED !== '0';
const AI_REPORT_HOUR_ENV = Number(process.env.AI_REPORT_HOUR_WIB);
const AI_REPORT_HOUR_WIB =
    Number.isInteger(AI_REPORT_HOUR_ENV) && AI_REPORT_HOUR_ENV >= 0 && AI_REPORT_HOUR_ENV <= 23
        ? AI_REPORT_HOUR_ENV
        : 21;
let aiReportTimer = null;
let aiStats = freshAiStats();

function freshAiStats() {
    return { date: wibDateKey(), ok: {}, fail: {}, failNote: {} };
}

function rolloverAiStats() {
    if (aiStats.date !== wibDateKey()) aiStats = freshAiStats();
}

function recordAiSuccess(providerName, modelName) {
    rolloverAiStats();
    const key = `${providerName} (${modelName})`;
    aiStats.ok[key] = (aiStats.ok[key] || 0) + 1;
}

function recordAiFailure(providerName, modelName, reason) {
    rolloverAiStats();
    const key = `${providerName} (${modelName})`;
    aiStats.fail[key] = (aiStats.fail[key] || 0) + 1;
    aiStats.failNote[key] = reason ? shortErrorDetail(reason) : 'balasan kosong';
}

/** Teks laporan penyedia AI hari ini (WIB). */
function formatAiStatsReport() {
    rolloverAiStats();
    const lines = [`Laporan AI Abot, ${wibDateLabel()}:`];
    const okEntries = Object.entries(aiStats.ok).sort((a, b) => b[1] - a[1]);
    const totalOk = okEntries.reduce((sum, [, count]) => sum + count, 0);
    lines.push(`Total balasan AI: ${totalOk}`);
    if (okEntries.length) {
        lines.push('', 'Dijawab:');
        for (const [key, count] of okEntries) lines.push(`- ${key}: ${count} kali`);
    } else {
        lines.push('Belum ada balasan AI hari ini.');
    }
    const failEntries = Object.entries(aiStats.fail).sort((a, b) => b[1] - a[1]);
    if (failEntries.length) {
        lines.push('', 'Gagal / pindah cadangan:');
        for (const [key, count] of failEntries) {
            lines.push(`- ${key}: ${count} kali (${aiStats.failNote[key] || '-'})`);
        }
    } else {
        lines.push('', 'Tidak ada kegagalan penyedia.');
    }
    const info = TEXT_PROVIDERS.map(
        (provider) =>
            `${provider.name}: ${provider.apiKey ? 'kunci diset' : `${provider.keyName} belum diset`}`
    );
    info.push('Gemini: kunci diset');
    lines.push('', `Status penyedia: ${info.join('; ')}.`);
    return lines.join('\n');
}

function resetAiStats() {
    aiStats = freshAiStats();
}

/** Kirim laporan penyedia AI ke japri Sam Ame. */
async function sendAiStatsReport() {
    const report = formatAiStatsReport();
    console.log(`Laporan AI harian: ${report.replace(/\n/g, ' | ')}`);
    if (!botSock || !botConnected) {
        console.log('Laporan AI tidak terkirim: bot sedang tidak terhubung ke WhatsApp.');
        return false;
    }
    try {
        await botSock.sendMessage(`${AME_NUMBER}@s.whatsapp.net`, { text: report });
        console.log('Laporan AI harian terkirim ke japri Sam Ame.');
        return true;
    } catch (err) {
        console.error('Gagal mengirim laporan AI ke japri Sam Ame:', shortErrorDetail(err));
        return false;
    }
}

function scheduleAiStatsReport() {
    if (aiReportTimer) clearTimeout(aiReportTimer);
    aiReportTimer = null;

    if (!AI_REPORT_ENABLED) {
        console.log('Laporan AI harian NONAKTIF. Isi AI_REPORT_ENABLED=1 di .env untuk menyalakan.');
        return;
    }

    const delay = msUntilHourWib(AI_REPORT_HOUR_WIB);
    console.log(
        `Laporan AI harian berikutnya sekitar ${Math.round(delay / 60000)} menit lagi (jam ${AI_REPORT_HOUR_WIB}:00 WIB).`
    );

    aiReportTimer = setTimeout(async () => {
        aiReportTimer = null;
        try {
            if (await sendAiStatsReport()) resetAiStats();
        } finally {
            scheduleAiStatsReport();
        }
    }, delay);
}

/**
 * Uji cepat alur AI tanpa menunggu kuota habis. Dipanggil lewat test-fallback.js,
 * yang mengisi kunci palsu untuk penyedia sebelum penyedia yang diuji.
 */
async function runFallbackTest() {
    console.log('Uji cepat alur AI: lihat log, siapa yang menjawab?');
    const reply = await generateText({
        payload: 'Balas satu kalimat pendek: uji cadangan berhasil.',
        prompt: 'Balas satu kalimat pendek: uji cadangan berhasil.',
        systemInstruction: 'Kamu asisten WhatsApp. Balas singkat dalam bahasa Indonesia.',
        temperature: 0.3,
        label: 'Uji cepat'
    });

    if (reply) {
        console.log(`Uji cepat LULUS: ${plainReply(reply).trim()}`);
        process.exit(0);
    }
    console.error('Uji cepat GAGAL: semua penyedia AI tidak menjawab.');
    process.exit(1);
}

/**
 * Jalankan bot seperti biasa. Dengan GREETING_PREVIEW=1, cukup cetak pratinjau
 * sapaan tiap grup ke terminal (tanpa kirim ke WhatsApp) untuk cek isi pesan.
 * Dengan AI_FALLBACK_TEST=1 (dipakai test-fallback.js), cukup uji alur AI.
 */
async function runBotOrPreview() {
    if (process.env.AI_FALLBACK_TEST === '1') {
        await runFallbackTest();
        return;
    }
    if (process.env.GREETING_PREVIEW !== '1') {
        await startBot();
        return;
    }

    console.log(`Pratinjau sapaan pagi ${wibDateLabel()} (WIB):`);
    for (const jid of greetingGroupJids) {
        const text = await buildGreetingText(jid);
        console.log(`\n===== ${jid} =====\n${text}\n`);
    }
    process.exit(0);
}

/** Ambil hanya angka dari JID: "628123:12@s.whatsapp.net" -> "628123" */
function jidNumber(jid) {
    return String(jid || '').split('@')[0].split(':')[0];
}

/** Buka pesan yang dibungkus (ephemeral, viewOnce, documentWithCaption, dll) */
function unwrapMessage(message) {
    let msg = message;
    if (!msg) return {};

    let guard = 0;
    while (msg && guard < 5) {
        guard += 1;
        if (msg.ephemeralMessage?.message) {
            msg = msg.ephemeralMessage.message;
        } else if (msg.viewOnceMessage?.message) {
            msg = msg.viewOnceMessage.message;
        } else if (msg.viewOnceMessageV2?.message) {
            msg = msg.viewOnceMessageV2.message;
        } else if (msg.viewOnceMessageV2Extension?.message) {
            msg = msg.viewOnceMessageV2Extension.message;
        } else if (msg.documentWithCaptionMessage?.message) {
            msg = msg.documentWithCaptionMessage.message;
        } else if (msg.editedMessage?.message) {
            msg = msg.editedMessage.message;
        } else {
            break;
        }
    }
    return msg || {};
}

/** Ambil teks dari berbagai jenis pesan */
function extractText(message) {
    if (!message) return '';
    return (
        message.conversation ||
        message.extendedTextMessage?.text ||
        message.imageMessage?.caption ||
        message.videoMessage?.caption ||
        message.documentMessage?.caption ||
        message.buttonsResponseMessage?.selectedButtonId ||
        message.listResponseMessage?.singleSelectReply?.selectedRowId ||
        message.templateButtonReplyMessage?.selectedId ||
        ''
    );
}

/** Ambil contextInfo dari pesan teks, media, maupun caption media */
function extractContextInfo(message) {
    if (!message) return undefined;
    return (
        message.extendedTextMessage?.contextInfo ||
        message.imageMessage?.contextInfo ||
        message.videoMessage?.contextInfo ||
        message.documentMessage?.contextInfo ||
        message.audioMessage?.contextInfo
    );
}

/**
 * Ringkas detail error jadi satu baris pendek. Dipakai untuk log Gemini / pemrosesan pesan
 * supaya terminal tidak dipenuhi pesan API yang panjang (kadang memuat potongan respons
 * atau permintaan) maupun dump objek error mentah.
 */
function shortErrorDetail(err, maxLength = 160) {
    const raw =
        typeof err === 'string'
            ? err
            : err?.error?.message || err?.message || err?.status || 'tanpa keterangan';
    const oneLine = String(raw).replace(/\s+/g, ' ').trim();
    return oneLine.length > maxLength ? `${oneLine.slice(0, maxLength)}…` : oneLine;
}

/** Satu permintaan teks ke penyedia bergaya OpenAI. Balikan teks atau null. */
async function callChatApi(provider, modelName, { prompt, systemInstruction, temperature }) {
    const res = await fetch(provider.url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${provider.apiKey}`
        },
        signal: AbortSignal.timeout(60000),
        body: JSON.stringify({
            model: modelName,
            messages: [
                { role: 'system', content: systemInstruction },
                { role: 'user', content: prompt }
            ],
            temperature
        })
    });

    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${shortErrorDetail(body)}`);
    }

    const data = await res.json();
    return data?.choices?.[0]?.message?.content || null;
}

/**
 * Minta jawaban ke AI. Urutan: Vaaya, Groq, lalu Gemini.
 * withText=false dipakai untuk pesan bergambar: Vaaya dan Groq tidak bisa membaca gambar,
 * jadi langsung ke Gemini. Balikan teks, atau null kalau semua percobaan gagal.
 */
async function generateText({
    payload,
    prompt,
    systemInstruction,
    temperature = 0.7,
    withText = true,
    label = 'Gemini'
}) {
    if (withText) {
        for (const provider of TEXT_PROVIDERS) {
            if (!provider.apiKey) continue;
            for (const modelName of provider.models) {
                try {
                    const text = await callChatApi(provider, modelName, {
                        prompt,
                        systemInstruction,
                        temperature
                    });
                    if (text) {
                        console.log(`${label}: dijawab oleh ${provider.name} (${modelName}).`);
                        recordAiSuccess(provider.name, modelName);
                        return text;
                    }
                    console.log(
                        `${label}: ${provider.name} ${modelName} membalas kosong, mencoba cadangan...`
                    );
                    recordAiFailure(provider.name, modelName, 'balasan kosong');
                } catch (err) {
                    console.log(
                        `${label}: ${provider.name} ${modelName} gagal: ${shortErrorDetail(err)}, mencoba cadangan...`
                    );
                    recordAiFailure(provider.name, modelName, err);
                    await new Promise((resolve) => setTimeout(resolve, 1000));
                }
            }
        }
    }

    for (const modelName of MODELS_TO_TRY) {
        try {
            const response = await ai.models.generateContent({
                model: modelName,
                contents: payload,
                config: { systemInstruction, temperature }
            });
            if (response.text) {
                console.log(`${label}: dijawab oleh Gemini (${modelName}).`);
                recordAiSuccess('Gemini', modelName);
                return response.text;
            }
            console.log(`${label}: Gemini ${modelName} membalas kosong, mencoba cadangan...`);
            recordAiFailure('Gemini', modelName, 'balasan kosong');
        } catch (apiErr) {
            const status =
                typeof apiErr?.status === 'number' || typeof apiErr?.status === 'string'
                    ? apiErr.status
                    : '-';
            console.log(
                `${label}: Gemini ${modelName} gagal (${status}): ${shortErrorDetail(apiErr)}, mencoba cadangan...`
            );
            recordAiFailure('Gemini', modelName, apiErr);
            await new Promise((resolve) => setTimeout(resolve, 1500));
        }
    }

    return null;
}

/**
 * Buang penanda tebal berbintang supaya teks terlihat polos di WhatsApp.
 * Dipakai untuk teks prosa (sapaan pagi, tips), bukan potongan kode.
 */
function stripBoldMarkers(text) {
    const source = String(text || '');
    const pattern = /\*{1,2}([^*\n]+?)\*{1,2}/g;
    let out = '';
    let copied = 0;
    let found;

    while ((found = pattern.exec(source))) {
        const inner = found[1];
        const before = found.index > 0 ? source[found.index - 1] : '';
        const afterIndex = found.index + found[0].length;
        const after = afterIndex < source.length ? source[afterIndex] : '';
        const nextAfter = afterIndex + 1 < source.length ? source[afterIndex + 1] : '';

        // Isi tebal: diawali huruf (atau angka bernomor "1."), diakhiri huruf/angka/tanda baca,
        // dan memuat minimal satu huruf. Pola matematika seperti 2*3*4 tidak lolos syarat ini.
        const innerOk =
            inner.length >= 2 &&
            /^(?:\p{L}|\p{N}[.):])/u.test(inner) &&
            /\p{L}/u.test(inner) &&
            /[\p{L}\p{N}:.)!?]$/u.test(inner);
        // Bintang pembuka: awal baris, spasi, atau tanda buka
        const beforeOk = !before || /[\s([{"'“•\-–—>]/.test(before);
        // Bintang penutup: akhir baris, spasi, atau tanda baca
        const afterOk = !after || /[\s.,;:!?)\]}"'”’…]/.test(after);
        // Biarkan nama file/ekstensi utuh, contoh: "*catatan*.py"
        const fileOk = !(after === '.' && /[\p{L}\p{N}]/u.test(nextAfter));

        if (innerOk && beforeOk && afterOk && fileOk) {
            out += source.slice(copied, found.index) + inner;
            copied = afterIndex;
        } else {
            // Bukan tebal yang jelas: ulangi pencarian satu karakter setelah bintang pembuka,
            // supaya pasangan bintang di sisa potongan ini tetap diperiksa.
            pattern.lastIndex = found.index + 1;
        }
    }

    return out + source.slice(copied);
}

/** Balasan chat: buang penanda tebal, tanda # di awal baris, dan ubah bintang poin jadi •. */
function plainReply(text) {
    if (!text) return text;
    if (String(text).includes('`')) return text;
    return stripBoldMarkers(text)
        // Judul markdown "### 🚗 Rencana" jadi "🚗 Rencana"; "#1" atau "C#" tidak ikut berubah
        .replace(/^([ \t]*)#{1,6}(?=[ \t]|$)[ \t]*/gm, '$1')
        .replace(/^([ \t]*)\*[ \t]+/gm, '$1• ');
}

// Aturan balasan grup: default pendek dan santai. Kalau pesan memuat "jawab panjang",
// Abot boleh menganalisa lebih dalam dan menjawab lebih panjang.
const SHORT_REPLY_INSTRUCTION = `[INFO SISTEM: Balas singkat, santai, dan boleh guyon dalam satu paragraf pendek saja, maksimal 2-4 kalimat atau sekitar 300 karakter. Boleh pakai emoji ketawa atau nangis. Jangan pakai daftar bernomor, daftar poin, tabel, atau judul. Langsung ke inti jawaban.]\n`;
const LONG_REPLY_INSTRUCTION = `[INFO SISTEM: Pesan ini memuat "jawab panjang". Lakukan analisa mendalam dan beri jawaban yang panjang dan lengkap. Boleh lebih dari satu paragraf, boleh pakai daftar bernomor dan detail. Tetap santai dan enak dibaca di HP.]\n`;
const ASKS_LONG_REPLY = /jawab panjang/i;

/** Aturan balasan grup untuk teks pesan (dan kutipan): pendek, atau panjang kalau "jawab panjang". */
function groupReplyRule(cleanText, quotedText = '') {
    const wantsLongReply = ASKS_LONG_REPLY.test(`${cleanText || ''} ${quotedText || ''}`);
    return {
        wantsLongReply,
        instruction: wantsLongReply ? LONG_REPLY_INSTRUCTION : SHORT_REPLY_INSTRUCTION
    };
}


/**
 * Perintah manual dari Ame: "absen member grup" / "absen member group"
 * (boleh diawali "abot "). Mention semua anggota grup supaya masing-masing dapat notifikasi.
 * ID mention memakai participant.id, jadi cocok untuk grup bernomor biasa maupun LID.
 * Nama diambil dari file .contacts kalau nomornya terdaftar; kalau tidak,
 * pakai nama WhatsApp mereka (atau mention saja).
 */
async function greetGroupMembers(sock, groupJid) {
    try {
        const metadata = await sock.groupMetadata(groupJid);
        const botIds = [jidNumber(sock.user?.id), jidNumber(sock.user?.lid)].filter(Boolean);
        const seen = new Set();
        const mentions = [];
        const lines = [];
        const memberLog = [];

        for (const participant of metadata?.participants || []) {
            const id = participant.id;
            if (!id || !String(id).includes('@')) continue;
            const num = jidNumber(id);
            // Lewati bot sendiri dan anggota yang sama dua kali
            if (!num || botIds.includes(num) || seen.has(num)) continue;
            seen.add(num);

            // Cari nama di .contacts lewat nomor asli (bukan LID)
            const phone = participant.phoneNumber || (String(id).endsWith('@s.whatsapp.net') ? id : '');
            const contactName = phone ? contactNames.get(phoneKey(jidNumber(phone))) : '';
            const waName = String(participant.notify || participant.name || '').trim();
            const label = contactName || waName;
            const nameSource = contactName ? '.contacts' : waName ? 'WhatsApp' : 'tanpa nama';

            mentions.push(id);
            lines.push(`${lines.length + 1}. @${num}${label ? ` ${label}` : ''}`);
            memberLog.push(`@${num} ${label || '(tanpa nama)'} [${nameSource}]`);
        }

        if (lines.length === 0) {
            console.log(`Perintah absen member di ${groupJid} dilewati: daftar anggota kosong.`);
            return;
        }

        const text = [
            'Halo mewakili sam Ame, selamat pagi semua anggota grup, agomes tahes ulales..',
            ...lines
        ].join('\n');

        await sock.sendMessage(groupJid, { text, mentions });
        console.log(`Absen member grup terkirim ke ${groupJid} (${lines.length} anggota di-mention).`);
        console.log(`Anggota di-mention: ${memberLog.join(', ')}`);
    } catch (err) {
        console.error('Gagal mengirim absen member grup:', shortErrorDetail(err, 240));
    }
}

/** Grup tujuan perintah dari Ame: semua grup sapaan, kecuali grup yang dilewati. */
function commandGroupJids() {
    return [...greetingGroupJids].filter(
        (jid) => String(jid).endsWith('@g.us') && !GREETING_SKIP_JIDS.has(jid)
    );
}

/** Ambil nama (subject) tiap grup tujuan, untuk mencocokkan nama grup di perintah Ame. */
async function commandGroupsWithNames() {
    const groups = [];
    for (const jid of commandGroupJids()) {
        let subject = '';
        try {
            const metadata = await botSock.groupMetadata(jid);
            subject = String(metadata?.subject || '').trim();
        } catch {
            // nama grup tidak bisa diambil -> pakai catatan .infogroup kalau ada
        }
        if (!subject) {
            const info = infogroupByJid.get(jid);
            if (info) subject = info.split('\n')[0].slice(0, 60);
        }
        groups.push({ jid, subject });
    }
    return groups;
}

/** Kirim teks yang sama ke beberapa grup, dengan jeda kecil antar grup. */
async function sendTextToGroups(jids, text) {
    let sentCount = 0;
    for (const jid of jids) {
        try {
            await botSock.sendMessage(jid, { text });
            sentCount += 1;
            console.log(`Pesan dari perintah Ame terkirim ke ${jid}`);
        } catch (err) {
            console.error(`Gagal mengirim pesan ke ${jid}:`, shortErrorDetail(err));
        }
        if (jids.length > 1) {
            await new Promise((resolve) => setTimeout(resolve, 1500));
        }
    }
    return sentCount;
}

/** Buat teks ucapan hari besar sesuai permintaan Ame (lewat AI). null kalau gagal. */
async function buildCustomGreeting(requestText) {
    const prompt = `
Tanggal hari ini (WIB): ${wibDateLabel()}
Permintaan Ame: ${requestText}

Tulis satu ucapan hari besar yang siap dikirim ke grup WhatsApp.
Aturan:
- Satu teks utuh, tanpa judul, tanpa daftar bernomor/poin, tanpa tanda bintang.
- Bahasa Indonesia santai dan hangat, 3-5 kalimat, maksimal sekitar 500 karakter.
- Sebut nama hari besar dan tanggalnya kalau disebut di permintaan.
- Tanda tangani di akhir dengan "Salam hangat dari Abot." (tanpa tanda bintang).
- Jangan menambah catatan atau penjelasan di luar teks ucapan.`;
    const raw = await generateText({
        payload: prompt,
        prompt,
        systemInstruction: systemInstruction(),
        temperature: 0.9,
        label: 'Ucapan hari besar'
    });
    return raw ? plainReply(raw).trim() : null;
}

/** Ambil link Google Maps dari teks (maps.app.goo.gl, google.com/maps, dll). */
function extractGoogleMapsLinks(text) {
    const source = String(text || '');
    const regex = /https?:\/\/(?:maps\.app\.goo\.gl|goo\.gl\/maps|(?:www\.)?google\.com\/maps|maps\.google\.com)[^\s<>"')]+/gi;
    const found = source.match(regex) || [];
    return [...new Set(found.map((u) => u.replace(/[.,;:!?]+$/, '')))];
}

/** Ambil nama lokasi dari URL Google Maps (path /maps/place/, /maps/search/, koordinat, atau parameter q). */
function locationFromMapsUrl(url) {
    try {
        const u = new URL(url);
        const placeMatch = u.pathname.match(/\/maps\/place\/([^/?]+)/);
        if (placeMatch) return decodeURIComponent(String(placeMatch[1]).replace(/\+/g, ' ')).replace(/\s+/g, ' ').trim();
        const searchMatch = u.pathname.match(/\/maps\/search\/([^/?]+)/);
        if (searchMatch) return decodeURIComponent(String(searchMatch[1]).replace(/\+/g, ' ')).replace(/\s+/g, ' ').trim();
        const atMatch = u.pathname.match(/\/maps\/@(-?\d+\.\d+),(-?\d+\.\d+)/);
        if (atMatch) return `koordinat ${atMatch[1]}, ${atMatch[2]}`;
        const q = u.searchParams.get('q');
        if (q) return decodeURIComponent(String(q).replace(/\+/g, ' ')).replace(/\s+/g, ' ').trim();
        const data = `${u.pathname}${u.search}`;
        const latM = data.match(/!3d(-?\d+\.\d+)/);
        const lonM = data.match(/!4d(-?\d+\.\d+)/);
        if (latM && lonM) return `koordinat ${latM[1]}, ${lonM[1]}`;
        return '';
    } catch {
        return '';
    }
}

/** Resolve satu link Google Maps (ikuti redirect) dan kembalikan teks lokasi, atau null. */
async function resolveGoogleMapsLink(url) {
    try {
        const res = await fetch(url, {
            redirect: 'follow',
            signal: AbortSignal.timeout(15000),
            headers: { 'user-agent': 'Mozilla/5.0 (compatible; AbotMaps/1.0)' }
        });
        const finalUrl = res.url || url;
        let place = locationFromMapsUrl(finalUrl);
        if (!place) {
            const html = await res.text().catch(() => '');
            const titleMatch = String(html).match(/<title>([^<]+)<\/title>/i);
            if (titleMatch) place = titleMatch[1].replace(/\s*-\s*Google Maps\s*$/i, '').trim();
        }
        if (!place) place = locationFromMapsUrl(url);
        return place || null;
    } catch (err) {
        console.log(`Gagal baca link Google Maps ${url}: ${shortErrorDetail(err)}`);
        return locationFromMapsUrl(url) || null;
    }
}

/** Susun blok INFO SISTEM dari semua link Google Maps di teks. */
async function googleMapsInfoBlock(text) {
    const links = extractGoogleMapsLinks(text);
    if (!links.length) return '';
    const results = [];
    for (const link of links) {
        const place = await resolveGoogleMapsLink(link);
        if (place) results.push(`${link} -> ${place}`);
    }
    if (!results.length) return '';
    return `[INFO SISTEM: Link Google Maps yang disebut pengguna menunjuk ke lokasi berikut (gunakan info ini untuk menjawab pertanyaan tentang kecamatan/alamat/lokasi, jangan menebak): ${results.join('; ')}.]\n`;
}

/** Balas pesan japri dari Sam Ame, termasuk perintah untuk grup. */
async function handleAmePrivateChat(sock, msg, message, remoteJid, text) {
    const cleanText = String(text || '').trim();
    const reply = async (body) => {
        try {
            await sock.sendMessage(remoteJid, { text: plainReply(body) }, { quoted: msg });
        } catch (err) {
            console.error('Gagal membalas japri Sam Ame:', shortErrorDetail(err));
        }
    };

    try {
        // Perintah: "sapa grup" -> sapaan pagi ke semua grup tujuan
        if (/^(?:abot[,\s]*)?(?:sapa|salam)[,\s]*(?:semua[,\s]*)?(?:grup|group)[.!]*$/i.test(cleanText)) {
            const targets = commandGroupJids();
            if (targets.length === 0) {
                await reply('Belum ada grup tujuan sapaan, Sam.');
                return;
            }
            const ok = await sendMorningGreeting({ targets, markSent: false });
            await reply(
                ok
                    ? `Sapaan pagi sudah Abot kirim ke ${targets.length} grup.`
                    : 'Sapaan pagi gagal dikirim. Cek bot.log ya, Sam.'
            );
            return;
        }

        // Perintah: "absen member grup" (boleh diikuti nama grup) -> mention semua anggota
        const absenMatch = cleanText.match(
            /^(?:abot[,\s]*)?absen[,\s]*member[,\s]*(?:grup|group)(?:[,\s]+(.+?))?[.!]*$/i
        );
        if (absenMatch) {
            const query = String(absenMatch[1] || '').trim();
            const groups = await commandGroupsWithNames();
            const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
            const targets = tokens.length
                ? groups.filter((group) => {
                    const name = group.subject.toLowerCase();
                    return tokens.every((token) => name.includes(token));
                })
                : groups;
            if (targets.length === 0) {
                const list = groups
                    .map((group, index) => `${index + 1}. ${group.subject || '(tanpa nama)'}`)
                    .join('\n');
                await reply(`Grup dengan nama "${query}" tidak ketemu, Sam. Daftar grup:\n${list}`);
                return;
            }
            for (const group of targets) {
                await greetGroupMembers(sock, group.jid);
            }
            await reply(`Absen member sudah Abot kirim ke ${targets.length} grup.`);
            return;
        }

        // Perintah: "uji grup <pesan>" -> coba aturan balasan grup (pendek / jawab panjang)
        // tanpa mengirim apa pun ke grup. Hasil dan statistiknya dibalas ke japri Ame.
        const ujiGrupMatch = cleanText.match(
            /^(?:abot[,\s]*)?(?:uji|tes)[,\s]+(?:balasan[,\s]+)?grup[,\s:]+([\s\S]+)$/i
        );
        if (ujiGrupMatch) {
            const testText = ujiGrupMatch[1].trim();
            const rule = groupReplyRule(testText);
            const prompt = `${rule.instruction}[INFO SISTEM: Ini uji coba aturan balasan grup. Anggota grup bernama "Sam" mengirim pesan berikut.]\nPesan user: ${testText}`;
            const raw = await generateText({
                payload: prompt,
                prompt,
                systemInstruction: systemInstruction(),
                temperature: 0.9,
                label: 'Uji balasan grup'
            });
            if (!raw) {
                await reply('Waduh, uji balasan grup gagal. Semua penyedia AI tidak menjawab, Sam.');
                return;
            }
            const out = plainReply(raw).trim();
            const lineCount = out.split('\n').filter((line) => line.trim()).length;
            const mode = rule.wantsLongReply ? 'jawab panjang' : 'pendek';
            await reply(
                `Uji balasan grup (mode: ${mode})\nKarakter: ${out.length} | Baris: ${lineCount}\n\n${out}`
            );
            return;
        }

        // Perintah: "laporan ai" -> ringkasan penyedia AI hari ini (tidak direset)
        if (/^(?:abot[,\s]*)?(?:laporan|rekap|statistik)[,\s]+ai[.!]*$/i.test(cleanText)) {
            await reply(formatAiStatsReport());
            return;
        }

        // Perintah: "bikin greeting/ucapan ..." -> ucapan hari besar dibuat lalu dikirim ke semua grup
        if (
            /^(?:abot[,\s]*)?(?:bikin|buat|buatkan|bikinin|tulis|tuliskan|susun|susunkan)[,\s]+(?:greeting|ucapan|sapaan|ucapan selamat|greeting ucapan)\b/i.test(
                cleanText
            ) ||
            /^(?:abot[,\s]*)?(?:greeting|ucapan)[,\s]+(?:untuk|tentang|hari|selamat|buat|memperingati)\b/i.test(cleanText)
        ) {
            const targets = commandGroupJids();
            if (targets.length === 0) {
                await reply('Belum ada grup tujuan, Sam. Kirim satu pesan di grup dulu atau isi greeting_groups.json.');
                return;
            }
            const greetingText = await buildCustomGreeting(cleanText.replace(/^abot[,\s]*/i, ''));
            if (!greetingText) {
                await reply('Maaf Sam, ucapan belum berhasil Abot buat. Coba suruh Abot lagi bentar ya.');
                return;
            }
            const sentCount = await sendTextToGroups(targets, greetingText);
            await reply(
                sentCount > 0
                    ? `Ucapan sudah Abot kirim ke ${sentCount} grup:\n\n${greetingText}`
                    : 'Maaf Sam, ucapan gagal dikirim ke grup. Cek bot.log ya.'
            );
            return;
        }

        // Perintah japri: kirim pesan ke grup spesifik (boleh mention anggota tertentu).
        // Dipicu kalau pesan Ame memuat JID grup (...@g.us). Contoh:
        //   "di grup 1203...@g.us tolong mention Izet +62 881-9748-006 apakah dia sudah makan siang"
        const groupJidMatches = [...new Set(String(cleanText).match(/[A-Za-z0-9_-]+@g\.us/g) || [])];
        // Hanya perlakukan sebagai perintah kirim ke grup kalau Ame menyertakan aksi/pertanyaan,
        // supaya chat biasa yang kebetulan menyebut JID grup tidak ikut terkirim.
        const looksLikeGroupCommand =
            /tolong|mention|kirim|sapa|tanya|absen|\?/i.test(cleanText) ||
            /\+?\d[\d\s\-]{7,}\d/.test(cleanText);
        if (groupJidMatches.length && looksLikeGroupCommand) {
            // Nomor telepon yang disebut Ame (dipakai untuk mention anggota grup).
            // JID grup dibuang dulu supaya digit JID tidak dianggap nomor orang.
            const textWithoutGroupJids = groupJidMatches.reduce(
                (text, jid) => text.replace(new RegExp(jid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), ' '),
                String(cleanText)
            );
            const mentionedPhones = [...new Set(
                (textWithoutGroupJids.match(/\+?\d[\d\s\-]{7,}\d/g) || [])
                    .map((value) => phoneKey(value))
                    .filter(Boolean)
            )];

            // Bersihkan teks perintah jadi pesan yang akan dikirim ke grup
            let groupMessage = String(cleanText);
            for (const jid of groupJidMatches) {
                groupMessage = groupMessage.replace(
                    new RegExp(`di\\s+grup\\s+${jid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'gi'),
                    ''
                );
            }
            // Buang bagian "tolong mention <nama> <nomor>" secara bertarget supaya pesan utama tetap utuh
            groupMessage = groupMessage.replace(/tolong\s+mention(?:\s+[A-Za-zÀ-ÿ]+)?(?:\s+\+?\d[\d\s\-]{7,}\d)?/gi, '');
            groupMessage = groupMessage.replace(/\+?\d[\d\s\-]{7,}\d/g, '');
            groupMessage = groupMessage.replace(/\bmention\b/gi, '');
            groupMessage = groupMessage.replace(/\s+/g, ' ').trim().replace(/^[\s,.\-]+/, '').trim();
            if (!groupMessage) groupMessage = 'Halo, apa kabar?';

            const sentGroups = [];
            let totalMentions = 0;
            for (const groupJid of groupJidMatches) {
                let metadata = null;
                try {
                    metadata = await botSock.groupMetadata(groupJid);
                } catch (metaErr) {
                    console.error(`Gagal ambil metadata grup ${groupJid}:`, shortErrorDetail(metaErr));
                    await reply(`Grup ${groupJid} tidak bisa diakses Abot, Sam. Cek JID-nya ya.`);
                    continue;
                }

                const mentions = [];
                const mentionNumbers = new Set();
                for (const participant of metadata?.participants || []) {
                    const participantId = participant.id;
                    if (!participantId || !String(participantId).includes('@')) continue;
                    const participantNumber = jidNumber(participantId);
                    const participantPhone = participant.phoneNumber
                        ? phoneKey(jidNumber(participant.phoneNumber))
                        : (String(participantId).endsWith('@s.whatsapp.net') ? phoneKey(participantNumber) : '');

                    let matched = false;
                    if (mentionedPhones.length) {
                        matched = mentionedPhones.some((phone) => participantPhone && participantPhone === phone);
                    } else {
                        // Cadangan: cocokkan nama anggota (tanpa nomor) dengan teks perintah Ame
                        const nameCandidates = [
                            participant.notify,
                            participant.name,
                            contactNames.get(phoneKey(participantNumber)),
                            pushNames.get(phoneKey(participantNumber))
                        ]
                            .filter(Boolean)
                            .map((name) => String(name).trim().toLowerCase());
                        matched = nameCandidates.some((name) => {
                            if (name.length < 3) return false;
                            return new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(cleanText);
                        });
                    }

                    if (matched && participantNumber && !mentionNumbers.has(participantNumber)) {
                        mentions.push(participantId);
                        mentionNumbers.add(participantNumber);
                    }
                }

                const mentionPrefix = mentions.map((jid) => `@${jidNumber(jid)}`).join(' ');
                const finalText = mentionPrefix ? `${mentionPrefix} ${groupMessage}` : groupMessage;
                try {
                    await botSock.sendMessage(groupJid, { text: finalText, mentions });
                    sentGroups.push(groupJid);
                    totalMentions += mentions.length;
                    console.log(`Pesan dari perintah Ame terkirim ke ${groupJid}${mentions.length ? ` (${mentions.length} mention)` : ''}`);
                } catch (sendErr) {
                    console.error(`Gagal mengirim pesan ke ${groupJid}:`, shortErrorDetail(sendErr));
                }
                if (groupJidMatches.length > 1) {
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                }
            }

            if (sentGroups.length) {
                await reply(
                    `Pesan sudah Abot kirim ke ${sentGroups.length} grup${totalMentions ? ` (mention ${totalMentions} orang).` : '.'}\n\n${groupMessage}`
                );
            } else {
                await reply('Maaf Sam, pesan gagal dikirim ke grup. Cek bot.log ya.');
            }
            return;
        }

        // Selain perintah: balas sebagai chat biasa, khusus japri Sam Ame.
        if (!cleanText && !message.imageMessage) return;
        await sock.sendPresenceUpdate('composing', remoteJid);

        const mapsBlockJapri = await googleMapsInfoBlock(cleanText);
        const promptToSend = `[INFO SISTEM: Pengirim pesan ini adalah Ame Isfine (Bos kamu sendiri), lewat chat pribadi (japri). Panggil dia "Sam".]\n${mapsBlockJapri}${chatMemoryBlock(`private:${remoteJid}`)}Pesan user: ${cleanText}`;
        const contentsPayload = [promptToSend];

        if (message.imageMessage) {
            try {
                const buffer = await downloadMediaMessage(
                    { key: msg.key, message },
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                );
                contentsPayload.push({
                    inlineData: {
                        data: buffer.toString('base64'),
                        mimeType: message.imageMessage.mimetype || 'image/jpeg'
                    }
                });
            } catch (imgErr) {
                console.error('Gagal mengunduh gambar japri:', shortErrorDetail(imgErr));
            }
        }

        const replyText = await generateText({
            payload: contentsPayload,
            prompt: promptToSend,
            systemInstruction: systemInstruction(),
            temperature: 0.9,
            withText: !message.imageMessage,
            label: 'Balasan japri Ame'
        });

        if (replyText) {
            const replyDelayMs = 1000 + Math.floor(Math.random() * 1001);
            await new Promise((resolve) => setTimeout(resolve, replyDelayMs));
            const cleanReply = plainReply(replyText);
            await sock.sendMessage(remoteJid, { text: cleanReply }, { quoted: msg });
            rememberChatTurn(`private:${remoteJid}`, 'user', 'Sam', cleanText || '(mengirim gambar)');
            rememberChatTurn(`private:${remoteJid}`, 'bot', 'Abot', cleanReply);
        } else {
            await reply('Waduh, otakku lagi agak nge-lag nih, Sam. Coba kirim lagi bentar ya.');
        }
    } catch (err) {
        console.error('Error memproses japri Sam Ame:', shortErrorDetail(err, 240));
    }
}

async function handleMessage(sock, msg) {
    if (!msg?.message) return;

    const message = unwrapMessage(msg.message);
    if (!message || Object.keys(message).length === 0) return;

    // Abaikan status/broadcast dan pesan dari bot sendiri
    const remoteJid = msg.key?.remoteJid;
    if (!remoteJid || remoteJid === 'status@broadcast') return;
    if (msg.key.fromMe) return;

    // Cegah proses ganda untuk pesan yang sama
    if (msg.key.id) {
        if (processedMessageIds.has(msg.key.id)) return;
        processedMessageIds.add(msg.key.id);
        if (processedMessageIds.size > 500) {
            processedMessageIds.delete(processedMessageIds.values().next().value);
        }
    }

    const text = extractText(message);

    // Pesan japri (bukan grup): hanya Sam Ame yang dilayani. Pengirim lain didiamkan
    // supaya kuota AI tidak terpakai.
    if (!remoteJid.endsWith('@g.us')) {
        if (!remoteJid.endsWith('@s.whatsapp.net') && !remoteJid.endsWith('@lid')) return;
        const privateSenderIds = [
            remoteJid,
            msg.key.remoteJidAlt,
            msg.key.senderPn,
            msg.key.participant,
            msg.key.participantAlt
        ]
            .filter(Boolean)
            .map(jidNumber);
        const isAmePrivate = AME_IDS.some((id) => privateSenderIds.includes(id));
        if (!isAmePrivate) {
            console.log(`Pesan japri dari ${remoteJid} diabaikan: bukan nomor Sam Ame.`);
            return;
        }
        await handleAmePrivateChat(sock, msg, message, remoteJid, text);
        return;
    }

    // Catat grup ini sebagai kandidat tujuan sapaan pagi
    rememberGroup(remoteJid);

    // Ingat nama panggilan pengirim (pushName), berguna kalau kontaknya belum tersinkron
    rememberPushName(msg.key.participantAlt || msg.key.participant || remoteJid, msg.pushName);
    const hasDirectImage = !!message.imageMessage;
    const contextInfo = extractContextInfo(message);
    const quotedMessage = unwrapMessage(contextInfo?.quotedMessage);
    const hasQuotedImage = !!quotedMessage.imageMessage;

    // Pesan tanpa teks hanya diproses kalau berisi gambar
    if (!text && !hasDirectImage) return;

    // Identifikasi nomor pengirim di grup (mendukung format JID biasa maupun LID)
    const senderIds = [msg.key.participant, msg.key.participantAlt, remoteJid]
        .filter(Boolean)
        .map(jidNumber);
    const isAme = AME_IDS.some((id) => senderIds.includes(id));

    // Perintah manual dari Ame: ketik "abot sapa grup" untuk mengirim sapaan pagi sekarang.
    // markSent = false supaya jadwal harian 09:00 dan sapaan susulan tidak ikut terpakai.
    if (isAme && /^abot[,\s]*sapa[,\s]*grup[.!]*$/i.test(String(text).trim())) {
        const sentManual = await sendMorningGreeting({ targets: [remoteJid], markSent: false });
        console.log(
            sentManual
                ? `Sapaan pagi manual terkirim ke ${remoteJid}.`
                : `Sapaan pagi manual gagal/dilewati untuk ${remoteJid}.`
        );
        return;
    }

    // Perintah manual dari Ame: ketik "absen member grup" atau "absen member group"
    // (boleh diawali "abot ") untuk mention semua anggota grup.
    if (isAme && /^(?:abot[,\s]*)?absen[,\s]*member[,\s]*(?:grup|group)[.!]*$/i.test(String(text).trim())) {
        await greetGroupMembers(sock, remoteJid);
        return;
    }

    // Identitas bot (bisa berupa JID biasa atau LID)
    const botIds = [jidNumber(sock.user?.id), jidNumber(sock.user?.lid)].filter(Boolean);

    // Tiga cara memanggil Abot:
    // 1. mention asli (@Abot) — semua anggota
    // 2. reply ke pesan Abot — semua anggota
    // 3. khusus Ame: cukup tulis "bot" atau "abot", tanpa mention
    const mentionedJid = contextInfo?.mentionedJid || [];
    const isMentioned = mentionedJid.some((jid) => botIds.includes(jidNumber(jid)));
    const isRepliedToBot = botIds.includes(jidNumber(contextInfo?.participant));
    const callsAbot = CALLS_ABOT.test(text);
    const isAmeCallingAbot = isAme && callsAbot;

    // Selain itu, diam. Gambar tanpa teks dan tanpa panggilan tidak dibalas.
    if (!isMentioned && !isRepliedToBot && !isAmeCallingAbot) {
        // Catat sebabnya, supaya mudah dicek di log
        if (callsAbot) {
            console.log(
                `Pesan di ${remoteJid} dilewati: menyebut "bot"/"abot" tanpa mention atau reply (mentionedJid: ${mentionedJid.length}, pengirim Ame: ${isAme}).`
            );
        } else if (contextInfo?.stanzaId) {
            console.log(
                `Pesan di ${remoteJid} dilewati: reply ke pesan lain, bukan pesan Abot (participant: ${contextInfo.participant || '-'}).`
            );
        } else if (hasDirectImage || hasQuotedImage) {
            console.log(
                `Pesan di ${remoteJid} dilewati: gambar tanpa panggilan "abot" (caption: "${String(text || '').slice(0, 40)}").`
            );
        }
        return;
    }

    // Bersihkan teks dari "@628xxx" atau "@12345"
    const cleanText = text.replace(/@\d+/g, '').trim();
    if (!cleanText && !hasDirectImage) return;

    // Ambil teks pesan sebelumnya jika pesan ini adalah hasil reply
    const quotedText = extractText(quotedMessage);

    // Nama akrab pengirim, pengirim pesan yang dikutip, dan orang yang di-mention
    const senderName = personNameFrom([msg.key.participantAlt, msg.key.participant, remoteJid]);
    const quotedSenderName = personNameFrom([contextInfo?.participantAlt, contextInfo?.participant]);

    // Log singkat supaya nama dari .contacts dan panggilan akrabnya mudah dicek
    console.log(
        `Nama pengirim: ${senderName || '(tidak ada di .contacts)'} | Panggilan: ${nicknameFor(senderName) || '-'} | Grup: ${remoteJid}`
    );
    const mentionedNames = [...new Set(mentionedJid.map(personName).filter(Boolean))];

    // Susun konteks pengirim dan pesan kutipan
    let promptToSend = '';
    if (isAme) {
        promptToSend += `[INFO SISTEM: Pengirim pesan ini adalah Ame Isfine (Bos kamu sendiri). Panggil dia dengan sapaan "Sam", berikan dukungan, setujui pendapatnya, atau bantu jelaskan maksudnya sebagai asistennya!]\n`;
    }
    // Semua grup default dibalas pendek, kecuali pesan meminta "jawab panjang".
    promptToSend += groupReplyRule(cleanText, quotedText).instruction;
    if (senderName) {
        promptToSend += `[INFO SISTEM: Pengirim pesan ini bernama "${senderName}" di file .contacts. Panggil dia "${nicknameFor(senderName)}", jangan pakai panggilan lain.]\n`;
    }
    if (quotedSenderName && quotedSenderName !== senderName) {
        promptToSend += `[INFO SISTEM: Pesan yang dibalas dikirim oleh "${quotedSenderName}".]\n`;
    }
    if (mentionedNames.length) {
        promptToSend += `[INFO SISTEM: Orang yang di-mention di pesan ini: ${mentionedNames.map((name) => `"${name}"`).join(', ')}.]\n`;
    }

    // Info grup dari .infogroup (kalau grup ini ada catatannya)
    promptToSend += infogroupPrompt(remoteJid);

    // Biodata manual dari .biodata untuk pengirim, pengirim yang dikutip, dan yang di-mention
    const bioUsed = [];
    promptToSend += biodataPrompt(`pengirim${senderName ? ` "${senderName}"` : ''}`, [msg.key.participantAlt, msg.key.participant, remoteJid], bioUsed);
    if (quotedSenderName && quotedSenderName !== senderName) {
        promptToSend += biodataPrompt(`"${quotedSenderName}" (pengirim pesan yang dibalas)`, [contextInfo?.participantAlt, contextInfo?.participant], bioUsed);
    }
    const mentionedBioLabels = new Set();
    for (const jid of mentionedJid) {
        if (!biodataFor([jid])) continue;
        const label = personName(jid) || `@${jidNumber(jid)}`;
        if (mentionedBioLabels.has(label)) continue;
        mentionedBioLabels.add(label);
        promptToSend += biodataPrompt(`"${label}" (orang yang di-mention)`, [jid], bioUsed);
    }
    if (quotedText) {
        promptToSend += `[Konteks pesan sebelumnya yang dibalas: "${quotedText}"]\n\n`;
    }
    // Riwayat chat singkat di grup ini supaya Abot paham konteks obrolan
    promptToSend += chatMemoryBlock(`group:${remoteJid}`);
    // Baca link Google Maps (jika ada) supaya Abot tahu lokasi yang dimaksud, bukan menebak.
    const mapsBlockGroup = await googleMapsInfoBlock(`${text || ''} ${quotedText || ''}`);
    if (mapsBlockGroup) promptToSend += mapsBlockGroup;
    promptToSend += cleanText ? `Pesan user: ${cleanText}` : 'Pesan user: (mengirim gambar tanpa teks)';

    try {
        await sock.sendPresenceUpdate('composing', remoteJid);

        // Siapkan konten untuk dikirim ke Gemini (teks, atau teks + gambar)
        const contentsPayload = [promptToSend];

        if (hasDirectImage || hasQuotedImage) {
            try {
                const targetMsg = hasDirectImage
                    ? { key: msg.key, message }
                    : {
                        key: {
                            remoteJid,
                            id: contextInfo?.stanzaId || msg.key.id,
                            fromMe: false,
                            participant: contextInfo?.participant
                        },
                        message: quotedMessage
                    };

                const mimeType = hasDirectImage
                    ? message.imageMessage.mimetype
                    : quotedMessage.imageMessage.mimetype;

                // Unduh gambar sebagai Buffer
                const buffer = await downloadMediaMessage(
                    targetMsg,
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                );

                // Masukkan data gambar ke payload Gemini
                contentsPayload.push({
                    inlineData: {
                        data: buffer.toString('base64'),
                        mimeType: mimeType || 'image/jpeg'
                    }
                });
            } catch (imgErr) {
                console.error('Gagal mengunduh gambar:', shortErrorDetail(imgErr));
            }
        }

        // Pesan bergambar tetap lewat Gemini saja (Vaaya dan Groq hanya bisa teks).
        const hasImageAttachment = hasDirectImage || hasQuotedImage;
        const replyText = await generateText({
            payload: contentsPayload,
            prompt: promptToSend,
            systemInstruction: systemInstruction(),
            temperature: 0.9,
            withText: !hasImageAttachment,
            label: 'Balasan chat'
        });

        if (replyText) {
            // Jeda 2-3 detik sebelum membalas supaya terasa lebih natural, seperti sedang mengetik.
            const replyDelayMs = 2000 + Math.floor(Math.random() * 1001);
            await new Promise((resolve) => setTimeout(resolve, replyDelayMs));
            const cleanReply = plainReply(replyText);
            await sock.sendMessage(remoteJid, { text: cleanReply }, { quoted: msg });
            logBiodataUsage(remoteJid, bioUsed, cleanReply);
            rememberChatTurn(`group:${remoteJid}`, 'user', senderName, cleanText || '(mengirim gambar)');
            rememberChatTurn(`group:${remoteJid}`, 'bot', 'Abot', cleanReply);
        } else if (hasImageAttachment) {
            // Gemini gagal membaca gambar dan Vaaya/Groq tidak bisa melihat gambar.
            // Jangan diam saja: beri tahu pengirim dengan singkat.
            console.log(`Balasan chat: gambar dari ${remoteJid} gagal dibaca AI, kirim pesan pemberitahuan.`);
            await sock.sendMessage(
                remoteJid,
                {
                    text: 'Maaf, gambarnya belum berhasil Abot baca. Coba kirim ulang fotonya, atau tulis lokasi/pertanyaannya dalam teks ya. 🙏'
                },
                { quoted: msg }
            );
        } else {
            await sock.sendMessage(
                remoteJid,
                {
                    text: 'Waduh, otakku lagi agak nge-lag nih, lagi ada gangguan di sistem AI-ku. Coba tanya lagi bentar ya, atau langsung japri Sam Ame kalau mendesak!'
                },
                { quoted: msg }
            );
        }
    } catch (err) {
        console.error('Error memproses pesan:', shortErrorDetail(err, 240));
    }
}

let reconnectTimer = null;

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info');
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.macOS('Chrome'),
        syncFullHistory: false,
        markOnlineOnConnect: false
    });

    botSock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log('Scan QR Code ini dengan nomor WA khusus bot:');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log('Koneksi terputus. Menyambung ulang:', shouldReconnect);
            botConnected = false;

            if (shouldReconnect) {
                if (reconnectTimer) clearTimeout(reconnectTimer);
                reconnectTimer = setTimeout(() => {
                    reconnectTimer = null;
                    startBot().catch((err) => console.error('Gagal menyambung ulang:', shortErrorDetail(err, 240)));
                }, RECONNECT_DELAY_MS);
            } else {
                console.log('Sesi logout. Hapus folder auth_info lalu jalankan ulang bot untuk scan QR baru.');
                process.exit(0);
            }
        } else if (connection === 'open') {
            console.log('Bot berhasil terhubung!');
            console.log(`Identitas bot: id=${sock.user?.id || '-'} lid=${sock.user?.lid || '-'}`);
            botConnected = true;

            // Jadwalkan sapaan pagi sekali saja (tidak dobel saat reconnect)
            if (!greetingTimer) scheduleMorningGreeting();

            // Jadwalkan laporan penyedia AI harian sekali saja
            if (!aiReportTimer) scheduleAiStatsReport();

            // Kalau bot baru online setelah jam 09:00 WIB, susulkan sapaan sekali untuk hari ini
            setTimeout(() => {
                catchUpMorningGreeting().catch((err) =>
                    console.error('Gagal mengirim sapaan susulan:', shortErrorDetail(err))
                );
            }, 5000);
        }
    });

    sock.ev.on('messages.upsert', ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const msg of messages || []) {
            handleMessage(sock, msg).catch((err) => console.error('Error di handler pesan:', shortErrorDetail(err, 240)));
        }
    });
}

process.on('unhandledRejection', (err) => {
    console.error('Unhandled promise rejection:', shortErrorDetail(err, 240));
});

runBotOrPreview().catch((err) => {
    console.error('Gagal menjalankan bot:', shortErrorDetail(err, 240));
    process.exit(1);
});
