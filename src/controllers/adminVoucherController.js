const { pool } = require("../config/database");

const KODE_VALID = /^[A-Z0-9_-]{3,40}$/;
const TANGGAL_VALID = /^\d{4}-\d{2}-\d{2}$/;
const NILAI_MAKS = 100000;

const SELECT_VOUCHER = `
  SELECT v.id, v.code AS kode, v.nilai, v.keterangan, v.aktif,
         DATE_FORMAT(v.berlaku_sampai, '%Y-%m-%d') AS berlakuSampai,
         (v.berlaku_sampai IS NOT NULL AND v.berlaku_sampai < CURDATE()) AS kedaluwarsa,
         (SELECT COUNT(*) FROM user_vouchers uv WHERE uv.code = v.code) AS tersimpan,
         (SELECT COUNT(*) FROM dashboard_orders o WHERE o.voucher_code = v.code AND o.status <> 'dibatalkan') AS terpakai
    FROM vouchers v`;

const bentuk = (r) => ({
  id: r.id,
  kode: r.kode,
  nilai: Number(r.nilai),
  keterangan: r.keterangan || "",
  aktif: Boolean(r.aktif),
  berlakuSampai: r.berlakuSampai || null,
  kedaluwarsa: Boolean(r.kedaluwarsa),
  tersimpan: Number(r.tersimpan) || 0,
  terpakai: Number(r.terpakai) || 0
});

// Tanggal "YYYY-MM-DD" yang benar-benar ada di kalender (menolak 2026-02-31).
function tanggalAda(t) {
  if (!TANGGAL_VALID.test(t)) return false;
  const d = new Date(`${t}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t;
}

// Validasi bersama untuk tambah & ubah. `parsial` = hanya cek field yang dikirim.
function bacaIsian(body, { parsial }) {
  const out = {};
  const ada = (k) => body[k] !== undefined;

  if (!parsial || ada("nilai")) {
    const nilai = Number(body.nilai);
    if (!Number.isInteger(nilai) || nilai < 1 || nilai > NILAI_MAKS) throw new Error(`Nilai potongan harus bilangan bulat 1 sampai ${NILAI_MAKS}.`);
    out.nilai = nilai;
  }
  if (ada("keterangan")) {
    const k = String(body.keterangan ?? "").trim();
    if (k.length > 255) throw new Error("Keterangan maksimal 255 karakter.");
    out.keterangan = k || null;
  }
  if (ada("aktif")) out.aktif = body.aktif ? 1 : 0;
  if (ada("berlakuSampai")) {
    const t = body.berlakuSampai;
    if (t === null || t === "") out.berlaku_sampai = null;
    else if (tanggalAda(String(t))) out.berlaku_sampai = String(t);
    else throw new Error("Tanggal berlaku tidak valid (format YYYY-MM-DD).");
  }
  return out;
}

async function listVouchers(req, res) {
  try {
    const [rows] = await pool.query(`${SELECT_VOUCHER} ORDER BY v.created_at DESC, v.id DESC`);
    res.json({ success: true, data: rows.map(bentuk) });
  } catch (e) {
    console.error("ADMIN LIST VOUCHERS:", e);
    res.status(500).json({ success: false, message: "Gagal mengambil voucher." });
  }
}

async function createVoucher(req, res) {
  const body = req.body || {};
  const kode = String(body.kode || "").trim().toUpperCase();
  if (!KODE_VALID.test(kode)) return res.status(400).json({ success: false, message: "Kode 3–40 karakter: huruf, angka, strip (-), atau garis bawah (_)." });

  let isian;
  try { isian = bacaIsian(body, { parsial: false }); } catch (e) { return res.status(400).json({ success: false, message: e.message }); }

  try {
    const [r] = await pool.query(
      "INSERT INTO vouchers (code, nilai, keterangan, aktif, berlaku_sampai) VALUES (?, ?, ?, ?, ?)",
      [kode, isian.nilai, isian.keterangan ?? null, isian.aktif ?? 1, isian.berlaku_sampai ?? null]
    );
    const [rows] = await pool.query(`${SELECT_VOUCHER} WHERE v.id = ?`, [r.insertId]);
    res.status(201).json({ success: true, message: "Voucher dibuat.", data: bentuk(rows[0]) });
  } catch (e) {
    if (e.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, message: "Kode voucher sudah ada." });
    console.error("ADMIN CREATE VOUCHER:", e);
    res.status(500).json({ success: false, message: "Gagal membuat voucher." });
  }
}

// Kode voucher tidak bisa diubah (sudah tersimpan di akun pengguna & riwayat pesanan);
// untuk "mengganti" kode, nonaktifkan voucher lama dan buat yang baru.
async function updateVoucher(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ success: false, message: "ID voucher tidak valid." });

  let isian;
  try { isian = bacaIsian(req.body || {}, { parsial: true }); } catch (e) { return res.status(400).json({ success: false, message: e.message }); }
  const kolom = Object.keys(isian);
  if (!kolom.length) return res.status(400).json({ success: false, message: "Tidak ada perubahan yang dikirim." });

  try {
    const [r] = await pool.query(`UPDATE vouchers SET ${kolom.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...kolom.map((k) => isian[k]), id]);
    if (!r.affectedRows) return res.status(404).json({ success: false, message: "Voucher tidak ditemukan." });
    const [rows] = await pool.query(`${SELECT_VOUCHER} WHERE v.id = ?`, [id]);
    res.json({ success: true, message: "Voucher diperbarui.", data: bentuk(rows[0]) });
  } catch (e) {
    console.error("ADMIN UPDATE VOUCHER:", e);
    res.status(500).json({ success: false, message: "Gagal memperbarui voucher." });
  }
}

module.exports = { listVouchers, createVoucher, updateVoucher };
