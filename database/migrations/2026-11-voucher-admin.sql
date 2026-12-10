-- Voucher dikelola admin lewat dashboard (sebelumnya kode voucher ditulis langsung di kode server).
-- Jalankan SETELAH 2026-11-voucher-pengguna.sql. Jalankan sekali.
--   aktif          : admin bisa menonaktifkan voucher tanpa menghapus riwayatnya
--   berlaku_sampai : tanggal terakhir voucher bisa dipakai (NULL = tanpa batas)
--   nilai          : potongan ongkir (Rp). Potongan tidak pernah melebihi ongkir pesanan.
CREATE TABLE IF NOT EXISTS vouchers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(40) NOT NULL,
  nilai INT NOT NULL,
  keterangan VARCHAR(255) NULL,
  aktif TINYINT(1) NOT NULL DEFAULT 1,
  berlaku_sampai DATE NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_vouchers_code (code)
);

-- Voucher yang sudah dipakai di aplikasi sebelumnya.
INSERT IGNORE INTO vouchers (code, nilai, keterangan) VALUES ('PANENRAYA', 5000, 'Gratis ongkir Kurir Desa');
