-- Lupa password lewat OTP WhatsApp.
-- Aman dijalankan berulang kali (CREATE TABLE IF NOT EXISTS). Kode OTP dan token pemulihan hanya disimpan
-- dalam bentuk hash (HMAC-SHA256), tidak pernah sebagai teks asli.

CREATE TABLE IF NOT EXISTS password_reset_otps (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    phone VARCHAR(20) NOT NULL,                  -- nomor ternormalisasi, mis. 6288706589263
    otp_hash CHAR(64) NOT NULL,
    attempts TINYINT UNSIGNED NOT NULL DEFAULT 0, -- jumlah salah memasukkan OTP
    expires_at DATETIME NOT NULL,                -- OTP berlaku 5 menit
    used_at DATETIME NULL,                       -- terisi saat OTP dipakai/dibatalkan
    reset_token_hash CHAR(64) NULL,              -- terisi setelah OTP benar
    reset_expires_at DATETIME NULL,              -- token pemulihan berlaku 10 menit
    reset_used_at DATETIME NULL,                 -- terisi saat password berhasil diganti
    created_at DATETIME NOT NULL,
    INDEX idx_pro_phone (phone, id),
    INDEX idx_pro_token (reset_token_hash),
    CONSTRAINT fk_pro_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
