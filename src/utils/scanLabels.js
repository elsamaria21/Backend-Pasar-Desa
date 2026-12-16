// Pemetaan hasil deteksi YOLO (ai-service) -> kata kunci pencarian produk di tabel `products`.
//
// Label dari model bisa berbahasa Inggris ("tomato", "Bell Pepper"), nama kelas dataset
// ("cabai_keriting_merah"), atau angka. Di sini semuanya dinormalkan lalu diterjemahkan ke
// kata Indonesia yang kemungkinan besar dipakai pada nama produk komoditas.

// Kata kunci dasar per model. Dipakai walau nama kelas dari model tidak informatif
// (mis. model "jagung" yang kelasnya hanya "corn" atau "0").
const MODEL_TERMS = {
  jenis_beras: ["beras"],
  bawang_merah: ["bawang merah"],
  bawang_putih: ["bawang putih"],
  cabai_keriting: ["cabai keriting", "cabai"],
  cabai: ["cabai"],
  chili: ["cabai"],
  timun: ["timun", "mentimun"],
  jagung: ["jagung"],
  // fruits_and_vegetables: tanpa kata dasar, sepenuhnya bergantung pada nama kelas.
};

// Inggris -> daftar sinonim Indonesia. Kunci memakai huruf kecil tanpa spasi ganda.
const EN_TO_ID = {
  apple: ["apel"],
  banana: ["pisang"],
  orange: ["jeruk"],
  lemon: ["lemon", "jeruk nipis"],
  lime: ["jeruk nipis"],
  mango: ["mangga"],
  pineapple: ["nanas"],
  watermelon: ["semangka"],
  melon: ["melon"],
  grape: ["anggur"],
  grapes: ["anggur"],
  strawberry: ["stroberi"],
  papaya: ["pepaya"],
  avocado: ["alpukat"],
  pear: ["pir"],
  peach: ["persik"],
  kiwi: ["kiwi"],
  coconut: ["kelapa"],
  pomegranate: ["delima"],
  tomato: ["tomat"],
  potato: ["kentang"],
  "sweet potato": ["ubi jalar", "ubi"],
  carrot: ["wortel"],
  cabbage: ["kol", "kubis"],
  cauliflower: ["kembang kol"],
  broccoli: ["brokoli"],
  cucumber: ["timun", "mentimun"],
  eggplant: ["terong"],
  aubergine: ["terong"],
  onion: ["bawang"],
  "red onion": ["bawang merah"],
  shallot: ["bawang merah"],
  garlic: ["bawang putih"],
  corn: ["jagung"],
  maize: ["jagung"],
  sweetcorn: ["jagung"],
  chili: ["cabai", "cabe"],
  chilli: ["cabai", "cabe"],
  "chili pepper": ["cabai", "cabe"],
  pepper: ["cabai", "paprika"],
  "bell pepper": ["paprika"],
  capsicum: ["paprika"],
  jalapeno: ["cabai"],
  spinach: ["bayam"],
  lettuce: ["selada"],
  kale: ["kale"],
  pumpkin: ["labu"],
  ginger: ["jahe"],
  turmeric: ["kunyit"],
  cassava: ["singkong"],
  radish: ["lobak"],
  beetroot: ["bit"],
  beet: ["bit"],
  bean: ["buncis", "kacang"],
  beans: ["buncis", "kacang"],
  peas: ["kacang polong"],
  peanut: ["kacang tanah"],
  mushroom: ["jamur"],
  rice: ["beras"],
  celery: ["seledri"],
  leek: ["daun bawang"],
  okra: ["okra"],
  zucchini: ["zukini"],
  asparagus: ["asparagus"],
};

// Sinonim sesama bahasa Indonesia, agar "cabe" menemukan produk bertuliskan "cabai" dan sebaliknya.
const ID_SYNONYMS = {
  cabai: ["cabai", "cabe", "lombok"],
  cabe: ["cabai", "cabe", "lombok"],
  timun: ["timun", "mentimun"],
  mentimun: ["timun", "mentimun"],
  singkong: ["singkong", "ubi kayu"],
  kol: ["kol", "kubis"],
  kubis: ["kol", "kubis"],
};

// Kata penjelas (Inggris) pada nama kelas yang tidak membantu pencarian.
const NOISE_WORDS = new Set([
  "fresh", "ripe", "unripe", "raw", "rotten", "stale", "good", "bad", "whole",
  "red", "green", "yellow", "white", "black", "big", "small",
]);

// Kata sifat Indonesia: tidak boleh jadi kata kunci tunggal (mis. "merah" akan cocok ke
// "bawang merah" sekaligus "beras merah"), tapi tetap dipakai di dalam frasa ("bawang merah").
const GENERIC_ID = new Set([
  "merah", "hijau", "kuning", "putih", "hitam", "keriting", "besar", "kecil",
  "segar", "busuk", "matang", "mentah", "muda", "tua",
  // Kata dari nama kelas model penyakit/kualitas (cabai.pt: "Buah sehat", "Daun sehat";
  // jenis_beras.pt: "Beras-Tidak-Layak"). Sendirian tidak boleh mencari produk ("buah" -> Buah Naga).
  "sehat", "tidak", "layak", "buah", "daun",
]);

