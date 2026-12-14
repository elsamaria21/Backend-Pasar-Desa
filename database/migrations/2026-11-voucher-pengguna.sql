-- Voucher gratis ongkir sekali pakai per pengguna.
--  * dashboard_orders.voucher_code : voucher yang benar-benar terpakai pada pesanan (hanya Kurir Desa).
--    Voucher dianggap terpakai selama pesanannya tidak 'dibatalkan'; bila pesanan batal/kedaluwarsa, voucher kembali.
--  * user_vouchers                 : voucher yang disimpan pengguna (diklaim), tetap tersimpan walau belum terpakai.
-- Jalankan sekali.
ALTER TABLE dashboard_orders
  ADD COLUMN voucher_code VARCHAR(40) NULL;

ALTER TABLE dashboard_orders
  ADD INDEX idx_dashboard_orders_user_voucher (user_id, voucher_code);

CREATE TABLE IF NOT EXISTS user_vouchers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  code VARCHAR(40) NOT NULL,
  claimed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_user_vouchers_user_code (user_id, code),
  CONSTRAINT fk_user_vouchers_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
