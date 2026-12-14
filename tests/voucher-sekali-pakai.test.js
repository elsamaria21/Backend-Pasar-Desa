// Uji voucher: sekali pakai per pengguna, hanya Kurir Desa, dan dikelola admin (tabel `vouchers`).
// Menjalankan controller ASLI terhadap database tiruan di memori.
//   Jalankan dari folder backend:  node tests/voucher-sekali-pakai.test.js
const path = require("path");
const root = process.cwd();

// ---- database tiruan di memori ----
const HARI_INI = "2026-11-30";
const db = {
  orders: [], userVouchers: [], nextId: 1, locks: 0,
  vouchers: [{ id: 1, code: "PANENRAYA", nilai: 5000, keterangan: "Gratis ongkir Kurir Desa", aktif: 1, berlaku_sampai: null }],
  nextVoucherId: 2
};
const masihBerlaku = (v) => v.berlaku_sampai === null || v.berlaku_sampai >= HARI_INI;

function q(sql, params = []) {
  const s = sql.replace(/\s+/g, " ").trim();

  // --- pengguna & pesanan ---
  if (/^SELECT id FROM users WHERE id = \? FOR UPDATE/.test(s)) { db.locks++; return [[{ id: params[0] }]]; }
  if (/^SELECT COUNT\(\*\) AS n FROM dashboard_orders WHERE user_id = \? AND status = 'pending'/.test(s)) {
    return [[{ n: db.orders.filter(o => o.user_id === params[0] && o.status === "pending").length }]];
  }
  if (/^SELECT o\.id, i\.product_id, i\.quantity FROM dashboard_orders o JOIN dashboard_order_items i/.test(s)) return [[]]; // tanpa pesanan kembar
  if (/^DELETE FROM carts/.test(s)) return [{}];
  if (/^SELECT DISTINCT voucher_code FROM dashboard_orders WHERE user_id = \?/.test(s)) {
    const kode = [...new Set(db.orders.filter(o => o.user_id === params[0] && o.voucher_code && o.status !== "dibatalkan").map(o => o.voucher_code))];
    return [kode.map(k => ({ voucher_code: k }))];
  }
  if (/^SELECT id FROM dashboard_orders WHERE user_id = \? AND voucher_code = \? AND status <> 'dibatalkan'/.test(s)) {
    return [db.orders.filter(o => o.user_id === params[0] && o.voucher_code === params[1] && o.status !== "dibatalkan")];
  }
  if (/^SELECT id, name, price, stock, unit, tag, is_visible FROM products/.test(s)) return [[{ id: 1, name: "Beras", price: 40000, stock: 100, unit: "kg", tag: null, is_visible: 1 }]];
  if (/^SELECT name FROM users/.test(s)) return [[{ name: "Budi" }]];
  if (/^INSERT INTO dashboard_orders/.test(s)) {
    const values = s.split("VALUES")[1];
    const placeholders = (values.match(/\?/g) || []).length;
    const cols = s.match(/\(([^)]*)\)\s*VALUES/)[1].split(",").map(x => x.trim());
    if (placeholders !== params.length) throw new Error(`placeholder ${placeholders} != parameter ${params.length}`);
    const get = (n) => params[cols.indexOf(n)];
    const row = { id: db.nextId++, user_id: get("user_id"), voucher_code: get("voucher_code"), biaya_kirim: get("biaya_kirim"), diskon: get("diskon"), status: get("status") };
    db.orders.push(row);
    return [{ insertId: row.id }];
  }
  if (/^INSERT INTO dashboard_order_items/.test(s) || /^UPDATE products/.test(s)) return [{}];

  // --- voucher milik pengguna ---
  if (/^INSERT IGNORE INTO user_vouchers/.test(s)) {
    if (!db.userVouchers.some(v => v.user_id === params[0] && v.code === params[1])) db.userVouchers.push({ user_id: params[0], code: params[1] });
    return [{}];
  }
  if (/FROM user_vouchers uv JOIN vouchers v ON v.code = uv.code WHERE uv.user_id = \?/.test(s)) {
    const rows = [];
    for (const uv of db.userVouchers.filter(x => x.user_id === params[0]).reverse()) {
      const v = db.vouchers.find(x => x.code === uv.code); if (!v) continue;
      rows.push({ kode: v.code, nilai: v.nilai, keterangan: v.keterangan, aktif: v.aktif, masihBerlaku: masihBerlaku(v) ? 1 : 0, berlakuSampai: v.berlaku_sampai });
    }
    return [rows];
  }

  // --- tabel vouchers ---
  if (/^SELECT code, nilai, keterangan, aktif, \(berlaku_sampai IS NULL OR berlaku_sampai >= CURDATE\(\)\) AS masih_berlaku FROM vouchers WHERE code = \? LIMIT 1/.test(s)) {
    const v = db.vouchers.find(x => x.code === params[0]);
    return [v ? [{ code: v.code, nilai: v.nilai, keterangan: v.keterangan, aktif: v.aktif, masih_berlaku: masihBerlaku(v) ? 1 : 0 }] : []];
  }
  if (/^SELECT v\.id, v\.code AS kode/.test(s)) {
    let list = db.vouchers.slice().reverse();
    if (/WHERE v\.id = \?/.test(s)) list = list.filter(v => v.id === params[0]);
    return [list.map(v => ({
      id: v.id, kode: v.code, nilai: v.nilai, keterangan: v.keterangan, aktif: v.aktif, berlakuSampai: v.berlaku_sampai,
      kedaluwarsa: v.berlaku_sampai !== null && v.berlaku_sampai < HARI_INI ? 1 : 0,
      tersimpan: db.userVouchers.filter(u => u.code === v.code).length,
      terpakai: db.orders.filter(o => o.voucher_code === v.code && o.status !== "dibatalkan").length
    }))];
  }
  if (/^INSERT INTO vouchers/.test(s)) {
    if (db.vouchers.some(v => v.code === params[0])) { const e = new Error("dup"); e.code = "ER_DUP_ENTRY"; throw e; }
    const v = { id: db.nextVoucherId++, code: params[0], nilai: params[1], keterangan: params[2], aktif: params[3], berlaku_sampai: params[4] };
    db.vouchers.push(v); return [{ insertId: v.id }];
  }
  if (/^UPDATE vouchers SET /.test(s)) {
    const id = params[params.length - 1];
    const v = db.vouchers.find(x => x.id === id);
    if (!v) return [{ affectedRows: 0 }];
    const kolom = s.match(/SET (.*) WHERE id = \?/)[1].split(",").map(x => x.trim().replace(/ = \?$/, ""));
    kolom.forEach((k, i) => { v[k] = params[i]; });
    return [{ affectedRows: 1 }];
  }
  throw new Error("SQL tak dikenal di tiruan: " + s.slice(0, 100));
}
const conn = { query: async (a, b) => q(a, b), beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} };
const fakePool = { query: async (a, b) => q(a, b), getConnection: async () => conn };
const dbPath = require.resolve(path.join(root, "src/config/database"));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: fakePool, db: fakePool } };

