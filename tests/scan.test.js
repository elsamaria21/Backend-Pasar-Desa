// Tes fitur "Cari dengan Foto" (sisi Node). Jalankan: node --test tests/scan.test.js
// Tidak butuh database, ai-service, maupun jaringan: pool MySQL dan fetch diganti tiruan.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// --- tiruan modul database sebelum scanController dimuat ---------------------------------
let dbRows = [];
const dbPath = require.resolve(path.join(__dirname, "../src/config/database"));
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: { pool: { execute: async () => [dbRows] } },
};

const { pickDetections, scanProducts } = require("../src/controllers/scanController");
const { termsFromLabel, buildSearchTerms, rankProducts, normalizeLabel } = require("../src/utils/scanLabels");

// Potongan katalog nyata (database/pasar_desa_baru.sql) + beberapa produk pengganggu.
const P = (id, name, category_name, description = null) => ({ id, name, category_name, description, tag: null });
const CATALOG = [
  P(1, "Beras Pandan Wangi Sukorejo 5kg", "Beras & Gabah", "beras bersih"),
  P(10, "Beras Premium", "Beras & Gabah"),
  P(13, "Beras Putih Karung 10 kg", "Beras & Gabah"),
  P(38, "Jamu Kunyit Asam dan Beras Kencur", "Minuman Desa"),
  P(52, "Gula Pasir Premium", "Dapur & Rumah"),
  P(2, "Cabai Keriting", "Sayur Petik Pagi", "Cabai keriting fresh baru petik"),
  P(17, "Cabai Rawit Merah", "Sayur Petik Pagi"),
  P(14, "Jagung Manis", "Beras & Gabah"),
  P(18, "Timun", "Sayur Petik Pagi"),
  P(19, "Mangga", "Buah Desa"),
  P(20, "Pisang", "Buah Desa"),
  P(21, "Pepaya", "Buah Desa"),
  P(22, "Buah Naga Merah", "Buah Desa"),
  P(33, "Tempe Daun Pisang", "Makanan Olahan"),
  P(35, "Bawang Goreng Sukorejo", "Makanan Olahan"),
  P(11, "Beras Merah", "Beras & Gabah"),
];
const names = (items) => items.map((i) => i.product.name);

// =========================================================================================
// termsFromLabel / normalizeLabel: label nyata dari 9 model + contoh bagian 5E
// =========================================================================================
test("termsFromLabel: label dari kamus Inggris", () => {
  assert.deepEqual(termsFromLabel("tomato"), ["tomat"]);
  assert.deepEqual(termsFromLabel("Bell Pepper"), ["paprika"]);
  assert.deepEqual(termsFromLabel("corn"), ["jagung"]);
  assert.deepEqual(termsFromLabel("red onion"), ["bawang merah"]);
  assert.deepEqual(termsFromLabel("Rotten Apple"), ["apel"]); // "rotten" = kata noise
});

test("termsFromLabel: kelas bernama angka tidak menghasilkan kata kunci", () => {
  assert.deepEqual(termsFromLabel("0"), []);
  assert.deepEqual(termsFromLabel("good1"), []);
  assert.deepEqual(termsFromLabel("good2"), []);
  assert.deepEqual(termsFromLabel(""), []);
  assert.deepEqual(termsFromLabel(null), []);
});

test("termsFromLabel: cabai_keriting_merah -> frasa spesifik + sinonim, tanpa 'merah' tunggal", () => {
  const t = termsFromLabel("cabai_keriting_merah");
  for (const x of ["cabai keriting", "cabai keriting merah", "cabai", "cabe", "lombok"]) assert.ok(t.includes(x), x);
  assert.ok(!t.includes("merah"));
  assert.ok(!t.includes("keriting"));
  assert.deepEqual(termsFromLabel("cabai-keriting-merah").sort(), t.sort()); // nama kelas asli model memakai '-'
});