function normalizeLabel(label) {
  return String(label || "")
    .replace(/([a-z])([A-Z])/g, "$1 $2") // "GoodOnion" -> "Good Onion"
    .toLowerCase()
    .replace(/[_\-./]+/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isMeaningful(text) {
  // Kata berangka ("0", "good1", "good2") adalah nomor kelas dataset, bukan nama produk.
  return text.length >= 3 && !/\d/.test(text);
}

function expandId(term) {
  return ID_SYNONYMS[term] || [term];
}

function addTranslated(out, key) {
  EN_TO_ID[key].forEach((t) => expandId(t).forEach((x) => out.add(x)));
}

// Mengubah satu label menjadi daftar kata kunci Indonesia (sudah dideduplikasi).
function termsFromLabel(label) {
  const text = normalizeLabel(label);
  if (!isMeaningful(text)) return [];

  // Frasa penuh dikenal di kamus (mis. "bell pepper", "red onion").
  if (EN_TO_ID[text]) {
    const out = new Set();
    addTranslated(out, text);
    return [...out];
  }

  const words = text.split(" ").filter((w) => isMeaningful(w) && !NOISE_WORDS.has(w));
  if (!words.length) return [];

  const out = new Set();

  // Frasa dua kata berurutan ("cabai keriting", "bell pepper"). Bila frasa ada di kamus, kedua
  // katanya dianggap terpakai agar tidak diterjemahkan lagi sendiri-sendiri
  // ("red bell pepper" tidak boleh ikut mencari "cabai" lewat kata "pepper").
  const used = new Set();
  for (let i = 0; i < words.length - 1; i++) {
    const pair = `${words[i]} ${words[i + 1]}`;
    if (EN_TO_ID[pair]) {
      addTranslated(out, pair);
      used.add(i);
      used.add(i + 1);
    } else if (!(GENERIC_ID.has(words[i]) && GENERIC_ID.has(words[i + 1]))) {
      out.add(pair);
    }
  }

  // Kata tunggal: terjemahkan bila ada di kamus, selain itu anggap sudah bahasa Indonesia
  // (kecuali kata sifat generik).
  words.forEach((word, i) => {
    if (used.has(i)) return;
    if (EN_TO_ID[word]) addTranslated(out, word);
    else if (!GENERIC_ID.has(word)) expandId(word).forEach((x) => out.add(x));
  });

  // Frasa utuh bila lebih dari dua kata.
  if (words.length > 2) out.add(words.join(" "));

  return [...out];
}

// Dari daftar deteksi (class_name, model, confidence) -> daftar kata kunci berbobot.
// Bobot kata dari nama kelas lebih tinggi daripada kata dasar model.
function buildSearchTerms(detections) {
  const weights = new Map(); // term -> bobot tertinggi
  const sources = new Map(); // term -> deteksi pemicu

  function add(term, weight, detection) {
    if (!weights.has(term) || weights.get(term) < weight) {
      weights.set(term, weight);
      sources.set(term, detection);
    }
  }

  for (const d of detections) {
    const conf = Number(d.confidence) || 0;

    for (const term of termsFromLabel(d.class_name)) {
      add(term, conf, d);
    }
    for (const term of MODEL_TERMS[d.model] || []) {
      add(term, conf * 0.6, d);
    }
  }

  return [...weights.entries()]
    .map(([term, weight]) => ({ term, weight, detection: sources.get(term) }))
    .sort((a, b) => b.weight - a.weight);
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Mencocokkan sebagai kata utuh agar "bit" tidak cocok dengan "kabit". Frasa multi-kata cocok
// bila SEMUA katanya ada, tanpa peduli urutan ("cabai keriting" cocok ke "Cabai Merah Keriting").
function containsWord(haystack, term) {
  if (!haystack) return false;
  return term
    .split(" ")
    .every((w) => new RegExp(`(^|[^a-z0-9])${escapeRegex(w)}([^a-z0-9]|$)`).test(haystack));
}

// Memberi skor pada produk. Cocok di nama paling bernilai, lalu tag/kategori, lalu deskripsi.
function scoreProduct(product, terms) {
  const name = normalizeLabel(product.name);
  const tag = normalizeLabel(product.tag);
  const category = normalizeLabel(product.category_name);
  const description = normalizeLabel(product.description);

  let score = 0;
  const matched = new Set();

  for (const { term, weight } of terms) {
    let hit = 0;
    if (containsWord(name, term)) {
      // Nama yang diawali kata kunci ("Beras Putih ...") lebih relevan daripada yang hanya
      // memuatnya di tengah ("Jamu Kunyit Asam dan Beras Kencur").
      hit = name === term || name.startsWith(`${term} `) ? 1.15 : 1.0;
    }
    else if (containsWord(tag, term) || containsWord(category, term)) hit = 0.5;
    else if (containsWord(description, term)) hit = 0.25;

    if (hit > 0) {
      // Frasa lebih panjang (lebih spesifik) diberi bonus kecil.
      const specificity = 1 + 0.15 * (term.split(" ").length - 1);
      score += hit * weight * specificity;
      matched.add(term);
    }
  }

  return { score, matched: [...matched] };
}

// minRelative: buang produk yang skornya jauh di bawah produk teratas (kecocokan sampingan
// dari deteksi lemah / kata di deskripsi). 0 = nonaktif.
function rankProducts(products, terms, limit = 20, minRelative = 0.70) {
  const scored = products
    .map((product) => {
      const { score, matched } = scoreProduct(product, terms);
      return { product, score, matched };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || b.product.id - a.product.id);

  const floor = scored.length ? scored[0].score * minRelative : 0;
  return scored.filter((item) => item.score >= floor).slice(0, limit);
}

module.exports = {
  normalizeLabel,
  termsFromLabel,
  buildSearchTerms,
  scoreProduct,
  rankProducts,
};
