// Menjalankan file SQL ke database di .env (TiDB Cloud) lewat Node, tanpa klien `mysql`.
//
//   npm run db:migrate                      -> bangun skema dari nol (urutan standar di bawah)
//   npm run db:migrate -- --file dump.sql   -> jalankan file SQL tertentu (mis. hasil mysqldump)
//   npm run db:migrate -- --file dump.sql --tanpa-fk   -> matikan cek foreign key selama impor data
//   npm run db:migrate -- --file dump.sql --hanya-data -> hanya isi data (INSERT/REPLACE); CREATE/ALTER/DROP di file diabaikan
//   npm run db:migrate -- --cek             -> hanya baca & hitung perintah, tanpa menyambung ke database
//
// Aman diulang: kolom/indeks/tabel yang sudah ada dilewati. Tidak ada perintah yang menghapus data.
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");

const ROOT = path.join(__dirname, "..");
// Urutan penting: voucher-admin membutuhkan tabel/kolom dari voucher-pengguna.
const URUTAN_STANDAR = [
  "database/pasar_desa.sql",
  "database/migrations/2026-11-titik-antar-pesanan.sql", // kolom latitude/longitude pesanan (belum ada di pasar_desa.sql)
  "database/migrations/2026-11-voucher-pengguna.sql",
  "database/migrations/2026-11-voucher-admin.sql",
  "database/migrations/2026-11-password-reset-otps-authcontroller.sql",
  "database/migrations/2026-12-payment-notifications-sumber-admin.sql",
  "database/migrations/2026-12-saldo-dompet.sql",
];
// Kode error MySQL/TiDB "sudah ada": 1050 tabel, 1060 kolom, 1061 nama indeks, 1826 nama FK.
const SUDAH_ADA = new Set([1050, 1060, 1061, 1826]);

function ambilArgumen(argv) {
  const a = { files: [], tanpaFk: false, cek: false, hanyaData: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--file") a.files.push(argv[++i]);
    else if (argv[i] === "--tanpa-fk") a.tanpaFk = true;
    else if (argv[i] === "--cek") a.cek = true;
    else if (argv[i] === "--hanya-data") a.hanyaData = true;
    else {
      console.error(`Argumen tidak dikenal: ${argv[i]}`);
      process.exit(1);
    }
  }
  return a;
}

