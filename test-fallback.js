// Uji cepat alur AI tanpa menunggu kuota habis.
// Pakai: node test-fallback.js [vaaya|groq|gemini]
// Tanpa argumen = gemini: Vaaya dan Groq dikunci dengan kunci palsu, jadi yang
// menjawab harus Gemini. Contoh: node test-fallback.js groq -> Vaaya dipaksa gagal,
// yang menjawab harus Groq.
const { spawnSync } = require('child_process');

const ORDER = [
    ['vaaya', 'VAAYA_API_KEY'],
    ['groq', 'GROQ_API_KEY'],
    ['gemini', 'GEMINI_API_KEY']
];
const target = process.argv[2] || 'gemini';
const targetIndex = ORDER.findIndex(([name]) => name === target);
if (targetIndex === -1) {
    console.error('Nama tidak dikenal. Pakai: vaaya, groq, atau gemini.');
    process.exit(1);
}

// process.loadEnvFile tidak menimpa variabel yang sudah ada, jadi kunci palsu ini menang.
const env = { ...process.env, AI_FALLBACK_TEST: '1' };
for (let i = 0; i < targetIndex; i += 1) {
    env[ORDER[i][1]] = 'uji-gagal';
}

const result = spawnSync(process.execPath, ['index.js'], { stdio: 'inherit', env });
process.exit(result.status === null ? 1 : result.status);
