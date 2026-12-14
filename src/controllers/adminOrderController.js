const crypto = require("crypto");
const { pool } = require("../config/database");
const midtrans = require("../services/midtransService");
const wallet = require("./walletController");
const { MENIT_BAYAR, jenisMetode, hitungBiaya, cekVoucher, voucherSudahDipakai } = require("../utils/pembayaran");

// Kesalahan yang disebabkan permintaan pembeli (validasi, stok, voucher): pesannya aman ditampilkan.
// Kesalahan lain (database, bug) dibalas pesan umum dan dicatat di log server.
class GalatBisnis extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// Batas pesanan yang menunggu pembayaran per pengguna, dan jendela deteksi pesanan kembar (detik).
const MAKS_PENDING = Math.max(1, Number(process.env.MAKS_PESANAN_PENDING) || 3);
const DETIK_KEMBAR = Math.max(0, Number(process.env.DETIK_PESANAN_KEMBAR ?? 15));

const STATUS = new Set(["pending", "perlu-dikemas", "diproses", "siap-jemput", "sedang-dikemas", "dikirim", "diantar", "tiba-di-pos", "komplain", "selesai", "dibatalkan"]);

// Status lama disamakan dengan status dashboard sebelum alur diperiksa.
const SETARA = { diproses: "perlu-dikemas", "sedang-dikemas": "perlu-dikemas", dikirim: "diantar" };
const normal = (s) => SETARA[s] || s;

// Alur hidup pesanan (sama dengan dashboard). Loncat status ditolak agar kas & stok tidak salah catat.
const ALUR = {
  pending: ["perlu-dikemas", "dibatalkan"],
  "perlu-dikemas": ["siap-jemput", "dibatalkan"],
  "siap-jemput": ["diantar", "tiba-di-pos", "dibatalkan"], // ambil mandiri melewati "diantar"
  diantar: ["tiba-di-pos", "dibatalkan"],
  "tiba-di-pos": ["selesai", "komplain", "dibatalkan"],
  komplain: ["selesai", "perlu-dikemas", "dibatalkan"], // pengganti → kemas ulang
  selesai: ["dibatalkan"], // koreksi admin; kas dibalik
  dibatalkan: [],
};
const bolehPindah = (dari, ke) => normal(dari) === normal(ke) || (ALUR[normal(dari)] || []).includes(normal(ke));

// Pembeli mobile TIDAK boleh menentukan harga, status, atau kode (dihitung server). Hanya admin.
const kodePesanan = () => `PSD-${Date.now()}-${crypto.randomInt(1000, 9999)}`;

// :id boleh id numerik atau kode pesanan (mis. PSD-20261024-0089), supaya dashboard cukup memakai kode.
const kondisiId = (param) => (/^\d+$/.test(String(param)) ? { sql: "id = ?", value: Number(param) } : { sql: "order_code = ?", value: String(param) });

// Nilai item yang di-refund pada komplain (hak pembeli, bukan penjual).
function nilaiRefund(komplain) {
  if (!komplain || !Array.isArray(komplain.items)) return 0;
  return komplain.items.reduce((sum, item) => (item.penyelesaian === "refund" ? sum + (Number(item.nilai) || 0) : sum), 0);
}

// Mengembalikan stok semua item pesanan yang punya productId (saat pesanan dibatalkan/dihapus).
async function restoreStock(connection, orderId) {
  const [items] = await connection.query("SELECT product_id, quantity FROM dashboard_order_items WHERE order_id = ? AND product_id IS NOT NULL", [orderId]);
  for (const item of items) {
    await connection.query("UPDATE products SET stock = stock + ? WHERE id = ?", [item.quantity, item.product_id]);
  }
}

