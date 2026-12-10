const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
const { normalisasiNomor } = require("../utils/nomorTelepon");
const { kirimWhatsapp } = require("../services/whatsappService");

// Lupa password lewat OTP WhatsApp. Tiga langkah, sesuai api_service.dart di aplikasi:
//   POST /api/auth/forgot-password  { phone }                    -> kirim OTP 6 digit
//   POST /api/auth/verify-otp       { phone, otp }               -> { data: { resetToken } }
//   POST /api/auth/reset-password   { resetToken, newPassword }  -> password diganti
//
// Pengamanan: OTP & token hanya disimpan sebagai HMAC; OTP berlaku 5 menit dan hangus setelah 5 kali salah;
// token pemulihan sekali pakai (10 menit); jawaban untuk nomor terdaftar dan tidak terdaftar dibuat sama,
// termasuk pembatasan permintaan, supaya tidak bisa dipakai menebak akun.

const OTP_BERLAKU_MS = 5 * 60_000;
const TOKEN_BERLAKU_MS = 10 * 60_000;
const MAKS_SALAH = 5;
const JEDA_MS = 60_000;
const JAM_MS = 3_600_000;
const MAKS_PER_NOMOR_PER_JAM = 5;
const MAKS_GLOBAL_PER_JAM = 60; // melindungi kuota Fonnte dari permintaan massal ke banyak nomor

const PESAN_KIRIM = "Jika nomor terdaftar, kode OTP telah dikirim ke WhatsApp Anda.";
const PESAN_OTP_GAGAL = "Kode OTP tidak valid atau sudah kedaluwarsa.";
const PESAN_TOKEN_GAGAL = "Token pemulihan tidak valid atau sudah kedaluwarsa. Silakan ulangi proses.";

const hmac = (nilai) => crypto.createHmac("sha256", process.env.JWT_SECRET).update(nilai).digest("hex");
const hashOtp = (userId, otp) => hmac(`otp:${userId}:${otp}`);
const hashToken = (token) => hmac(`reset:${token}`);
const sama = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
const gagal = (res, status, message) => res.status(status).json({ success: false, message });
const akhiran = (nomor) => nomor.slice(-4);

// ---- pembatasan permintaan OTP (di memori; cukup untuk satu instance server) ----
const jejakNomor = new Map();
let jejakGlobal = [];

function catatPermintaan(nomor, sekarang) {
  const segar = (daftar) => daftar.filter((t) => sekarang - t < JAM_MS);
  const nomorIni = segar(jejakNomor.get(nomor) || []);
  jejakGlobal = segar(jejakGlobal);

  const terakhir = nomorIni[nomorIni.length - 1];
  if (terakhir !== undefined && sekarang - terakhir < JEDA_MS) return { ok: false, tungguMs: JEDA_MS - (sekarang - terakhir) };
  if (nomorIni.length >= MAKS_PER_NOMOR_PER_JAM) return { ok: false, tungguMs: JAM_MS - (sekarang - nomorIni[0]) };
  if (jejakGlobal.length >= MAKS_GLOBAL_PER_JAM) return { ok: false, tungguMs: JAM_MS - (sekarang - jejakGlobal[0]) };

  nomorIni.push(sekarang);
  jejakNomor.set(nomor, nomorIni);
  jejakGlobal.push(sekarang);
  if (jejakNomor.size > 2000) {
    for (const [kunci, daftar] of jejakNomor) if (!segar(daftar).length) jejakNomor.delete(kunci);
  }
  return { ok: true };
}

const teksTunggu = (ms) => (ms >= 90_000 ? `${Math.ceil(ms / 60_000)} menit` : `${Math.ceil(ms / 1000)} detik`);

// Nomor di tabel users disimpan sebagaimana diketik saat daftar (0812…, +62 812-…), jadi dicocokkan setelah dinormalkan.
const NOMOR_BERSIH = "REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(phone,' ',''),'-',''),'+',''),'(',''),')',''),'.','')";

