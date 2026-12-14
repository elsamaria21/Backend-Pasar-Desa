// Uji kompatibilitas cepat ke database di .env (TiDB Cloud atau MySQL). TIDAK mengubah data:
// semua percobaan tulis memakai tabel TEMPORARY yang hilang otomatis saat skrip selesai.
//
//   npm run db:smoke
//
// Yang diuji: JSON_EXTRACT/JSON_REMOVE (seperti kolom products.detail), kolase (huruf besar/kecil),
// GET_LOCK (dipakai kas), transaksi + FOR UPDATE, INSERT IGNORE / ON DUPLICATE KEY, zona waktu, dan
// pembacaan nyata (hanya SELECT) pada tabel products bila sudah ada.
require("dotenv").config();
const { pool, zonaWaktu } = require("../src/config/database");

const hasil = [];
async function uji(nama, fn) {
  try {
    const catatan = await fn();
    hasil.push({ nama, ok: true });
    console.log(`LULUS  ${nama}${catatan ? `  -> ${catatan}` : ""}`);
  } catch (e) {
    hasil.push({ nama, ok: false });
    console.log(`GAGAL  ${nama}  -> ${e.message}`);
  }
}
function harus(kondisi, pesan) {
  if (!kondisi) throw new Error(pesan);
}

async function main() {
  const conn = await pool.getConnection();
  try {
    const [[v]] = await conn.query("SELECT VERSION() AS versi, DATABASE() AS db");
    console.log(`Menguji ${v.db} (versi ${v.versi})\n`);

    await uji("skema lengkap: tabel & kolom yang dipakai alur pesanan", async () => {
      const perluTabel = ["users", "products", "dashboard_orders", "dashboard_order_items", "dashboard_cash_transactions", "order_reviews", "carts",
        "vouchers", "user_vouchers", "password_reset_otps", "payment_notifications"];
      const perluKolom = ["order_code", "user_id", "customer_name", "address", "rt_rw", "patokan", "drop_point", "latitude", "longitude", "opsi_pengiriman",
        "payment_method", "phone", "notes", "status", "total", "biaya_kirim", "diskon", "voucher_code", "kurir", "komplain", "kirim_ulang", "tiba_di_pos_pada",
        "alasan_batal", "dibatalkan_oleh", "dibatalkan_pada", "payment_status", "payment_type", "payment_channel", "paid_at", "payment_expires_at",
        "midtrans_token", "midtrans_redirect_url", "midtrans_transaction_id", "id_pembayaran"];
      const [t] = await conn.query("SELECT TABLE_NAME AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()");
      const [k] = await conn.query("SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'dashboard_orders'");
      const ada = new Set(t.map((x) => x.n)), adaK = new Set(k.map((x) => x.n));
      const hilangT = perluTabel.filter((x) => !ada.has(x)), hilangK = perluKolom.filter((x) => !adaK.has(x));
      harus(!hilangT.length && !hilangK.length,
        `kurang tabel [${hilangT.join(", ")}] kolom dashboard_orders [${hilangK.join(", ")}]. Jalankan: npm run db:migrate`);
    });

    await uji("zona waktu sesi sesuai DB_TIMEZONE", async () => {
      const [[r]] = await conn.query("SELECT @@session.time_zone AS zona, DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i') AS sekarang, CURDATE() AS hari");
      harus(r.zona === zonaWaktu, `zona sesi ${r.zona}, seharusnya ${zonaWaktu}`);
      return `${r.zona}, sekarang ${r.sekarang}`;
    });

    await uji("TIMESTAMPDIFF & NOW() (batas waktu bayar)", async () => {
      const [[r]] = await conn.query("SELECT TIMESTAMPDIFF(MINUTE, NOW(), NOW() + INTERVAL 15 MINUTE) AS menit");
      harus(Number(r.menit) === 15, `hasil ${r.menit}`);
    });

    await conn.query("DROP TEMPORARY TABLE IF EXISTS tmp_smoke_detail");
    await conn.query("CREATE TEMPORARY TABLE tmp_smoke_detail (id INT PRIMARY KEY, detail JSON NULL)");
    await conn.query("INSERT INTO tmp_smoke_detail VALUES (1, ?)", [
      JSON.stringify({ label: "Panen Baru", labels: ["Murni 100%"], spesifikasi: { berat: 1 } }),
    ]);

    await uji("JSON_EXTRACT pada kolom JSON", async () => {
      const [[r]] = await conn.query(
        "SELECT JSON_UNQUOTE(JSON_EXTRACT(detail, '$.label')) AS label, JSON_UNQUOTE(JSON_EXTRACT(detail, '$.spesifikasi.berat')) AS berat FROM tmp_smoke_detail WHERE id = 1"
      );
      harus(r.label === "Panen Baru" && String(r.berat) === "1", `hasil ${JSON.stringify(r)}`);
    });

    await uji("JSON_REMOVE menghapus satu kunci tanpa merusak sisanya", async () => {
      await conn.query("UPDATE tmp_smoke_detail SET detail = JSON_REMOVE(detail, '$.label') WHERE id = 1");
      const [[r]] = await conn.query(
        "SELECT JSON_CONTAINS_PATH(detail, 'one', '$.label') AS ada_label, JSON_UNQUOTE(JSON_EXTRACT(detail, '$.spesifikasi.berat')) AS berat FROM tmp_smoke_detail WHERE id = 1"
      );
      harus(Number(r.ada_label) === 0, "kunci label masih ada");
      harus(String(r.berat) === "1", "kunci lain ikut hilang");
    });

    await uji("JSON_REMOVE pada isi products.detail (hanya SELECT, data asli tidak diubah)", async () => {
      const [ada] = await conn.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products'");
      if (!ada.length) return "dilewati: tabel products belum ada";
      const [[r]] = await conn.query(
        "SELECT COUNT(*) AS punya_label FROM products WHERE JSON_EXTRACT(detail, '$.label') IS NOT NULL OR JSON_EXTRACT(detail, '$.labels') IS NOT NULL"
      );
      await conn.query("SELECT JSON_REMOVE(detail, '$.label', '$.labels') AS d FROM products WHERE detail IS NOT NULL LIMIT 1");
      return `${r.punya_label} produk masih punya kunci label/labels`;
    });

    await conn.query("DROP TEMPORARY TABLE IF EXISTS tmp_smoke_kolase");
    await conn.query("CREATE TEMPORARY TABLE tmp_smoke_kolase (email VARCHAR(150) NOT NULL, nama VARCHAR(100), UNIQUE KEY uq_email (email))");
    await conn.query("INSERT INTO tmp_smoke_kolase VALUES ('Admin@Desa.id', 'Tomat Segar')");

    await uji("kolase: login email & pencarian tidak peka huruf besar/kecil", async () => {
      const [a] = await conn.query("SELECT 1 FROM tmp_smoke_kolase WHERE email = 'admin@desa.id'");
      const [b] = await conn.query("SELECT 1 FROM tmp_smoke_kolase WHERE nama LIKE '%TOMAT%'");
      harus(a.length === 1 && b.length === 1,
        "database ini PEKA huruf besar/kecil (login 'Admin@..' vs 'admin@..' dan pencarian 'Tomat' vs 'tomat' bisa beda). " +
        "Jalankan: ALTER DATABASE <nama> COLLATE utf8mb4_general_ci, lalu buat ulang tabel, atau gunakan npm run db:migrate pada database baru.");
    });

    await uji("INSERT IGNORE & ON DUPLICATE KEY UPDATE", async () => {
      await conn.query("INSERT IGNORE INTO tmp_smoke_kolase (email, nama) VALUES ('Admin@Desa.id', 'x')");
      await conn.query("INSERT INTO tmp_smoke_kolase (email, nama) VALUES ('Admin@Desa.id', 'Baru') ON DUPLICATE KEY UPDATE nama = VALUES(nama)");
      const [[r]] = await conn.query("SELECT COUNT(*) AS n, MAX(nama) AS nama FROM tmp_smoke_kolase");
      harus(Number(r.n) === 1 && r.nama === "Baru", `hasil ${JSON.stringify(r)}`);
    });

    await uji("GET_LOCK / RELEASE_LOCK (kunci kas)", async () => {
      const [[a]] = await conn.query("SELECT GET_LOCK('pasardesa_smoke', 5) AS dapat");
      harus(Number(a.dapat) === 1, "kunci tidak didapat");
      const [[b]] = await conn.query("SELECT RELEASE_LOCK('pasardesa_smoke') AS lepas");
      harus(Number(b.lepas) === 1, "kunci tidak terlepas");
    });

    await uji("transaksi + SELECT ... FOR UPDATE (di-rollback)", async () => {
      await conn.beginTransaction();
      try {
        await conn.query("SELECT id FROM users LIMIT 1 FOR UPDATE");
      } finally {
        await conn.rollback();
      }
    });
  } finally {
    conn.release();
  }

  const gagal = hasil.filter((h) => !h.ok).length;
  console.log(`\n${hasil.length - gagal} lulus, ${gagal} gagal.`);
  if (gagal) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error("Uji kompatibilitas berhenti:", e.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