// Satu pintu pembaca pesanan + itemnya (satu query item untuk semua pesanan, bukan per pesanan).
async function bacaPesanan(db, kondisi = "", params = []) {
  const [rows] = await db.query(
    `SELECT id, order_code AS kode, id_pembayaran AS idPembayaran, user_id AS userId, customer_name AS pembeli,
       address AS alamat, rt_rw AS rtRw, patokan, drop_point AS dropPoint, latitude, longitude, opsi_pengiriman AS opsiPengiriman,
       payment_method AS metodeBayar, phone AS telepon, notes AS catatan, status, total,
       tiba_di_pos_pada AS tibaDiPosPada, kurir, komplain, kirim_ulang AS kirimUlang, created_at AS dibuatPada,
       dibatalkan_oleh AS dibatalkanOleh, alasan_batal AS alasanBatal, dibatalkan_pada AS dibatalkanPada,
       biaya_kirim AS biayaKirim, diskon, total + biaya_kirim - diskon AS totalBayar,
       payment_status AS statusPembayaran, payment_type AS jenisPembayaran, payment_channel AS kanalPembayaran,
       paid_at AS dibayarPada, payment_expires_at AS batasBayar
     FROM dashboard_orders ${kondisi} ORDER BY created_at DESC, id DESC`,
    params
  );
  if (!rows.length) return rows;
  const [items] = await db.query(
    `SELECT order_id AS orderId, product_id AS productId, product_name AS komoditas, quantity AS jumlah,
       unit AS satuan, unit_price AS hargaSatuan, subtotal, tag
     FROM dashboard_order_items WHERE order_id IN (?) ORDER BY id`,
    [rows.map((r) => r.id)]
  );
  const perPesanan = new Map();
  for (const { orderId, ...item } of items) {
    if (!perPesanan.has(orderId)) perPesanan.set(orderId, []);
    perPesanan.get(orderId).push(item);
  }
  // Ulasan pembeli (satu per pesanan) untuk ditampilkan di detail pesanan dashboard.
  const [ulasan] = await db.query(
    "SELECT order_id AS orderId, rating, tags, note AS catatan, courier_liked AS kurirDisukai, created_at AS dibuatPada FROM order_reviews WHERE order_id IN (?)",
    [rows.map((r) => r.id)]
  );
  const perUlasan = new Map(ulasan.map(({ orderId, ...u }) => [orderId, { ...u, kurirDisukai: u.kurirDisukai === null ? null : Boolean(u.kurirDisukai) }]));
  for (const row of rows) {
    row.items = perPesanan.get(row.id) || [];
    row.kirimUlang = Boolean(row.kirimUlang);
    row.ulasan = perUlasan.get(row.id) || null;
  }
  return rows;
}

async function listOrders(req, res) {
  try {
    res.json({ success: true, data: await bacaPesanan(pool) });
  } catch (error) {
    console.error("ADMIN LIST ORDERS:", error);
    res.status(500).json({ success: false, message: "Gagal mengambil pesanan." });
  }
}

// Titik antar opsional. Keduanya harus ada bersamaan dan berada dalam rentang koordinat bumi.
function bacaKoordinat(body) {
  const kosong = (v) => v === undefined || v === null || v === "";
  const lat = body.latitude, lng = body.longitude;
  if (kosong(lat) && kosong(lng)) return { latitude: null, longitude: null };
  const a = Number(lat), b = Number(lng);
  if (kosong(lat) || kosong(lng) || !Number.isFinite(a) || !Number.isFinite(b) || a < -90 || a > 90 || b < -180 || b > 180) {
    throw new Error("Koordinat titik antar tidak valid.");
  }
  return { latitude: a, longitude: b };
}

