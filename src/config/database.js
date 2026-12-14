// Koneksi database (TiDB Cloud Starter / kompatibel MySQL).
// Semua nilai dibaca dari .env — tidak ada kredensial atau nilai bawaan lokal di sini.
require("dotenv").config();
const fs = require("fs");
const mysql = require("mysql2/promise");

const WAJIB = ["DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME"];
// DB_PASSWORD boleh berupa nilai kosong (mis. MySQL lokal tanpa password), tetapi barisnya harus ada di .env.
const kosong = WAJIB.filter((k) =>
  k === "DB_PASSWORD" ? process.env[k] === undefined : !String(process.env[k] ?? "").trim()
);
if (kosong.length) {
  console.error(
    `Konfigurasi database belum lengkap. Isi di file .env: ${kosong.join(", ")}\n` +
      "Contoh ada di .env.example (nilai diambil dari tombol Connect di TiDB Cloud)."
  );
  process.exit(1);
}

const pakaiSsl = String(process.env.DB_SSL || "").trim().toLowerCase() === "true";
const zonaWaktu = (process.env.DB_TIMEZONE || "+07:00").trim();

function opsiSsl() {
  if (!pakaiSsl) return undefined;
  const ssl = { minVersion: "TLSv1.2", rejectUnauthorized: true };
  const caPath = (process.env.DB_SSL_CA || "").trim();
  if (caPath) ssl.ca = fs.readFileSync(caPath, "utf8");
  return ssl;
}

// Opsi koneksi dipakai bersama oleh pool aplikasi dan skrip di scripts/.
function opsiKoneksi({ denganDatabase = true } = {}) {
  const opsi = {
    host: process.env.DB_HOST.trim(),
    port: Number(process.env.DB_PORT),
    user: process.env.DB_USER.trim(),
    password: process.env.DB_PASSWORD,
    ssl: opsiSsl(),
    // Tanggal dibaca/ditulis memakai zona yang sama dengan sesi database.
    timezone: zonaWaktu,
    connectTimeout: 20000,
  };
  if (denganDatabase) opsi.database = process.env.DB_NAME.trim();
  return opsi;
}

const pool = mysql.createPool({
  ...opsiKoneksi(),

  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  // Server cloud menutup koneksi yang menganggur; tutup lebih dulu dari sisi aplikasi.
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  maxIdle: 5,
  idleTimeout: 60000,
});

// Setiap koneksi baru memakai zona waktu yang sama, supaya NOW()/CURDATE() dan laporan "hari ini" konsisten (WIB).
pool.on("connection", (conn) => {
  const aman = zonaWaktu.replace(/[^+\-0-9:A-Za-z/_]/g, "");
  conn.query(`SET time_zone = '${aman}'`, (err) => {
    if (err) console.error("Gagal mengatur time_zone sesi database:", err.message);
  });
});

async function testConnection() {
  let connection;

  try {
    connection = await pool.getConnection();
    const [[info]] = await connection.query("SELECT VERSION() AS versi");

    console.log(
      `Database berhasil terhubung (${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.DB_NAME}, ` +
        `SSL ${pakaiSsl ? "aktif" : "NONAKTIF"}, versi ${info.versi})`
    );
  } catch (error) {
    console.error("Database gagal terhubung:", error.message);
  } finally {
    if (connection) {
      connection.release();
    }
  }
}

module.exports = {
  pool,
  db: pool,
  testConnection,
  opsiKoneksi,
  zonaWaktu,
};