test("termsFromLabel: CamelCase tanpa pemisah dipecah (kelas 'GoodOnion' dari bawang_merah.pt)", () => {
  assert.equal(normalizeLabel("GoodOnion"), "good onion");
  assert.deepEqual(termsFromLabel("GoodOnion"), ["bawang"]);
  assert.deepEqual(termsFromLabel("Bad_Onion"), ["bawang"]);
  assert.deepEqual(termsFromLabel("BAD"), []);
});

test("termsFromLabel: kelas penyakit/kualitas tidak boleh menjadi kata kunci produk", () => {
  // cabai.pt: "Buah sehat" dulu menghasilkan "buah" -> Buah Naga Merah & seluruh kategori Buah Desa
  assert.deepEqual(termsFromLabel("Buah sehat"), []);
  assert.deepEqual(termsFromLabel("Daun sehat"), []);
  assert.ok(!termsFromLabel("Beras-Tidak-Layak").includes("tidak"));
  assert.ok(!termsFromLabel("Beras-Tidak-Layak").includes("layak"));
});

test("termsFromLabel: frasa kamus 3 kata tidak bocor ke kata tunggalnya", () => {
  // dulu: ["bell","cabai","cabe","lombok","paprika"] -> foto paprika menampilkan cabai
  assert.deepEqual(termsFromLabel("Red Bell Pepper"), ["paprika"]);
});

test("termsFromLabel: 20 kelas fruits_and_vegetables.pt", () => {
  const classes = ["Apple","Banana","Beetroot","Cabbage","Capsicum","Carrot","Cauliflower","Chilli","Corn",
    "Cucumber","Eggplant","Ginger","Lemon","Lettuce","Onion","Pear","Pineapple","Pomegranate","Tomato","Turnip"];
  const empty = classes.filter((c) => termsFromLabel(c).length === 0);
  assert.deepEqual(empty, []);
  // "Turnip" belum ada di kamus (kandidat: lobak), jadi hanya menghasilkan kata Inggrisnya sendiri.
  // ("Lemon" memang sama di kedua bahasa.) Tes ini mengunci daftar kelas yang belum diterjemahkan.
  const untranslated = classes.filter((c) => termsFromLabel(c).join() === c.toLowerCase() && c !== "Lemon");
  assert.deepEqual(untranslated, ["Turnip"]);
});

// =========================================================================================
// buildSearchTerms
// =========================================================================================
test("buildSearchTerms: kata dari nama kelas berbobot lebih tinggi daripada kata dasar model", () => {
  const terms = buildSearchTerms([{ class_name: "corn", model: "jagung", confidence: 0.8 }]);
  const jagung = terms.find((t) => t.term === "jagung");
  assert.equal(jagung.weight, 0.8); // dari kelas; MODEL_TERMS (0.48) tidak menimpa yang lebih besar
});

test("buildSearchTerms: kelas '0' tetap menghasilkan kata kunci dari MODEL_TERMS", () => {
  const terms = buildSearchTerms([{ class_name: "0", model: "jagung", confidence: 0.9 }]);
  assert.deepEqual(terms.map((t) => t.term), ["jagung"]);
  assert.ok(Math.abs(terms[0].weight - 0.54) < 1e-9);
});

test("buildSearchTerms: terurut menurun menurut bobot, tanpa duplikat", () => {
  const terms = buildSearchTerms([
    { class_name: "Chilli", model: "fruits_and_vegetables", confidence: 0.9 },
    { class_name: "Cabe_Jablay", model: "chili", confidence: 0.5 },
  ]);
  const list = terms.map((t) => t.term);
  assert.equal(new Set(list).size, list.length);
  for (let i = 1; i < terms.length; i++) assert.ok(terms[i - 1].weight >= terms[i].weight);
});

// =========================================================================================
// pickDetections
// =========================================================================================
test("pickDetections: masukan bukan array / kosong", () => {
  assert.deepEqual(pickDetections(undefined), []);
  assert.deepEqual(pickDetections(null), []);
  assert.deepEqual(pickDetections({}), []);
  assert.deepEqual(pickDetections([]), []);
});