const { createOrder } = require(path.join(root, "src/controllers/adminOrderController"));
const { listMyVouchers, klaimVoucher } = require(path.join(root, "src/controllers/voucherController"));
const admin = require(path.join(root, "src/controllers/adminVoucherController"));

function res() { const r = { code: 200, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; }
async function pesan(userId, extra) {
  const req = { isMobileOrder: true, user: { id: userId }, body: { items: [{ product_id: 1, quantity: 1 }], address: "Jl. Mawar", payment_method: "COD BUMDes", userId, ...extra } };
  const r = res(); await createOrder(req, r); return r;
}
async function klaim(userId, kode) { const r = res(); await klaimVoucher({ user: { id: userId }, body: { kode } }, r); return r; }
async function daftar(userId) { const r = res(); await listMyVouchers({ user: { id: userId } }, r); return r.body.data; }
async function adminBuat(body) { const r = res(); await admin.createVoucher({ body }, r); return r; }
async function adminUbah(id, body) { const r = res(); await admin.updateVoucher({ params: { id }, body }, r); return r; }
async function adminDaftar() { const r = res(); await admin.listVouchers({}, r); return r.body.data; }

let gagal = 0;
const cek = (nama, kondisi, info = "") => { console.log((kondisi ? "LULUS  " : "GAGAL  ") + nama + (info ? "  -> " + info : "")); if (!kondisi) gagal++; };

(async () => {
  const U = 7;
  console.log("== Sekali pakai & hanya Kurir Desa ==");
  let r = await klaim(U, "NGAWUR"); cek("klaim kode salah ditolak (404)", r.code === 404, r.body.message);
  r = await klaim(U, "panenraya"); cek("klaim PANENRAYA (huruf kecil) berhasil", r.code === 201 && r.body.data.nilai === 5000);
  r = await pesan(U, { delivery_option: "ambil-mandiri", voucher_code: "PANENRAYA" });
  cek("ambil mandiri + voucher: ongkir 0, diskon 0, voucher TIDAK dipakai", r.code === 201 && r.body.data.biayaKirim === 0 && r.body.data.diskon === 0 && r.body.data.voucher === null);
  let v = await daftar(U);
  cek("voucher masih tersimpan & tersedia setelah ambil mandiri", v.length === 1 && v[0].terpakai === false && v[0].bisaDipakai === true);
  r = await pesan(U, { delivery_option: "kurir-desa", voucher_code: "PANENRAYA" });
  cek("kurir + voucher: ongkir 5000, diskon 5000", r.code === 201 && r.body.data.biayaKirim === 5000 && r.body.data.diskon === 5000, `totalBayar ${r.body.data?.totalBayar}`);
  const idPesananVoucher = r.body.data.id;
  v = await daftar(U); cek("setelah dipakai kurir: voucher berstatus terpakai", v[0].terpakai === true && v[0].bisaDipakai === false);
  r = await pesan(U, { delivery_option: "kurir-desa", voucher_code: "PANENRAYA" });
  cek("pakai lagi ditolak (400)", r.code === 400 && /sudah pernah dipakai/.test(r.body.message), r.body.message);
  r = await klaim(U, "PANENRAYA"); cek("klaim ulang setelah terpakai ditolak (409)", r.code === 409);
  r = await pesan(U, { delivery_option: "kurir-desa" }); cek("kurir tanpa voucher: diskon 0", r.code === 201 && r.body.data.diskon === 0);
  r = await pesan(U, { delivery_option: "ambil-mandiri", voucher_code: "PANENRAYA" });
  cek("ambil mandiri dengan voucher terpakai: tidak error, tanpa diskon", r.code === 201 && r.body.data.diskon === 0);
  db.orders.find(o => o.id === idPesananVoucher).status = "dibatalkan";
  v = await daftar(U); cek("pesanan batal/kedaluwarsa: voucher kembali tersedia", v[0].terpakai === false);
  r = await pesan(U, { delivery_option: "kurir-desa", voucher_code: "PANENRAYA" }); cek("voucher yang kembali bisa dipakai lagi", r.code === 201 && r.body.data.diskon === 5000);
  r = await pesan(8, { delivery_option: "kurir-desa", voucher_code: "PANENRAYA" }); cek("pengguna lain tidak terpengaruh", r.code === 201 && r.body.data.diskon === 5000);
  r = await pesan(9, { delivery_option: "kurir-desa", voucher_code: "GRATIS99" }); cek("kode palsu saat checkout ditolak (400)", r.code === 400 && /tidak valid/.test(r.body.message), r.body.message);
  cek("baris pengguna dikunci (FOR UPDATE) saat cek voucher kurir", db.locks >= 1, `${db.locks}x`);

  console.log("\n== Dikelola admin (dashboard) ==");
  r = await adminBuat({ kode: "hemat2k", nilai: 2000, keterangan: "Potongan ongkir Rp2.000" });
  cek("admin membuat voucher (kode otomatis huruf besar)", r.code === 201 && r.body.data.kode === "HEMAT2K" && r.body.data.aktif === true, JSON.stringify(r.body.data));
  r = await adminBuat({ kode: "HEMAT2K", nilai: 1000 }); cek("kode ganda ditolak (409)", r.code === 409, r.body.message);
  r = await adminBuat({ kode: "ab", nilai: 1000 }); cek("kode terlalu pendek ditolak (400)", r.code === 400);
  r = await adminBuat({ kode: "BAD CODE", nilai: 1000 }); cek("kode berspasi ditolak (400)", r.code === 400);
  r = await adminBuat({ kode: "NOL", nilai: 0 }); cek("nilai 0 ditolak (400)", r.code === 400, r.body.message);
  r = await adminBuat({ kode: "DESIMAL", nilai: 10.5 }); cek("nilai desimal ditolak (400)", r.code === 400);
  r = await adminBuat({ kode: "KEBESARAN", nilai: 9999999 }); cek("nilai terlalu besar ditolak (400)", r.code === 400);
  r = await adminBuat({ kode: "TGLNGAWUR", nilai: 1000, berlakuSampai: "2026-02-31" }); cek("tanggal tidak ada di kalender ditolak (400)", r.code === 400, r.body.message);

  r = await klaim(20, "HEMAT2K"); cek("pengguna bisa klaim voucher buatan admin", r.code === 201 && r.body.data.nilai === 2000);
  r = await pesan(20, { delivery_option: "kurir-desa", voucher_code: "HEMAT2K" });
  cek("potongan parsial: ongkir 5000 - voucher 2000 = diskon 2000", r.code === 201 && r.body.data.diskon === 2000 && r.body.data.voucher === "HEMAT2K", `totalBayar ${r.body.data?.totalBayar}`);

  // ubah nilai: hanya berlaku untuk pesanan BARU
  const ordeLama = db.orders[db.orders.length - 1];
  const idPanen = db.vouchers.find(x => x.code === "PANENRAYA").id;
  r = await adminUbah(idPanen, { nilai: 3000 }); cek("admin mengubah nilai PANENRAYA jadi 3000", r.code === 200 && r.body.data.nilai === 3000);
  r = await pesan(30, { delivery_option: "kurir-desa", voucher_code: "PANENRAYA" });
  cek("pesanan baru memakai nilai baru (diskon 3000)", r.code === 201 && r.body.data.diskon === 3000);
  cek("pesanan lama tidak berubah (tetap 2000)", ordeLama.diskon === 2000);
  await adminUbah(idPanen, { nilai: 5000 });

  // nonaktifkan
  r = await klaim(40, "PANENRAYA"); cek("(persiapan) pengguna 40 menyimpan PANENRAYA", r.code === 201);
  r = await adminUbah(idPanen, { aktif: false }); cek("admin menonaktifkan PANENRAYA", r.code === 200 && r.body.data.aktif === false);
  r = await klaim(41, "PANENRAYA"); cek("klaim voucher nonaktif ditolak (410)", r.code === 410, r.body.message);
  r = await pesan(40, { delivery_option: "kurir-desa", voucher_code: "PANENRAYA" }); cek("checkout dengan voucher nonaktif ditolak (400)", r.code === 400 && /tidak berlaku/.test(r.body.message), r.body.message);
  r = await pesan(40, { delivery_option: "ambil-mandiri", voucher_code: "PANENRAYA" }); cek("ambil mandiri tetap lancar walau voucher nonaktif", r.code === 201 && r.body.data.diskon === 0);
  v = await daftar(40); cek("voucher tersimpan tampil 'tidak bisa dipakai' saat nonaktif", v[0].bisaDipakai === false && v[0].terpakai === false);
  await adminUbah(idPanen, { aktif: true });
  v = await daftar(40); cek("diaktifkan lagi: bisa dipakai kembali", v[0].bisaDipakai === true);

  // kedaluwarsa
  r = await adminUbah(idPanen, { berlakuSampai: "2026-11-29" }); cek("admin memberi batas berlaku kemarin", r.code === 200 && r.body.data.kedaluwarsa === true);
  r = await pesan(40, { delivery_option: "kurir-desa", voucher_code: "PANENRAYA" }); cek("voucher kedaluwarsa ditolak saat checkout", r.code === 400 && /kedaluwarsa/.test(r.body.message), r.body.message);
  r = await adminUbah(idPanen, { berlakuSampai: "2026-11-30" }); r = await pesan(40, { delivery_option: "kurir-desa", voucher_code: "PANENRAYA" });
  cek("batas berlaku = hari ini: masih bisa dipakai (inklusif)", r.code === 201 && r.body.data.diskon === 5000);
  await adminUbah(idPanen, { berlakuSampai: null });

  // validasi ubah
  r = await adminUbah(999, { nilai: 1000 }); cek("ubah voucher yang tidak ada (404)", r.code === 404);
  r = await adminUbah(idPanen, {}); cek("ubah tanpa field (400)", r.code === 400);
  r = await adminUbah("abc", { nilai: 1000 }); cek("id bukan angka (400)", r.code === 400);
  r = await adminUbah(idPanen, { nilai: -5 }); cek("ubah nilai negatif (400)", r.code === 400);

  // daftar admin
  const list = await adminDaftar();
  const panen = list.find(x => x.kode === "PANENRAYA"), hemat = list.find(x => x.kode === "HEMAT2K");
  cek("daftar admin memuat jumlah tersimpan & terpakai", panen.tersimpan >= 3 && panen.terpakai >= 3 && hemat.terpakai === 1, `PANENRAYA tersimpan ${panen.tersimpan}, terpakai ${panen.terpakai}; HEMAT2K terpakai ${hemat.terpakai}`);

  console.log(gagal ? `\n${gagal} SKENARIO GAGAL` : "\nSEMUA SKENARIO LULUS");
  process.exit(gagal ? 1 : 0);
})().catch(e => { console.error("ERROR UJI:", e); process.exit(2); });
