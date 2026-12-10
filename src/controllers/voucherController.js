const { pool } = require("../config/database");
const { cekVoucher, voucherSudahDipakai } = require("../utils/pembayaran");

function bentukVoucher(v, terpakai) {
  return {
    kode: v.kode,
    tipe: "gratis-ongkir",
    nilai: Number(v.nilai) || 0,
    keterangan: v.keterangan || null,
    berlakuSampai: v.berlakuSampai || null,
    syarat: "Hanya untuk Kurir Desa. Tidak terpakai bila memilih Ambil Mandiri.",
    terpakai,
    // false bila admin menonaktifkan voucher atau masa berlakunya habis
    bisaDipakai: !terpakai && Boolean(v.aktif) && Boolean(v.masihBerlaku)
  };
}

// Daftar voucher yang disimpan pengguna, beserta status terpakai/tersedia.
async function listMyVouchers(req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT uv.code AS kode, v.nilai, v.keterangan, v.aktif,
              (v.berlaku_sampai IS NULL OR v.berlaku_sampai >= CURDATE()) AS masihBerlaku,
              DATE_FORMAT(v.berlaku_sampai, '%Y-%m-%d') AS berlakuSampai
         FROM user_vouchers uv
         JOIN vouchers v ON v.code = uv.code
        WHERE uv.user_id = ?
        ORDER BY uv.claimed_at DESC, uv.id DESC`,
      [req.user.id]
    );
    const data = [];
    for (const r of rows) data.push(bentukVoucher(r, await voucherSudahDipakai(pool, req.user.id, r.kode)));
    res.json({ success: true, data });
  } catch (e) {
    console.error("LIST VOUCHERS:", e);
    res.status(500).json({ success: false, message: "Gagal mengambil voucher." });
  }
}

// Klaim/simpan kode voucher. Mengklaim ulang kode yang sama tidak membuat data ganda.
// Kode yang tidak dikenal, dinonaktifkan, kedaluwarsa, atau sudah pernah terpakai ditolak.
async function klaimVoucher(req, res) {
  try {
    const cek = await cekVoucher(pool, req.body?.kode);
    if (cek.error) return res.status(cek.status).json({ success: false, message: cek.error });

    if (await voucherSudahDipakai(pool, req.user.id, cek.voucher.kode)) {
      return res.status(409).json({ success: false, message: "Voucher sudah pernah dipakai dan tidak bisa dipakai lagi." });
    }
    await pool.query("INSERT IGNORE INTO user_vouchers (user_id, code) VALUES (?, ?)", [req.user.id, cek.voucher.kode]);
    res.status(201).json({
      success: true,
      message: "Voucher tersimpan.",
      data: bentukVoucher({ ...cek.voucher, aktif: true, masihBerlaku: true }, false)
    });
  } catch (e) {
    console.error("KLAIM VOUCHER:", e);
    res.status(500).json({ success: false, message: "Gagal menyimpan voucher." });
  }
}

module.exports = { listMyVouchers, klaimVoucher };
