const { pool } = require("../config/database");
const { buildSearchTerms, rankProducts } = require("../utils/scanLabels");

// =====================================================
// SCAN PRODUK (foto -> ai-service YOLO -> produk katalog)
// =====================================================

const AI_URL = (process.env.AI_SERVICE_URL || "http://127.0.0.1:5001").replace(/\/+$/, "");
const AI_TIMEOUT_MS = Number(process.env.AI_SERVICE_TIMEOUT_MS) || 30000;
const MIN_CONFIDENCE = Number(process.env.SCAN_MIN_CONFIDENCE) || 0.4;
const MAX_RESULTS = 20;
// Deteksi yang confidence-nya kurang dari sekian kali deteksi terbaik dibuang. Semua model YOLO
// dijalankan pada setiap foto, jadi model yang tidak relevan sering memberi deteksi lemah (>= 0,4).
// 0 = nonaktif.
const REL_CONFIDENCE = Number(process.env.SCAN_REL_CONFIDENCE ?? 0.5);

// Pembatas sederhana (in-memory): inferensi YOLO memakai CPU/GPU, jadi jangan sampai dibanjiri.
const MAX_CONCURRENT = Number(process.env.SCAN_MAX_CONCURRENT) || 3;
const RATE_LIMIT_PER_MIN = Number(process.env.SCAN_RATE_PER_MIN) || 12;
let inFlight = 0;
const hits = new Map(); // userId -> [timestamp, ...]

function overRateLimit(userId) {
  const now = Date.now();
  const recent = (hits.get(userId) || []).filter((t) => now - t < 60000);
  if (recent.length >= RATE_LIMIT_PER_MIN) {
    hits.set(userId, recent);
    return true;
  }
  recent.push(now);
  hits.set(userId, recent);
  return false;
}

class ScanError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function callAiService(file) {
  const mime = file.mimetype && file.mimetype.startsWith("image/") ? file.mimetype : "image/jpeg";
  const form = new FormData();
  form.append("image", new Blob([file.buffer], { type: mime }), file.originalname || "scan.jpg");

  let response;
  try {
    response = await fetch(`${AI_URL}/predict-auto`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    });
  } catch (error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      throw new ScanError(504, "Analisis foto terlalu lama. Coba lagi sebentar.");
    }
    console.error("SCAN: ai-service tidak terjangkau:", error.cause?.code || error.message);
    throw new ScanError(503, "Layanan scan foto sedang tidak aktif. Coba lagi nanti.");
  }

  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (!response.ok || !body || body.success === false) {
    console.error("SCAN: ai-service membalas", response.status, body?.message);
    if (response.status === 400 || response.status === 413) {
      throw new ScanError(400, body?.message || "Foto tidak dapat diproses.");
    }
    if (response.status === 503 && body?.message && /sibuk/i.test(body.message)) {
      throw new ScanError(503, "Layanan scan sedang sibuk. Coba lagi sebentar.");
    }
    throw new ScanError(502, "Layanan scan foto mengalami gangguan.");
  }

  return body;
}

// Satu kelas bisa terdeteksi berkali-kali (banyak cabai di satu foto): ambil confidence tertinggi.
function pickDetections(predictions) {
  const best = new Map();
  for (const p of Array.isArray(predictions) ? predictions : []) {
    const confidence = Number(p.confidence);
    if (!Number.isFinite(confidence) || confidence < MIN_CONFIDENCE) continue;
    const key = `${p.model}|${p.class_name}`;
    if (!best.has(key) || best.get(key).confidence < confidence) {
      best.set(key, { class_name: p.class_name, model: p.model, confidence });
    }
  }
  const sorted = [...best.values()].sort((a, b) => b.confidence - a.confidence);
  const floor = sorted.length ? Math.max(MIN_CONFIDENCE, sorted[0].confidence * REL_CONFIDENCE) : MIN_CONFIDENCE;
  return sorted.filter((d) => d.confidence >= floor).slice(0, 10);
}

async function scanProducts(req, res) {
  const userId = req.user?.id;

  if (!req.file) {
    return res.status(400).json({ success: false, message: "Foto wajib diunggah (field: image)." });
  }

  // Cek "sibuk" dulu: pengguna yang ditolak karena server penuh tidak boleh kehilangan jatah scan-nya.
  if (inFlight >= MAX_CONCURRENT) {
    return res.status(503).json({ success: false, message: "Layanan scan sedang sibuk. Coba lagi sebentar." });
  }

  if (overRateLimit(userId)) {
    return res.status(429).json({ success: false, message: "Terlalu banyak scan. Tunggu semenit lalu coba lagi." });
  }

  inFlight += 1;
  try {
    const ai = await callAiService(req.file);
    if (Array.isArray(ai.skipped_models) && ai.skipped_models.length) {
      console.warn("SCAN: model dilewati:", JSON.stringify(ai.skipped_models));
    }
    const detections = pickDetections(ai.predictions);

    if (!detections.length) {
      return res.json({
        success: true,
        message: "Tidak ada produk yang terdeteksi. Coba foto lebih dekat dengan cahaya terang.",
        detections: [],
        terms: [],
        data: [],
      });
    }

    const terms = buildSearchTerms(detections);

    const [rows] = await pool.execute(
      `SELECT p.*, c.name AS category_name
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       WHERE p.is_visible = 1`
    );

    const ranked = rankProducts(rows, terms, MAX_RESULTS);

    return res.json({
      success: true,
      message: ranked.length
        ? "Produk yang mirip dengan foto ditemukan."
        : "Objek terdeteksi, tetapi belum ada produk yang cocok di katalog.",
      detections,
      terms: terms.slice(0, 10).map((t) => t.term),
      data: ranked.map(({ product, score, matched }) => ({
        ...product,
        scan_score: Number(score.toFixed(3)),
        scan_matched: matched,
      })),
    });
  } catch (error) {
    if (error instanceof ScanError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error("SCAN ERROR:", error);
    return res.status(500).json({ success: false, message: "Gagal memproses scan foto." });
  } finally {
    inFlight -= 1;
  }
}

module.exports = { scanProducts, pickDetections };