// Memecah isi file SQL menjadi perintah satu per satu. Menghormati tanda kutip, backtick, dan komentar.
// Komentar kondisional MySQL (/*!40101 ... */, seperti pada hasil mysqldump) dijalankan isinya.
function pecahSql(teks) {
  const hasil = [];
  let buf = "";
  let i = 0;
  const n = teks.length;
  while (i < n) {
    const c = teks[i];
    const d = teks[i + 1];
    if (c === "-" && d === "-" && (teks[i + 2] === " " || teks[i + 2] === "\t" || teks[i + 2] === "\n" || teks[i + 2] === "\r" || i + 2 >= n)) {
      while (i < n && teks[i] !== "\n") i++;
      continue;
    }
    if (c === "#") {
      while (i < n && teks[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && d === "*") {
      const akhir = teks.indexOf("*/", i + 2);
      const stop = akhir === -1 ? n : akhir;
      const isi = teks.slice(i + 2, stop);
      const kondisional = /^!\d*/.exec(isi); // /*!40101 ... */ : MySQL menjalankan isinya
      if (kondisional) buf += " " + isi.slice(kondisional[0].length) + " ";
      i = stop + 2;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      while (j < n) {
        if (teks[j] === "\\" && c !== "`") { j += 2; continue; }
        if (teks[j] === c) break;
        j++;
      }
      buf += teks.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === ";") {
      if (buf.trim()) hasil.push(buf.trim());
      buf = "";
      i++;
      continue;
    }
    buf += c;
    i++;
  }
  if (buf.trim()) hasil.push(buf.trim());
  return hasil;
}

const DILEWATI = /^(CREATE\s+DATABASE|USE\s|LOCK\s+TABLES|UNLOCK\s+TABLES)/i;
// Mode --hanya-data: hanya perintah yang mengisi data (dan pengaturan sesi seperti zona waktu / transaksi).
const PERINTAH_DATA = /^(INSERT|REPLACE|SET\s|START\s+TRANSACTION|BEGIN|COMMIT)/i;

async function jalankanFile(conn, rel, hanyaData = false) {
  const file = path.isAbsolute(rel) ? rel : path.resolve(process.cwd(), rel);
  const sumber = fs.existsSync(file) ? file : path.join(ROOT, rel);
  if (!fs.existsSync(sumber)) throw new Error(`File tidak ditemukan: ${rel}`);
  const perintah = pecahSql(fs.readFileSync(sumber, "utf8"));
  let ok = 0, lewat = 0, sudahAda = 0, tabelTakAda = new Set();
  for (const sql of perintah) {
    if (DILEWATI.test(sql) || (hanyaData && !PERINTAH_DATA.test(sql))) { lewat++; continue; }
    try {
      await conn.query(sql);
      ok++;
    } catch (e) {
      if (SUDAH_ADA.has(e.errno)) { sudahAda++; continue; }
      // Data dari tabel yang tidak ada di struktur TiDB (tabel lama yang tak dipakai lagi): dilewati, dilaporkan di akhir.
      if (hanyaData && e.errno === 1146) { tabelTakAda.add((/Table '([^']+)'/.exec(e.message) || [])[1] || "?"); continue; }
      console.error(`\nGAGAL di ${rel}\nPerintah: ${sql.slice(0, 300)}${sql.length > 300 ? " ..." : ""}\nError ${e.errno || ""}: ${e.message}`);
      throw e;
    }
  }
  console.log(`  ${rel}: ${ok} dijalankan, ${sudahAda} dilewati (sudah ada), ${lewat} diabaikan (CREATE DATABASE/USE/LOCK${hanyaData ? "/struktur tabel" : ""})`);
  if (tabelTakAda.size) console.log(`  Data untuk tabel ini dilewati karena tabelnya tidak ada di TiDB: ${[...tabelTakAda].join(", ")}`);
}

async function main() {
  const arg = ambilArgumen(process.argv.slice(2));
  const daftar = arg.files.length ? arg.files : URUTAN_STANDAR;

  if (arg.cek) {
    console.log("Mode --cek (tidak menyambung ke database):");
    for (const rel of daftar) {
      const file = path.isAbsolute(rel) ? rel : (fs.existsSync(path.resolve(process.cwd(), rel)) ? path.resolve(process.cwd(), rel) : path.join(ROOT, rel));
      const p = pecahSql(fs.readFileSync(file, "utf8"));
      console.log(`  ${rel}: ${p.length} perintah`);
    }
    return;
  }

  const { pool, opsiKoneksi, zonaWaktu } = require("../src/config/database"); // memvalidasi .env
  const nama = process.env.DB_NAME.trim();
  if (!/^[A-Za-z0-9_$]+$/.test(nama)) throw new Error("DB_NAME hanya boleh huruf, angka, _ atau $.");

  const conn = await mysql.createConnection(opsiKoneksi({ denganDatabase: false }));
  try {
    const [[v]] = await conn.query("SELECT VERSION() AS versi");
    console.log(`Terhubung ke ${process.env.DB_HOST}:${process.env.DB_PORT} (versi ${v.versi}), database "${nama}"`);

    try {
      await conn.query(`CREATE DATABASE IF NOT EXISTS \`${nama}\``);
    } catch (e) {
      console.log(`  (CREATE DATABASE dilewati: ${e.message})`);
    }
    await conn.query(`USE \`${nama}\``);
    await conn.query(`SET time_zone = '${zonaWaktu.replace(/[^+\-0-9:A-Za-z/_]/g, "")}'`);

    if (!arg.files.length) {
      // Kolase tidak peka huruf besar/kecil seperti MySQL lokal; berlaku untuk tabel yang dibuat setelah ini.
      await conn.query(`ALTER DATABASE \`${nama}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
      console.log("  Kolase database: utf8mb4_general_ci");
    }
    if (arg.tanpaFk) {
      await conn.query("SET foreign_key_checks = 0");
      console.log("  foreign_key_checks dimatikan selama proses ini");
    }

    for (const rel of daftar) await jalankanFile(conn, rel, arg.hanyaData);
    console.log("\nSelesai. Cek hasilnya dengan: npm run db:verify");
  } finally {
    await conn.end();
    await pool.end(); // pool dibuat otomatis oleh database.js; tutup agar skrip bisa berhenti
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