test("pickDetections: ambang confidence minimal 0.4 dan nilai tak valid dibuang", () => {
  const out = pickDetections([
    { model: "m", class_name: "a", confidence: 0.39 },
    { model: "m", class_name: "b", confidence: "abc" },
    { model: "m", class_name: "c", confidence: undefined },
    { model: "m", class_name: "d", confidence: 0.4 },
  ]);
  assert.deepEqual(out.map((d) => d.class_name), ["d"]);
});

test("pickDetections: kelas sama di model sama -> confidence tertinggi; model berbeda tetap terpisah", () => {
  const out = pickDetections([
    { model: "cabai", class_name: "Buah sehat", confidence: 0.6 },
    { model: "cabai", class_name: "Buah sehat", confidence: 0.9 },
    { model: "chili", class_name: "Buah sehat", confidence: 0.85 },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].confidence, 0.9);
});

test("pickDetections: deteksi lemah dari model tak relevan dibuang (relatif terhadap terbaik)", () => {
  const out = pickDetections([
    { model: "fruits_and_vegetables", class_name: "Tomato", confidence: 0.92 },
    { model: "chili", class_name: "Cabe_Acung_Merah", confidence: 0.41 },
  ]);
  assert.deepEqual(out.map((d) => d.class_name), ["Tomato"]);
});

test("pickDetections: foto banyak objek yang sama kuatnya tetap dipertahankan", () => {
  const out = pickDetections([
    { model: "fruits_and_vegetables", class_name: "Tomato", confidence: 0.9 },
    { model: "cabai_keriting", class_name: "cabai-keriting-merah", confidence: 0.6 },
    { model: "bawang_merah", class_name: "GoodOnion", confidence: 0.55 },
  ]);
  assert.equal(out.length, 3);
});

test("pickDetections: maksimal 10 deteksi", () => {
  const preds = Array.from({ length: 25 }, (_, i) => ({ model: "m", class_name: `k${i}`, confidence: 0.9 }));
  assert.equal(pickDetections(preds).length, 10);
});

// =========================================================================================
// rankProducts (skenario ujung ke ujung label -> skor, memakai katalog nyata)
// =========================================================================================
function rank(dets) {
  return rankProducts(CATALOG, buildSearchTerms(pickDetections(dets)), 20);
}

test("rank: foto cabai keriting tidak memunculkan Buah Naga lewat kelas 'Buah sehat'", () => {
  const r = rank([
    { model: "cabai_keriting", class_name: "cabai-keriting-merah", confidence: 0.85 },
    { model: "cabai", class_name: "Buah sehat", confidence: 0.8 },
  ]);
  assert.equal(r[0].product.name, "Cabai Keriting");
  assert.ok(!names(r).includes("Buah Naga Merah"));
  assert.ok(!names(r).includes("Pepaya"));
});

test("rank: foto tomat (tak ada produk tomat) + deteksi cabai palsu lemah -> kosong, bukan cabai", () => {
  const r = rank([
    { model: "fruits_and_vegetables", class_name: "Tomato", confidence: 0.92 },
    { model: "cabai", class_name: "Buah sehat", confidence: 0.45 },
  ]);
  assert.deepEqual(r, []);
});

test("rank: foto beras -> 'Beras Kencur' (jamu) tidak di atas beras sungguhan", () => {
  const r = rank([{ model: "jenis_beras", class_name: "Beras-Medium", confidence: 0.7 }]);
  const list = names(r);
  const idxJamu = list.indexOf("Jamu Kunyit Asam dan Beras Kencur");
  const lastBeras = list.map((n) => /^Beras/.test(n)).lastIndexOf(true);
  assert.ok(idxJamu === -1 || idxJamu > lastBeras); // di bawah semua produk yang namanya diawali "Beras"
  assert.match(r[0].product.name, /^Beras/);
});

