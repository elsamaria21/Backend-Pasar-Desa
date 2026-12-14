-- Catatan audit tindakan admin (penanda "perlu refund" dan "refund selesai") memakai sumber 'admin'.
-- Hanya untuk database yang dibuat sebelum perubahan ini; database baru dari pasar_desa.sql sudah memilikinya.
-- Aman dijalankan ulang (definisi yang sama tidak mengubah apa pun).
ALTER TABLE payment_notifications
  MODIFY sumber ENUM('webhook','sinkron','sweeper','admin') NOT NULL DEFAULT 'webhook';
