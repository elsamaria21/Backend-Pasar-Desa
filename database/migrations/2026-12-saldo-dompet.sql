-- Saldo PasarDesa per pengguna, disimpan di server.
-- Saldo = total transaksi berhasil (masuk dikurangi keluar). Setiap transaksi punya `ref` unik per pengguna
-- (mis. topup:TOP-..., bayar:PSD-..., refund:PSD-...) sehingga notifikasi/permintaan ganda tidak menggandakan saldo.
-- Aman dijalankan ulang.
CREATE TABLE IF NOT EXISTS wallet_topups (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  kode VARCHAR(60) NOT NULL UNIQUE,
  user_id INT NOT NULL,
  jumlah BIGINT NOT NULL,
  status ENUM('menunggu','lunas','gagal','kedaluwarsa') NOT NULL DEFAULT 'menunggu',
  midtrans_token VARCHAR(255) NULL,
  midtrans_redirect_url VARCHAR(500) NULL,
  payment_type VARCHAR(50) NULL,
  payment_channel VARCHAR(80) NULL,
  expires_at DATETIME NOT NULL,
  paid_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_wallet_topups_user (user_id, status),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  tipe ENUM('masuk','keluar') NOT NULL,
  jumlah BIGINT NOT NULL,
  judul VARCHAR(150) NOT NULL,
  keterangan VARCHAR(255) NOT NULL DEFAULT '',
  kanal VARCHAR(80) NOT NULL DEFAULT 'Saldo Dompet',
  berhasil TINYINT(1) NOT NULL DEFAULT 1,
  ref VARCHAR(100) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_wallet_ref (user_id, ref),
  INDEX idx_wallet_user_waktu (user_id, created_at),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