async function cariPengguna(nomor) {
  const [baris] = await pool.execute(`SELECT id, phone FROM users WHERE phone IS NOT NULL AND RIGHT(${NOMOR_BERSIH}, 9) = ? LIMIT 5`, [nomor.slice(-9)]);
  const cocok = baris.filter((b) => normalisasiNomor(b.phone) === nomor);
  if (cocok.length > 1) console.warn(`LUPA PASSWORD: lebih dari satu akun memakai nomor …${akhiran(nomor)}, OTP tidak dikirim.`);
  return cocok.length === 1 ? cocok[0] : null;
}

// ---------------------------------------------------------------- 1. minta OTP
async function lupaPassword(req, res) {
  try {
    const nomor = normalisasiNomor(req.body && req.body.phone);
    if (!nomor) return gagal(res, 400, "Nomor WhatsApp tidak valid.");

    const batas = catatPermintaan(nomor, Date.now());
    if (!batas.ok) return gagal(res, 429, `Terlalu sering meminta kode. Coba lagi dalam ${teksTunggu(batas.tungguMs)}.`);

    const pengguna = await cariPengguna(nomor);
    if (!pengguna) return res.json({ success: true, message: PESAN_KIRIM });

    const otp = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    const sekarang = new Date();
    const [masuk] = await pool.execute("INSERT INTO password_reset_otps (user_id, phone, otp_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)", [
      pengguna.id,
      nomor,
      hashOtp(pengguna.id, otp),
      new Date(sekarang.getTime() + OTP_BERLAKU_MS),
      sekarang,
    ]);

    try {
      await kirimWhatsapp(
        nomor,
        `*PasarDesa*\nKode OTP pemulihan kata sandi Anda: *${otp}*\nBerlaku 5 menit. Jangan bagikan kode ini kepada siapa pun, termasuk pihak PasarDesa.`
      );
    } catch (e) {
      await pool.execute("DELETE FROM password_reset_otps WHERE id = ?", [masuk.insertId]);
      console.error(`LUPA PASSWORD: pengiriman WhatsApp ke …${akhiran(nomor)} gagal: ${e.message}`);
      if (e.kode === "TIDAK_DIKONFIGURASI") return gagal(res, 503, "Layanan WhatsApp belum dikonfigurasi. Hubungi admin.");
      return gagal(res, 502, "Gagal mengirim kode lewat WhatsApp. Coba lagi beberapa saat.");
    }

    // OTP lama yang belum terpakai dibatalkan, hanya yang terbaru yang berlaku.
    await pool.execute("UPDATE password_reset_otps SET used_at = ? WHERE user_id = ? AND used_at IS NULL AND id <> ?", [sekarang, pengguna.id, masuk.insertId]);
    return res.json({ success: true, message: PESAN_KIRIM });
  } catch (error) {
    console.error("LUPA PASSWORD ERROR:", error);
    return gagal(res, 500, "Permintaan kode OTP gagal.");
  }
}

