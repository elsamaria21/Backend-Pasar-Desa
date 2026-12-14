// Aturan pembayaran yang dipakai bersama oleh pembuatan pesanan, pembatalan, dan pembayaran Midtrans.

// Batas bayar (menit). Dashboard menampilkan "dibatalkan otomatis bila tidak dibayar dalam 15 menit".
const MENIT_BAYAR = Number(process.env.PAYMENT_WINDOW_MINUTES) || 15;

// Teks metode bayar dari aplikasi → jenis yang dipahami server.
//   cod      : bayar di tempat
//   saldo    : Saldo PasarDesa (dompet di aplikasi). Saldo tersimpan di server (wallet_transactions): pesanan memotong
//              saldo dalam transaksi yang sama dengan pembuatan pesanan, dan pembatalan mengembalikannya.
//   midtrans : QRIS / VA / e-wallet / kartu lewat Snap
// Dengan { ketat: true } teks yang tidak dikenali menghasilkan null (pemanggil menolak pesanan), bukan diam-diam jadi COD.
// Teks kosong tetap dianggap COD agar aplikasi lama tanpa isian ini tidak rusak.
const KATA_MIDTRANS = /MIDTRANS|QRIS|TRANSFER|\bVA\b|VIRTUAL|E-?WALLET|GOPAY|OVO|\bDANA\b|SHOPEE|LINKAJA|KARTU|KREDIT|CREDIT|DEBIT|\bBANK\b|\bBCA\b|\bBNI\b|\bBRI\b|MANDIRI|PERMATA/;
function jenisMetode(teks, { ketat = false } = {}) {
  const t = String(teks || "").trim().toUpperCase();
  if (!t) return "cod";
  if (t.includes("COD") || t.includes("BAYAR DI TEMPAT") || t.includes("TUNAI")) return "cod";
  if (t.includes("SALDO")) return "saldo";
  if (KATA_MIDTRANS.test(t)) return "midtrans";
  return ketat ? null : "cod";
}


// Ongkir kurir desa (flat). Nilainya sama dengan konstanta di dashboard (ONGKIR_FLAT) dan di aplikasi mobile (_kurirFee);
// server yang menentukan. Voucher gratis ongkir diatur admin di tabel `vouchers` (lihat cekVoucher).
const ONGKIR_KURIR_DESA = Number(process.env.ONGKIR_KURIR_DESA ?? 5000);

// `nilaiVoucher` = potongan ongkir (Rp) dari voucher yang SUDAH divalidasi; 0 bila tanpa voucher.
// Ambil mandiri tidak punya ongkir, jadi potongannya selalu 0 dan voucher tidak terpakai.
function hitungBiaya(opsiPengiriman, nilaiVoucher = 0) {
  const biayaKirim = opsiPengiriman === "ambil-mandiri" ? 0 : ONGKIR_KURIR_DESA;
  const potongan = Math.max(0, Number(nilaiVoucher) || 0);
  return { biayaKirim, diskon: Math.min(biayaKirim, potongan) };
}

// Cari & validasi voucher di database (kode tidak peka huruf besar/kecil).
// Mengembalikan { voucher: { kode, nilai, keterangan } } atau { error, status } bila kode tidak dikenal,
// dinonaktifkan admin, atau sudah lewat masa berlaku. `db` boleh pool atau koneksi transaksi.
async function cekVoucher(db, kode) {
  const k = String(kode || "").trim().toUpperCase();
  if (!k) return { error: "Kode voucher tidak valid.", status: 404 };

  const [rows] = await db.query(
    "SELECT code, nilai, keterangan, aktif, (berlaku_sampai IS NULL OR berlaku_sampai >= CURDATE()) AS masih_berlaku FROM vouchers WHERE code = ? LIMIT 1",
    [k]
  );
  if (!rows.length) return { error: "Kode voucher tidak valid.", status: 404 };

  const v = rows[0];
  if (!v.aktif) return { error: "Voucher ini sudah tidak berlaku.", status: 410 };
  if (!v.masih_berlaku) return { error: "Voucher ini sudah kedaluwarsa.", status: 410 };
  return { voucher: { kode: v.code, nilai: Number(v.nilai), keterangan: v.keterangan || null } };
}

// Voucher sekali pakai per pengguna: terpakai bila ada pesanan miliknya dengan voucher itu yang belum dibatalkan.
// Pesanan yang batal, gagal bayar, atau kedaluwarsa berstatus 'dibatalkan', sehingga vouchernya otomatis kembali.
// `db` boleh pool atau koneksi transaksi.
async function voucherSudahDipakai(db, userId, kode) {
  const [rows] = await db.query(
    "SELECT id FROM dashboard_orders WHERE user_id = ? AND voucher_code = ? AND status <> 'dibatalkan' LIMIT 1",
    [userId, kode]
  );
  return rows.length > 0;
}

module.exports = { MENIT_BAYAR, jenisMetode, hitungBiaya, cekVoucher, voucherSudahDipakai };
