// Daftar tabel + jumlah baris tiap tabel dari database di .env, untuk dicocokkan sebelum dan sesudah pindah.
//
//   npm run db:verify                              -> tampilkan saja
//   npm run db:verify -- --simpan sebelum.json     -> simpan hasilnya (jalankan saat .env masih ke MySQL lokal)
//   npm run db:verify -- --bandingkan sebelum.json -> bandingkan dengan hasil yang tersimpan (saat .env ke TiDB)
//
// File .json hanya berisi nama tabel dan jumlah baris (tanpa host/kredensial). Skrip ini hanya membaca data.
require("dotenv").config();
const fs = require("fs");
const { pool } = require("../src/config/database");

function ambilArgumen(argv) {
  const a = { simpan: null, bandingkan: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--simpan") a.simpan = argv[++i];
    else if (argv[i] === "--bandingkan") a.bandingkan = argv[++i];
    else {
      console.error(`Argumen tidak dikenal: ${argv[i]}`);
      process.exit(1);
    }
  }
  return a;
}

async function main() {
  const arg = ambilArgumen(process.argv.slice(2));
  const [[info]] = await pool.query(
    `SELECT VERSION() AS versi, DATABASE() AS db, @@session.time_zone AS zona, NOW() AS sekarang,
            (SELECT DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = DATABASE()) AS kolase`
  );
  console.log(`Database : ${info.db}`);
  console.log(`Versi    : ${info.versi}`);
  console.log(`Kolase   : ${info.kolase}`);
  console.log(`Zona sesi: ${info.zona}  (NOW() = ${info.sekarang instanceof Date ? info.sekarang.toISOString() : info.sekarang})`);

  const [tabel] = await pool.query(
    `SELECT TABLE_NAME AS nama FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`
  );
  const jumlah = {};
  for (const { nama } of tabel) {
    const [[r]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${nama}\``);
    jumlah[nama] = Number(r.n);
  }

  const lebar = Math.max(5, ...Object.keys(jumlah).map((k) => k.length));
  console.log(`\n${"TABEL".padEnd(lebar)}  BARIS`);
  for (const [k, v] of Object.entries(jumlah)) console.log(`${k.padEnd(lebar)}  ${v}`);
  console.log(`${"-".repeat(lebar)}  -----\n${"TOTAL".padEnd(lebar)}  ${Object.values(jumlah).reduce((a, b) => a + b, 0)}  (${Object.keys(jumlah).length} tabel)`);

  if (arg.simpan) {
    fs.writeFileSync(arg.simpan, JSON.stringify({ disimpanPada: new Date().toISOString(), tabel: jumlah }, null, 2));
    console.log(`\nDisimpan ke ${arg.simpan}`);
  }

  let beda = 0;
  if (arg.bandingkan) {
    const lama = JSON.parse(fs.readFileSync(arg.bandingkan, "utf8")).tabel;
    console.log(`\nPerbandingan dengan ${arg.bandingkan}:`);
    const semua = [...new Set([...Object.keys(lama), ...Object.keys(jumlah)])].sort();
    for (const k of semua) {
      if (!(k in jumlah)) { console.log(`  BEDA  ${k}: tidak ada di database ini (sebelumnya ${lama[k]} baris)`); beda++; }
      else if (!(k in lama)) { console.log(`  INFO  ${k}: tabel baru di database ini (${jumlah[k]} baris)`); }
      else if (lama[k] !== jumlah[k]) { console.log(`  BEDA  ${k}: sebelumnya ${lama[k]}, sekarang ${jumlah[k]}`); beda++; }
      else console.log(`  OK    ${k}: ${jumlah[k]}`);
    }
    console.log(beda ? `\n${beda} perbedaan ditemukan.` : "\nSemua tabel yang tersimpan cocok.");
    if (beda) process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error("Verifikasi gagal:", e.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
