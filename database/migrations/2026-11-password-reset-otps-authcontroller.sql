-- Tabel untuk lupa password OTP di authController.js (forgotPassword / verifyOtp / resetPassword).
-- DISUSUN DARI KODE (tidak ada skrip tabel ini di repo). Aman dijalankan berulang (IF NOT EXISTS);
-- bila tabel sudah ada di databasemu, skrip ini tidak mengubah apa pun.
CREATE TABLE IF NOT EXISTS password_reset_otps (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    phone VARCHAR(20) NOT NULL,
    otp_hash VARCHAR(255) NOT NULL,              -- bcrypt
    attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
    expires_at DATETIME NOT NULL,
    used_at DATETIME NULL,
    verified_at DATETIME NULL,
    reset_token_hash CHAR(64) NULL,
    reset_token_expires_at DATETIME NULL,
    created_at DATETIME NOT NULL,
    INDEX idx_pro_user (user_id, id),
    INDEX idx_pro_token (reset_token_hash),
    CONSTRAINT fk_pro_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
