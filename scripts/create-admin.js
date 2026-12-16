// Membuat (atau memperbarui) SATU-SATUNYA akun admin dashboard langsung di database, tanpa lewat pendaftaran.
// Pemakaian:
//   npm run create-admin -- email@desa.id "Nama Admin"
// Password diminta saat dijalankan (tidak tampak di layar). Untuk otomatis, isi env ADMIN_PASSWORD.
//
// Aturan: hanya boleh ada satu admin. Bila sudah ada admin dengan email lain, skrip berhenti.
// Bila email-nya sama dengan admin yang ada, skrip hanya mengganti nama dan password (mis. lupa password).
require("dotenv").config();
const readline = require("readline");
const bcrypt = require("bcryptjs");
const { pool } = require("../src/config/database");

function tanyaPassword(pertanyaan) {
  return new Promise((selesai) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let tampil = false;
    rl._writeToOutput = (teks) => {
      if (!tampil) { rl.output.write(teks); tampil = true; } // tampilkan pertanyaan, sembunyikan ketikan
      else if (teks.includes("\n")) rl.output.write("\n");
    };
    rl.question(pertanyaan, (jawaban) => { rl.close(); selesai(jawaban); });
  });
}

async function main() {
  const email = String(process.argv[2] || "").trim();
  const nama = String(process.argv[3] || "Admin BUMDes").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.error('Pemakaian: npm run create-admin -- email@desa.id "Nama Admin"');
    process.exit(1);
  }

  const [admin] = await pool.execute("SELECT id, email FROM users WHERE role = 'admin'");
  const lain = admin.filter((a) => String(a.email).toLowerCase() !== email.toLowerCase());
  if (lain.length) {
    console.error(`Sudah ada admin (${lain[0].email}). Sistem ini hanya mengizinkan satu akun admin, jadi tidak ada yang diubah.`);
    process.exitCode = 1;
    return;
  }

  const password = process.env.ADMIN_PASSWORD || (await tanyaPassword("Password admin (min. 8 karakter): "));
  if (String(password).length < 8) {
    console.error("Password minimal 8 karakter.");
    process.exitCode = 1;
    return;
  }
  const hash = await bcrypt.hash(String(password), 10);

  const [ada] = await pool.execute("SELECT id FROM users WHERE email = ? LIMIT 1", [email]);
  if (ada.length) {
    await pool.execute("UPDATE users SET name = ?, password = ?, role = 'admin' WHERE id = ?", [nama, hash, ada[0].id]);
    console.log(`Akun ${email} diperbarui dan menjadi admin.`);
  } else {
    await pool.execute("INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, 'admin')", [nama, email, hash]);
    console.log(`Akun admin ${email} dibuat. Silakan login di dashboard.`);
  }
}

main()
  .catch((e) => { console.error(e.message); process.exitCode = 1; })
  .finally(() => pool.end());