test("rank: 'Beras-Premium' tidak menarik Gula Pasir Premium", () => {
  const r = rank([{ model: "jenis_beras", class_name: "Beras-Premium", confidence: 0.8 }]);
  assert.equal(r[0].product.name, "Beras Premium");
  assert.ok(!names(r).includes("Gula Pasir Premium"));
});

test("rank: pencocokan kata utuh, bukan substring ('bit' tidak cocok 'kabit'), huruf besar/kecil diabaikan", () => {
  const catalog = [P(1, "Kabit Kayu", "X"), P(2, "BIT Segar", "X")];
  const r = rankProducts(catalog, [{ term: "bit", weight: 1 }], 20);
  assert.deepEqual(r.map((x) => x.product.id), [2]);
});

test("rank: frasa multi-kata cocok tanpa peduli urutan kata", () => {
  const r = rankProducts([P(1, "Cabai Merah Keriting", "X")], [{ term: "cabai keriting", weight: 1 }], 5);
  assert.equal(r.length, 1);
});

test("rank: tanpa term / tanpa produk -> []", () => {
  assert.deepEqual(rankProducts(CATALOG, [], 20), []);
  assert.deepEqual(rankProducts([], [{ term: "beras", weight: 1 }], 20), []);
});

test("rank: batas limit dihormati dan karakter regex di term tidak membuat error", () => {
  assert.equal(rankProducts(CATALOG, [{ term: "beras", weight: 1 }], 2).length, 2);
  assert.doesNotThrow(() => rankProducts(CATALOG, [{ term: "c++ (x", weight: 1 }], 5));
});

test("rank: produk kembar nama diurutkan stabil (id besar dulu) dan keduanya tampil", () => {
  const catalog = [P(5, "Beras Pandan Wangi Curah", "X"), P(7, "Beras Pandan Wangi Curah", "X")];
  const r = rankProducts(catalog, [{ term: "beras", weight: 1 }], 20);
  assert.deepEqual(r.map((x) => x.product.id), [7, 5]);
});

// =========================================================================================
// scanProducts: kode status, rate limit, concurrency (fetch & DB ditiru)
// =========================================================================================
function mkRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}
const mkReq = (id, withFile = true) => ({
  user: { id },
  file: withFile ? { buffer: Buffer.from("x"), mimetype: "image/jpeg", originalname: "a.jpg" } : undefined,
});
const aiOk = (predictions) => async () => ({
  ok: true, status: 200, json: async () => ({ success: true, predictions }),
});
const realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; dbRows = []; });

test("scanProducts: tanpa file -> 400", async () => {
  const res = await (async () => { const r = mkRes(); await scanProducts(mkReq(100, false), r); return r; })();
  assert.equal(res.statusCode, 400);
});

test("scanProducts: tidak ada deteksi -> 200, detections kosong, tidak menyentuh database", async () => {
  global.fetch = aiOk([]);
  dbRows = [P(1, "Beras", "X")];
  const res = mkRes(); await scanProducts(mkReq(101), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.detections, []);
  assert.deepEqual(res.body.data, []);
});

test("scanProducts: objek terdeteksi tetapi katalog tidak punya produknya -> detections terisi, data kosong", async () => {
  global.fetch = aiOk([{ model: "fruits_and_vegetables", class_name: "Tomato", confidence: 0.9 }]);
  dbRows = CATALOG;
  const res = mkRes(); await scanProducts(mkReq(102), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.detections.length, 1);
  assert.deepEqual(res.body.data, []);
  assert.match(res.body.message, /belum ada produk/);
});

test("scanProducts: sukses mengembalikan produk + scan_score + scan_matched", async () => {
  global.fetch = aiOk([{ model: "jagung", class_name: "corn", confidence: 0.8 }]);
  dbRows = CATALOG;
  const res = mkRes(); await scanProducts(mkReq(103), res);
  assert.equal(res.body.data[0].name, "Jagung Manis");
  assert.ok(res.body.data[0].scan_score > 0);
  assert.deepEqual(res.body.data[0].scan_matched, ["jagung"]);
});

