const crypto = require("crypto");
const { pool } = require("../config/database");
const midtrans = require("../services/midtransService");
const { MENIT_BAYAR, jenisMetode, hitungBiaya, cekVoucher, voucherSudahDipakai } = require("../utils/pembayaran");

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

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // Voucher gratis ongkir: sekali pakai per pengguna dan hanya berlaku untuk Kurir Desa.
    // Memilih Ambil Mandiri tidak memakai voucher (kodenya diabaikan, tetap tersimpan di voucher pengguna).
    let voucherDipakai = null;
    let nilaiVoucher = 0;
    if (req.isMobileOrder && kodeVoucher && (opsiPengiriman || "kurir-desa") === "kurir-desa") {
      // Voucher diatur admin di tabel `vouchers`: harus aktif dan belum kedaluwarsa.
      const cek = await cekVoucher(connection, kodeVoucher);
      if (cek.error) throw new Error(cek.error);
      // Kunci baris pengguna agar dua pesanan bersamaan tidak sama-sama memakai voucher yang sama.
      await connection.query("SELECT id FROM users WHERE id = ? FOR UPDATE", [body.userId]);
      if (await voucherSudahDipakai(connection, body.userId, cek.voucher.kode)) throw new Error("Voucher sudah pernah dipakai dan tidak bisa dipakai lagi.");
      voucherDipakai = cek.voucher.kode;
      nilaiVoucher = cek.voucher.nilai;
    }

    let total = 0;
    const normalized = [];
    const stokTersisa = new Map(); // satu produk bisa muncul di beberapa baris: stok dihitung kumulatif

    for (const item of items) {
      const productId = item.productId || item.product_id || null;
      if (!productId && !privileged) throw new Error("Setiap item pesanan harus memiliki productId.");

      let product = null;
      if (productId) {
        const [products] = await connection.query("SELECT id, name, price, stock, unit, tag, is_visible FROM products WHERE id = ? FOR UPDATE", [productId]);
        if (!products.length) throw new Error(`Produk ${productId} tidak ditemukan.`);
        product = products[0];
        if (!privileged && !product.is_visible) throw new Error(`Produk ${product.name} tidak tersedia.`);
      }

      const quantity = Number(item.jumlah ?? item.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) throw new Error("Jumlah item tidak valid.");

      // Harga: dari database. Admin boleh menimpanya (mis. harga negosiasi), pembeli tidak.
      const hargaKlien = item.hargaSatuan ?? item.unit_price;
      const price = privileged && hargaKlien !== undefined ? Number(hargaKlien) : Number(product?.price ?? 0);
      if (!Number.isFinite(price) || price < 0) throw new Error("Harga item tidak valid.");

      if (product) {
        const sisa = stokTersisa.has(product.id) ? stokTersisa.get(product.id) : Number(product.stock);
        if (sisa < quantity) throw new Error(`Stok ${product.name} tidak mencukupi.`);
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
    const metode = jenisMetode(body.metodeBayar || body.payment_method);
    const lewatMidtrans = Boolean(req.isMobileOrder) && metode === "midtrans";
    const status = privileged && STATUS.has(body.status) ? body.status : req.isMobileOrder ? (lewatMidtrans ? "pending" : "perlu-dikemas") : "pending";
    const statusBayar = lewatMidtrans ? "menunggu" : metode === "cod" ? "cod" : "lunas";
    // Ongkir & voucher hanya untuk pesanan dari aplikasi pembeli; dihitung server.
    const { biayaKirim, diskon } = req.isMobileOrder ? hitungBiaya(opsiPengiriman || "kurir-desa", nilaiVoucher) : { biayaKirim: 0, diskon: 0 };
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

    if (voucherDipakai) await connection.query("INSERT IGNORE INTO user_vouchers (user_id, code) VALUES (?, ?)", [userId, voucherDipakai]);

    await connection.commit();
    res.status(201).json({ success: true, message: "Pesanan berhasil dibuat.", data: { id: result.insertId, kode: orderCode, voucher: voucherDipakai, total, biayaKirim, diskon, totalBayar: total + biayaKirim - diskon, status, paymentStatus: statusBayar, paymentExpiresInSeconds: lewatMidtrans ? MENIT_BAYAR * 60 : null } });
  } catch (error) {
    await connection.rollback();
    if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, message: "Kode pesanan sudah dipakai." });
    res.status(400).json({ success: false, message: error.message || "Gagal membuat pesanan." });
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
      `SELECT id, status, total, order_code, komplain, payment_status FROM dashboard_orders WHERE ${kondisi.sql}${milik} FOR UPDATE`,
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

module.exports = { listOrders, createOrder, updateOrder, deleteOrder, restoreStock, bolehPindah, nilaiRefund, terapkanUpdate, kondisiId };