// Pesanan dari aplikasi: cegah menumpuk pesanan menunggu bayar (stok terkunci) dan pesanan kembar akibat klik ganda.
// Dipanggil setelah baris pengguna dikunci, jadi dua permintaan bersamaan dari pengguna yang sama berjalan bergantian.
async function batasiPesananMobile(connection, userId, items) {
  const [[pending]] = await connection.query(
    "SELECT COUNT(*) AS n FROM dashboard_orders WHERE user_id = ? AND status = 'pending' AND payment_status = 'menunggu'",
    [userId]
  );
  if (Number(pending.n) >= MAKS_PENDING) {
    throw new GalatBisnis(`Anda masih punya ${pending.n} pesanan yang menunggu pembayaran. Selesaikan atau batalkan dulu sebelum membuat pesanan baru.`, 429);
  }

  if (DETIK_KEMBAR > 0) {
    const tandaPermintaan = items
      .map((i) => `${Number(i.productId || i.product_id)}:${Number(i.jumlah ?? i.quantity)}`)
      .sort()
      .join("|");
    const [baris] = await connection.query(
      `SELECT o.id, i.product_id, i.quantity
         FROM dashboard_orders o JOIN dashboard_order_items i ON i.order_id = o.id
        WHERE o.user_id = ? AND o.status <> 'dibatalkan' AND o.created_at >= NOW() - INTERVAL ? SECOND
        ORDER BY o.id, i.id`,
      [userId, DETIK_KEMBAR]
    );
    const perPesanan = new Map();
    for (const b of baris) {
      if (!perPesanan.has(b.id)) perPesanan.set(b.id, []);
      perPesanan.get(b.id).push(`${Number(b.product_id)}:${Number(b.quantity)}`);
    }
    for (const daftar of perPesanan.values()) {
      if (daftar.sort().join("|") === tandaPermintaan) {
        throw new GalatBisnis("Pesanan yang sama baru saja dibuat. Cek daftar pesanan Anda sebelum memesan lagi.", 409);
      }
    }
  }
}