test("scanProducts: pemetaan error ai-service", async () => {
  const run = async (fetchImpl, uid) => { global.fetch = fetchImpl; const r = mkRes(); await scanProducts(mkReq(uid), r); return r; };

  let r = await run(async () => { const e = new Error("t"); e.name = "TimeoutError"; throw e; }, 110);
  assert.equal(r.statusCode, 504);

  r = await run(async () => { const e = new TypeError("fetch failed"); e.cause = { code: "ECONNREFUSED" }; throw e; }, 111);
  assert.equal(r.statusCode, 503);

  r = await run(async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError("<html>"); } }), 112);
  assert.equal(r.statusCode, 502); // balasan bukan JSON

  r = await run(async () => ({ ok: false, status: 400, json: async () => ({ success: false, message: "Format gambar tidak valid" }) }), 113);
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.message, "Format gambar tidak valid");

  r = await run(async () => ({ ok: false, status: 503, json: async () => ({ success: false, message: "Tidak ada model AI yang bisa dijalankan." }) }), 114);
  assert.equal(r.statusCode, 502);

  r = await run(async () => ({ ok: false, status: 503, json: async () => ({ success: false, message: "Layanan AI sedang sibuk. Coba lagi sebentar." }) }), 115);
  assert.equal(r.statusCode, 503);

  r = await run(async () => ({ ok: true, status: 200, json: async () => ({ success: false, message: "x" }) }), 116);
  assert.equal(r.statusCode, 502); // 200 tetapi success:false
});

test("scanProducts: pengguna yang sama scan ke-13 dalam semenit -> 429; pengguna lain tidak terpengaruh", async () => {
  global.fetch = aiOk([]);
  const codes = [];
  for (let i = 0; i < 13; i++) { const r = mkRes(); await scanProducts(mkReq(200), r); codes.push(r.statusCode); }
  assert.deepEqual(codes.slice(0, 12), Array(12).fill(200));
  assert.equal(codes[12], 429);
  const other = mkRes(); await scanProducts(mkReq(201), other);
  assert.equal(other.statusCode, 200);
});

test("scanProducts: semua pengguna dibatasi 3 scan bersamaan; yang ditolak 'sibuk' tidak kehilangan jatah", async () => {
  const gates = [];
  global.fetch = () => new Promise((resolve) => gates.push(() => resolve({ ok: true, status: 200, json: async () => ({ success: true, predictions: [] }) })));

  const inflight = [300, 301, 302].map((u) => { const r = mkRes(); return { r, p: scanProducts(mkReq(u), r) }; });
  await new Promise((r) => setImmediate(r));
  assert.equal(gates.length, 3);

  const busy = mkRes(); await scanProducts(mkReq(399), busy);
  assert.equal(busy.statusCode, 503);

  gates.forEach((g) => g());
  await Promise.all(inflight.map((x) => x.p));

  // pengguna 399 masih punya 12 jatah penuh
  global.fetch = aiOk([]);
  const codes = [];
  for (let i = 0; i < 12; i++) { const r = mkRes(); await scanProducts(mkReq(399), r); codes.push(r.statusCode); }
  assert.deepEqual(codes, Array(12).fill(200));
});

test("scanProducts: slot concurrency dilepas walau ai-service error (tidak bocor)", async () => {
  global.fetch = async () => { throw new Error("boom"); };
  for (let i = 0; i < 6; i++) { const r = mkRes(); await scanProducts(mkReq(400 + i), r); assert.equal(r.statusCode, 503); }
  global.fetch = aiOk([]);
  const r = mkRes(); await scanProducts(mkReq(410), r);
  assert.equal(r.statusCode, 200);
});