// ---------------------------------------------------------------- 2. verifikasi OTP
async function verifikasiOtp(req, res) {
  const nomor = normalisasiNomor(req.body && req.body.phone);
  const otp = String((req.body && req.body.otp) ?? "").trim();
  if (!nomor || !/^\d{6}$/.test(otp)) return gagal(res, 400, "Nomor atau kode OTP tidak valid.");

  let koneksi;
  try {
    koneksi = await pool.getConnection();
    await koneksi.beginTransaction();
    const sekarang = new Date();

    // Hanya OTP terbaru yang belum dipakai; baris dikunci supaya dua verifikasi bersamaan tidak sama-sama lolos.
    const [baris] = await koneksi.execute(
      "SELECT id, user_id, otp_hash, attempts, expires_at FROM password_reset_otps WHERE phone = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE",
      [nomor]
    );
    const otpAktif = baris[0];
    if (!otpAktif || new Date(otpAktif.expires_at) <= sekarang) {
      await koneksi.rollback();
      return gagal(res, 400, PESAN_OTP_GAGAL);
    }

    if (!sama(hashOtp(otpAktif.user_id, otp), otpAktif.otp_hash)) {
      const salah = otpAktif.attempts + 1;
      if (salah >= MAKS_SALAH) {
        await koneksi.execute("UPDATE password_reset_otps SET attempts = ?, used_at = ? WHERE id = ?", [salah, sekarang, otpAktif.id]);
        await koneksi.commit();
        return gagal(res, 429, "Terlalu banyak percobaan salah. Silakan minta kode OTP baru.");
      }
      await koneksi.execute("UPDATE password_reset_otps SET attempts = ? WHERE id = ?", [salah, otpAktif.id]);
      await koneksi.commit();
      return gagal(res, 400, `Kode OTP salah. Sisa percobaan ${MAKS_SALAH - salah}.`);
    }

    const resetToken = crypto.randomBytes(32).toString("hex");
    await koneksi.execute("UPDATE password_reset_otps SET used_at = ?, reset_token_hash = ?, reset_expires_at = ? WHERE id = ?", [
      sekarang,
      hashToken(resetToken),
      new Date(sekarang.getTime() + TOKEN_BERLAKU_MS),
      otpAktif.id,
    ]);
    await koneksi.commit();
    return res.json({ success: true, message: "Kode OTP benar.", data: { resetToken } });
  } catch (error) {
    if (koneksi) await koneksi.rollback().catch(() => {});
    console.error("VERIFIKASI OTP ERROR:", error);
    return gagal(res, 500, "Verifikasi kode OTP gagal.");
  } finally {
    if (koneksi) koneksi.release();
  }
}

// ---------------------------------------------------------------- 3. ganti password
async function resetPassword(req, res) {
  const token = String((req.body && req.body.resetToken) ?? "").trim();
  const passwordBaru = req.body && req.body.newPassword;
  if (!/^[0-9a-f]{64}$/.test(token)) return gagal(res, 400, PESAN_TOKEN_GAGAL);
  if (typeof passwordBaru !== "string" || passwordBaru.length < 8) return gagal(res, 400, "Password minimal 8 karakter.");
  if (passwordBaru.length > 72) return gagal(res, 400, "Password maksimal 72 karakter.");

  let koneksi;
  try {
    koneksi = await pool.getConnection();
    await koneksi.beginTransaction();
    const sekarang = new Date();

    const [baris] = await koneksi.execute("SELECT id, user_id, reset_expires_at FROM password_reset_otps WHERE reset_token_hash = ? AND reset_used_at IS NULL FOR UPDATE", [
      hashToken(token),
    ]);
    const catatan = baris[0];
    if (!catatan || new Date(catatan.reset_expires_at) <= sekarang) {
      await koneksi.rollback();
      return gagal(res, 400, PESAN_TOKEN_GAGAL);
    }

    const hash = await bcrypt.hash(passwordBaru, 10);
    await koneksi.execute("UPDATE users SET password = ? WHERE id = ?", [hash, catatan.user_id]);
    await koneksi.execute("UPDATE password_reset_otps SET reset_used_at = ? WHERE id = ?", [sekarang, catatan.id]);
    // Semua OTP/token lain milik akun ini ikut hangus.
    await koneksi.execute("UPDATE password_reset_otps SET used_at = COALESCE(used_at, ?), reset_used_at = COALESCE(reset_used_at, ?) WHERE user_id = ?", [sekarang, sekarang, catatan.user_id]);
    await koneksi.commit();
    return res.json({ success: true, message: "Password berhasil diubah. Silakan masuk dengan password baru." });
  } catch (error) {
    if (koneksi) await koneksi.rollback().catch(() => {});
    console.error("RESET PASSWORD ERROR:", error);
    return gagal(res, 500, "Penggantian password gagal.");
  } finally {
    if (koneksi) koneksi.release();
  }
}

module.exports = { lupaPassword, verifikasiOtp, resetPassword };