async function createOrder(req, res) {
  const body = req.body || {};
  // Aplikasi mobile memakai nama field berbahasa Inggris (delivery_option, voucher_code); dashboard memakai nama Indonesia.
  const opsiPengiriman = body.opsiPengiriman || body.delivery_option || null;
  const kodeVoucher = body.voucher || body.voucher_code || body.voucherCode || null;
  const items = Array.isArray(body.items) ? body.items : [];
  const privileged = !req.isMobileOrder && req.user?.role === "admin";

  if (!body.pembeli && !body.customer_name && !(body.userId || body.user_id)) return res.status(400).json({ success: false, message: "Nama pembeli atau userId wajib diisi." });
  if (!items.length) return res.status(400).json({ success: false, message: "Minimal satu item pesanan wajib diisi." });
  if (opsiPengiriman && !["kurir-desa", "ambil-mandiri"].includes(opsiPengiriman)) return res.status(400).json({ success: false, message: "Opsi pengiriman tidak valid." });

  let koordinat;
  try { koordinat = bacaKoordinat(body); } catch (e) { return res.status(400).json({ success: false, message: e.message }); }

  // Metode bayar dari aplikasi harus dikenali; yang tidak dikenali ditolak (bukan diam-diam dianggap COD).
  const metode = jenisMetode(body.metodeBayar || body.payment_method, { ketat: Boolean(req.isMobileOrder) });
  if (metode === null) return res.status(400).json({ success: false, message: "Metode pembayaran tidak dikenali. Pilih COD atau pembayaran online (QRIS, transfer/VA, e-wallet, kartu)." });

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // Pesanan dari aplikasi: kunci baris pengguna agar dua pesanan bersamaan dari akun yang sama berjalan bergantian
    // (batas pending, pesanan kembar, dan voucher sekali pakai bergantung pada ini).
    if (req.isMobileOrder) {
      await connection.query("SELECT id FROM users WHERE id = ? FOR UPDATE", [body.userId]);
      await batasiPesananMobile(connection, body.userId, items);
    }

    // Voucher gratis ongkir: sekali pakai per pengguna dan hanya berlaku untuk Kurir Desa.
    // Memilih Ambil Mandiri tidak memakai voucher (kodenya diabaikan, tetap tersimpan di voucher pengguna).
    let voucherDipakai = null;
    let nilaiVoucher = 0;
    if (req.isMobileOrder && kodeVoucher && (opsiPengiriman || "kurir-desa") === "kurir-desa") {
      // Voucher diatur admin di tabel `vouchers`: harus aktif dan belum kedaluwarsa.
      const cek = await cekVoucher(connection, kodeVoucher);
      if (cek.error) throw new GalatBisnis(cek.error);
      if (await voucherSudahDipakai(connection, body.userId, cek.voucher.kode)) throw new GalatBisnis("Voucher sudah pernah dipakai dan tidak bisa dipakai lagi.");
      voucherDipakai = cek.voucher.kode;
      nilaiVoucher = cek.voucher.nilai;
    }

    let total = 0;
    const normalized = [];
    const stokTersisa = new Map(); // satu produk bisa muncul di beberapa baris: stok dihitung kumulatif

    // Semua produk dikunci sekaligus dan SELALU berurutan menurut id. Dua pesanan yang memuat produk sama dengan
    // urutan berbeda tidak lagi saling menunggu (deadlock). Urutan item pesanan tetap seperti yang dikirim.
    const idProduk = [...new Set(items.map((i) => Number(i.productId || i.product_id)).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
    const produkDikunci = new Map();
    if (idProduk.length) {
      const [daftarProduk] = await connection.query(
        "SELECT id, name, price, stock, unit, tag, is_visible FROM products WHERE id IN (?) ORDER BY id FOR UPDATE",
        [idProduk]
      );
      for (const pr of daftarProduk) produkDikunci.set(Number(pr.id), pr);
    }

    for (const item of items) {
      const productId = item.productId || item.product_id || null;
      if (!productId && !privileged) throw new GalatBisnis("Setiap item pesanan harus memiliki productId.");

      let product = null;
      if (productId) {
        product = produkDikunci.get(Number(productId));
        if (!product) throw new GalatBisnis(`Produk ${productId} tidak ditemukan.`);
        if (!privileged && !product.is_visible) throw new GalatBisnis(`Produk ${product.name} tidak tersedia.`);
      }

      const quantity = Number(item.jumlah ?? item.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) throw new GalatBisnis("Jumlah item tidak valid.");

      // Harga: dari database. Admin boleh menimpanya (mis. harga negosiasi), pembeli tidak.
      const hargaKlien = item.hargaSatuan ?? item.unit_price;
      const price = privileged && hargaKlien !== undefined ? Number(hargaKlien) : Number(product?.price ?? 0);
      if (!Number.isFinite(price) || price < 0) throw new GalatBisnis("Harga item tidak valid.");

      if (product) {
        const sisa = stokTersisa.has(product.id) ? stokTersisa.get(product.id) : Number(product.stock);
        if (sisa < quantity) throw new GalatBisnis(`Stok ${product.name} tidak mencukupi.`);
        stokTersisa.set(product.id, sisa - quantity);
      }

      const subtotal = quantity * price;
      total += subtotal;
      normalized.push({
        productId: product?.id || null,
        name: product?.name || item.komoditas || item.product_name || "Komoditas",
        quantity,
        unit: product?.unit || item.satuan || item.unit || "kg",
        price,
        subtotal,
        tag: product?.tag || item.tag || null,
      });
    }

    const orderCode = privileged && (body.kode || body.order_code) ? body.kode || body.order_code : kodePesanan();
    // Pembayaran lewat Midtrans: pesanan "pending" (stok dikunci) sampai Midtrans mengonfirmasi lunas; baru lanjut "perlu-dikemas".
    // COD dan Saldo PasarDesa tidak lewat gateway sehingga langsung "perlu-dikemas".
    const lewatMidtrans = Boolean(req.isMobileOrder) && metode === "midtrans";
    const status = privileged && STATUS.has(body.status) ? body.status : req.isMobileOrder ? (lewatMidtrans ? "pending" : "perlu-dikemas") : "pending";
    const statusBayar = lewatMidtrans ? "menunggu" : metode === "cod" ? "cod" : "lunas";
    // Ongkir & voucher hanya untuk pesanan dari aplikasi pembeli; dihitung server.
    const { biayaKirim, diskon } = req.isMobileOrder ? hitungBiaya(opsiPengiriman || "kurir-desa", nilaiVoucher) : { biayaKirim: 0, diskon: 0 };
    const totalBayar = total + biayaKirim - diskon;
    const bayarDenganSaldo = Boolean(req.isMobileOrder) && metode === "saldo";
    if (bayarDenganSaldo) {
      // Baris pengguna sudah terkunci di atas, jadi saldo tidak bisa berubah di antara pengecekan dan pemotongan.
      const saldo = await wallet.saldoUser(connection, body.userId);
      if (saldo < totalBayar) throw new GalatBisnis(`Saldo tidak mencukupi. Saldo Anda ${wallet.rupiah(saldo)}, total pesanan ${wallet.rupiah(totalBayar)}.`, 400);
    }
    let customerName = body.pembeli || body.customer_name || body.receiver_name;
    const userId = body.userId || body.user_id || null;
    if (!customerName && userId) {
      const [users] = await connection.query("SELECT name FROM users WHERE id = ? LIMIT 1", [userId]);
      customerName = users[0]?.name || "Pengguna Mobile";
    }

    const [result] = await connection.query(`
      INSERT INTO dashboard_orders
      (order_code, id_pembayaran, user_id, customer_name, address, rt_rw, patokan, drop_point, opsi_pengiriman, payment_method, phone, notes, status, total, biaya_kirim, diskon,
       latitude, longitude, voucher_code, payment_status, payment_expires_at, paid_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${lewatMidtrans ? "DATE_ADD(NOW(), INTERVAL ? MINUTE)" : "NULL"}, ${statusBayar === "lunas" ? "NOW()" : "NULL"})
    `, [orderCode, body.idPembayaran || null, userId, customerName, body.alamat || body.address || null, body.rtRw || null, String(body.patokan || body.landmark || "").slice(0, 255) || null,
      body.dropPoint || body.drop_point || null, opsiPengiriman || "kurir-desa", body.metodeBayar || body.payment_method || null, body.telepon || body.phone || body.receiver_phone || null,
      body.catatan || body.notes || body.note || null, status, total, biayaKirim, diskon, koordinat.latitude, koordinat.longitude, voucherDipakai, statusBayar, ...(lewatMidtrans ? [MENIT_BAYAR] : [])]);

    for (const item of normalized) {
      await connection.query(`
        INSERT INTO dashboard_order_items (order_id, product_id, product_name, quantity, unit, unit_price, subtotal, tag)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, [result.insertId, item.productId, item.name, item.quantity, item.unit, item.price, item.subtotal, item.tag]);
      if (item.productId) await connection.query("UPDATE products SET stock = stock - ? WHERE id = ?", [item.quantity, item.productId]);
    }

    if (bayarDenganSaldo) await wallet.potongSaldoPesanan(connection, body.userId, orderCode, totalBayar);

    if (voucherDipakai) await connection.query("INSERT IGNORE INTO user_vouchers (user_id, code) VALUES (?, ?)", [userId, voucherDipakai]);

    // Produk yang sudah dipesan dikeluarkan dari keranjang server pembeli (gagal membersihkan tidak boleh menggagalkan pesanan).
    if (req.isMobileOrder && userId) {
      const idDipesan = normalized.map((n) => n.productId).filter(Boolean);
      if (idDipesan.length) {
        try { await connection.query("DELETE FROM carts WHERE user_id = ? AND product_id IN (?)", [userId, idDipesan]); }
        catch (e) { console.warn("CREATE ORDER: keranjang tidak dibersihkan:", e.message); }
      }
    }

    await connection.commit();
    res.status(201).json({ success: true, message: "Pesanan berhasil dibuat.", data: { id: result.insertId, kode: orderCode, voucher: voucherDipakai, total, biayaKirim, diskon, totalBayar: total + biayaKirim - diskon, status, paymentStatus: statusBayar, paymentExpiresInSeconds: lewatMidtrans ? MENIT_BAYAR * 60 : null } });
  } catch (error) {
    try { await connection.rollback(); } catch (e) { console.error("CREATE ORDER rollback:", e.message); }
    if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, message: "Kode pesanan sudah dipakai." });
    // Pesan validasi (stok, voucher, item) boleh dibaca pembeli; kesalahan database/bug tidak dibocorkan.
    const bisnis = error instanceof GalatBisnis;
    if (bisnis) return res.status(error.status || 400).json({ success: false, message: error.message || "Gagal membuat pesanan." });
    console.error("CREATE ORDER:", error);
    res.status(500).json({ success: false, message: "Gagal membuat pesanan. Silakan coba lagi." });
  } finally { connection.release(); }
}

function objekAtauNull(nilai, nama) {
  if (nilai === null) return null;
  if (typeof nilai !== "object" || Array.isArray(nilai)) throw new Error(`${nama} harus berupa objek atau null.`);
  return JSON.stringify(nilai);
}

// Inti pembaruan pesanan, dipakai admin (updateOrder) dan pembeli (konfirmasi terima / komplain dari mobile).
// Mengembalikan { code, body } agar pemanggil yang menulis respons. `userId` (opsional) membatasi pesanan
// ke milik pembeli itu; pesanan orang lain dianggap tidak ada.
async function terapkanUpdate(kondisi, body, userId) {
  const gagal = (code, message) => ({ code, body: { success: false, message } });
  const fields = [];
  const values = [];
  // `total` sengaja tidak bisa diubah langsung: nilainya berasal dari item pesanan.
  const map = { pembeli: "customer_name", alamat: "address", rtRw: "rt_rw", patokan: "patokan", dropPoint: "drop_point", metodeBayar: "payment_method", telepon: "phone", catatan: "notes" };
  for (const [key, column] of Object.entries(map)) if (body[key] !== undefined) { fields.push(`${column} = ?`); values.push(body[key]); }

  try {
    if (body.opsiPengiriman !== undefined) {
      if (!["kurir-desa", "ambil-mandiri"].includes(body.opsiPengiriman)) throw new Error("Opsi pengiriman tidak valid.");
      fields.push("opsi_pengiriman = ?"); values.push(body.opsiPengiriman);
    }
    if (body.kurir !== undefined) { fields.push("kurir = ?"); values.push(objekAtauNull(body.kurir, "kurir")); }
    if (body.komplain !== undefined) { fields.push("komplain = ?"); values.push(objekAtauNull(body.komplain, "komplain")); }
    if (body.tibaDiPosPada !== undefined) {
      const tgl = body.tibaDiPosPada === null ? null : new Date(body.tibaDiPosPada);
      if (tgl !== null && Number.isNaN(tgl.getTime())) throw new Error("tibaDiPosPada bukan tanggal yang valid.");
      fields.push("tiba_di_pos_pada = ?"); values.push(tgl);
    }
    if (body.kirimUlang !== undefined) { fields.push("kirim_ulang = ?"); values.push(body.kirimUlang ? 1 : 0); }
    if (body.status !== undefined) {
      if (!STATUS.has(body.status)) throw new Error("Status pesanan tidak valid.");
      fields.push("status = ?"); values.push(body.status);
      if (body.status === "dibatalkan") {
        // Jejak pembatalan untuk dashboard: oleh pembeli (lewat aplikasi) atau admin, beserta alasannya.
        fields.push("dibatalkan_oleh = ?", "alasan_batal = ?", "dibatalkan_pada = NOW()");
        values.push(userId ? "pembeli" : "admin", String(body.alasanBatal || "").slice(0, 255) || null);
      }
    }
  } catch (e) {
    return gagal(400, e.message);
  }
  if (!fields.length) return gagal(400, "Tidak ada perubahan yang dikirim.");

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const milik = userId ? " AND user_id = ?" : "";
    const [beforeRows] = await connection.query(
      `SELECT id, status, total, order_code, komplain, payment_status, midtrans_transaction_id FROM dashboard_orders WHERE ${kondisi.sql}${milik} FOR UPDATE`,
      userId ? [kondisi.value, userId] : [kondisi.value]
    );
    if (!beforeRows.length) {
      await connection.rollback();
      return gagal(404, "Pesanan tidak ditemukan.");
    }
    const before = beforeRows[0];
    const id = before.id;
    const statusBaru = body.status;

    if (statusBaru !== undefined && !bolehPindah(before.status, statusBaru)) {
      await connection.rollback();
      return gagal(409, `Status tidak bisa berubah dari "${before.status}" ke "${statusBaru}".`);
    }

    // Pesanan yang menunggu pembayaran Midtrans hanya boleh lanjut lewat konfirmasi gateway, bukan lewat PATCH admin/aplikasi.
    if (statusBaru !== undefined && normal(before.status) === "pending" && normal(statusBaru) === "perlu-dikemas" && before.payment_status === "menunggu") {
      await connection.rollback();
      return gagal(409, "Pembayaran belum lunas. Pesanan lanjut otomatis setelah Midtrans mengonfirmasi pembayaran.");
    }

    await connection.query(`UPDATE dashboard_orders SET ${fields.join(", ")} WHERE id = ?`, [...values, id]);

    // Komplain disetujui (status komplain berubah menjadi "selesai"): dana item yang di-refund otomatis kembali ke
    // Saldo Dompet pembeli bila pesanan dibayar dengan saldo. Komplain yang baru diajukan/diteruskan tidak memicu apa pun.
    if (body.komplain && typeof body.komplain === "object" && body.komplain.status === "selesai") {
      let lama = before.komplain;
      if (typeof lama === "string") { try { lama = JSON.parse(lama); } catch { lama = null; } }
      if (lama?.status !== "selesai") {
        const jumlah = nilaiRefund(body.komplain);
        if (jumlah > 0) await wallet.kembalikanSaldoKomplain(connection, before.order_code, jumlah);
      }
    }

    // Selesai → catat penjualan ke kas, sekali per pesanan. Yang dicatat nilai BERSIH: total dikurangi item yang
    // di-refund pada komplain (komplain terbaru dari body, atau yang sudah tersimpan).
    if (statusBaru === "selesai" && before.status !== "selesai") {
      const komplain = body.komplain !== undefined ? body.komplain : before.komplain;
      const bersih = Number(before.total || 0) - nilaiRefund(komplain);
      const reference = `PESANAN-${id}`;
      const [existing] = await connection.query("SELECT id FROM dashboard_cash_transactions WHERE reference_code = ? LIMIT 1", [reference]);
      if (!existing.length && bersih > 0) {
        await connection.query(
          "INSERT INTO dashboard_cash_transactions (type, category, description, amount, reference_code) VALUES ('credit', 'penjualan', ?, ?, ?)",
          [`Penjualan pesanan ${before.order_code}`, bersih, reference]
        );
      }
    }

    // Dibatalkan → stok kembali; bila sebelumnya selesai, kas dikoreksi sebesar yang pernah dicatat.
    if (statusBaru === "dibatalkan" && before.status !== "dibatalkan") {
      await restoreStock(connection, id);
      await wallet.kembalikanSaldoPesanan(connection, before.order_code); // pesanan yang dibayar saldo: dana kembali ke dompet
      if (before.status === "selesai") {
        const [dicatat] = await connection.query("SELECT amount FROM dashboard_cash_transactions WHERE reference_code = ? LIMIT 1", [`PESANAN-${id}`]);
        const reference = `PESANAN-${id}-BATAL`;
        const [sudah] = await connection.query("SELECT id FROM dashboard_cash_transactions WHERE reference_code = ? LIMIT 1", [reference]);
        if (dicatat.length && !sudah.length) {
          await connection.query(
            "INSERT INTO dashboard_cash_transactions (type, category, description, amount, reference_code) VALUES ('debit', 'penjualan', ?, ?, ?)",
            [`Pembatalan pesanan ${before.order_code}`, Number(dicatat[0].amount), reference]
          );
        }
      }
    }

    await connection.commit();
    // Pesanan Midtrans yang sudah dibayar lalu dibatalkan: dana harus dikembalikan. Dicatat agar muncul di daftar perlu-refund.
    if (statusBaru === "dibatalkan" && before.status !== "dibatalkan" && before.payment_status === "lunas" && before.midtrans_transaction_id) {
      console.warn(`PAYMENT: ${before.order_code} dibatalkan setelah dibayar. Refund diperlukan.`);
      await catatAdmin(pool, before.order_code, "perlu-refund", body.alasanBatal ? String(body.alasanBatal).slice(0, 200) : null);
    }
    // Tagihan yang belum dibayar ikut dibatalkan di Midtrans supaya tidak bisa dibayar setelah pesanan batal (best-effort).
    if (statusBaru === "dibatalkan" && before.payment_status === "menunggu") {
      midtrans.batalkan(before.order_code).catch((e) => console.warn("MIDTRANS CANCEL:", e.message));
      await pool.query("UPDATE dashboard_orders SET payment_status = 'gagal' WHERE id = ? AND payment_status = 'menunggu'", [id]);
    }
    const [terbaru] = await bacaPesanan(pool, "WHERE id = ?", [id]);
    return { code: 200, body: { success: true, message: "Pesanan diperbarui.", data: terbaru } };
  } catch (error) {
    await connection.rollback();
    console.error("UPDATE ORDER:", error);
    return gagal(500, "Gagal memperbarui pesanan.");
  } finally { connection.release(); }
}

async function updateOrder(req, res) {
  const hasil = await terapkanUpdate(kondisiId(req.params.id), req.body || {});
  res.status(hasil.code).json(hasil.body);
}

// Catatan audit tindakan admin terkait uang (refund). Gagal mencatat tidak boleh menggagalkan tindakan utamanya.
async function catatAdmin(db, orderCode, hasil, catatan) {
  try {
    await db.query(
      "INSERT INTO payment_notifications (order_code, transaction_status, sumber, hasil, raw) VALUES (?, ?, 'admin', ?, ?)",
      [orderCode, "admin", hasil, JSON.stringify({ catatan: catatan || null })]
    );
  } catch (e) {
    console.error("CATAT ADMIN:", e.message);
  }
}

// Pesanan yang sudah dibayar lewat Midtrans tetapi dibatalkan: dana pembeli harus dikembalikan (manual di dashboard Midtrans).
async function listPerluRefund(req, res) {
  try {
    const data = await bacaPesanan(pool, "WHERE payment_status = 'lunas' AND status = 'dibatalkan' AND midtrans_transaction_id IS NOT NULL");
    res.json({ success: true, data });
  } catch (error) {
    console.error("ADMIN LIST PERLU REFUND:", error);
    res.status(500).json({ success: false, message: "Gagal mengambil daftar pesanan yang perlu refund." });
  }
}

// Menandai refund sudah dilakukan (payment_status → dikembalikan). Hanya untuk pesanan dibatalkan yang sudah lunas.
async function tandaiRefund(req, res) {
  const kondisi = kondisiId(req.params.id);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query(`SELECT id, order_code, status, payment_status FROM dashboard_orders WHERE ${kondisi.sql} FOR UPDATE`, [kondisi.value]);
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "Pesanan tidak ditemukan." });
    }
    const o = rows[0];
    if (o.status !== "dibatalkan" || o.payment_status !== "lunas") {
      await connection.rollback();
      return res.status(409).json({ success: false, message: "Hanya pesanan dibatalkan yang sudah dibayar yang bisa ditandai refund." });
    }
    await connection.query("UPDATE dashboard_orders SET payment_status = 'dikembalikan' WHERE id = ?", [o.id]);
    await catatAdmin(connection, o.order_code, "refund-manual-selesai", String(req.body?.catatan || "").slice(0, 200));
    await connection.commit();
    const [terbaru] = await bacaPesanan(pool, "WHERE id = ?", [o.id]);
    res.json({ success: true, message: "Refund ditandai selesai.", data: terbaru });
  } catch (error) {
    try { await connection.rollback(); } catch (e) { /* abaikan */ }
    console.error("ADMIN REFUND:", error);
    res.status(500).json({ success: false, message: "Gagal menandai refund." });
  } finally { connection.release(); }
}

async function deleteOrder(req, res) {
  const kondisi = kondisiId(req.params.id);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query(`SELECT id, status FROM dashboard_orders WHERE ${kondisi.sql} FOR UPDATE`, [kondisi.value]);
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: "Pesanan tidak ditemukan." });
    }
    // Pesanan selesai sudah tercatat di kas; batalkan dulu agar kas ikut terkoreksi.
    if (rows[0].status === "selesai") {
      await connection.rollback();
      return res.status(409).json({ success: false, message: "Pesanan selesai tidak bisa dihapus. Batalkan dulu agar kas terkoreksi." });
    }
    if (rows[0].status !== "dibatalkan") await restoreStock(connection, rows[0].id);
    await connection.query("DELETE FROM dashboard_orders WHERE id = ?", [rows[0].id]);
    await connection.commit();
    res.json({ success: true, message: "Pesanan dihapus." });
  } catch (error) {
    await connection.rollback();
    console.error("ADMIN DELETE ORDER:", error);
    res.status(500).json({ success: false, message: "Gagal menghapus pesanan." });
  } finally { connection.release(); }
}

module.exports = { listOrders, createOrder, updateOrder, deleteOrder, listPerluRefund, tandaiRefund, restoreStock, bolehPindah, nilaiRefund, terapkanUpdate, kondisiId };
