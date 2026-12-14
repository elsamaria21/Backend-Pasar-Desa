const { pool } = require("../config/database");
const midtrans = require("../services/midtransService");

// Saldo PasarDesa per pengguna. Sumber kebenaran ada di server: saldo = jumlah transaksi berhasil di wallet_transactions.
// Isi saldo lewat Midtrans Snap (sandbox/produksi mengikuti .env); pembayaran pesanan memotong saldo dan pembatalan
// mengembalikannya, semuanya di server.

const MIN_TOPUP = Math.max(1000, Number(process.env.TOPUP_MINIMAL) || 10000);
const MAKS_TOPUP = Number(process.env.TOPUP_MAKSIMAL) || 10000000;
const MENIT_TOPUP = 15;
const MAKS_TOPUP_MENUNGGU = 5;

const rupiah = (n) => `Rp ${Math.round(Number(n)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;

// `db` boleh pool atau koneksi transaksi.
async function saldoUser(db, userId) {
  const [[r]] = await db.query(
    "SELECT COALESCE(SUM(CASE WHEN tipe = 'masuk' THEN jumlah ELSE -jumlah END), 0) AS saldo FROM wallet_transactions WHERE user_id = ? AND berhasil = 1",
    [userId]
  );
  return Number(r.saldo);
}

// Mencatat satu transaksi. Idempoten per (user, ref): mengembalikan false bila ref itu sudah pernah dicatat.
async function catatTransaksi(db, { userId, tipe, jumlah, judul, keterangan = "", kanal = "Saldo Dompet", berhasil = true, ref }) {
  const [hasil] = await db.query(
    "INSERT IGNORE INTO wallet_transactions (user_id, tipe, jumlah, judul, keterangan, kanal, berhasil, ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [userId, tipe, Math.round(Number(jumlah)), String(judul).slice(0, 150), String(keterangan).slice(0, 255), String(kanal).slice(0, 80), berhasil ? 1 : 0, ref]
  );
  return hasil.affectedRows === 1;
}

// Pembayaran pesanan dengan saldo. Pemanggil sudah memegang kunci baris pengguna (SELECT ... FOR UPDATE)
// dan memeriksa saldo cukup; fungsi ini hanya mencatat pemotongan.
async function potongSaldoPesanan(db, userId, kodePesanan, jumlah) {
  return catatTransaksi(db, {
    userId, tipe: "keluar", jumlah,
    judul: "Pembayaran Berhasil",
    keterangan: `Pesanan ${kodePesanan} • Dibayar dengan Saldo Dompet`,
    kanal: "Saldo Dompet",
    ref: `bayar:${kodePesanan}`,
  });
}

// Total dana pesanan ini yang sudah kembali ke dompet (pembatalan + refund komplain).
async function sudahDikembalikan(db, kodePesanan) {
  const [[r]] = await db.query(
    "SELECT COALESCE(SUM(jumlah), 0) AS total FROM wallet_transactions WHERE tipe = 'masuk' AND berhasil = 1 AND ref IN (?, ?)",
    [`refund:${kodePesanan}`, `komplain:${kodePesanan}`]
  );
  return Number(r.total);
}

// Pesanan dibatalkan: kembalikan sisa saldo yang dipakai untuk pesanan itu (sekali saja). Aman dipanggil untuk pesanan
// yang tidak dibayar dengan saldo (tidak melakukan apa-apa).
async function kembalikanSaldoPesanan(db, kodePesanan) {
  const [rows] = await db.query("SELECT user_id, jumlah FROM wallet_transactions WHERE ref = ? AND tipe = 'keluar' AND berhasil = 1 LIMIT 1", [`bayar:${kodePesanan}`]);
  if (!rows.length) return false;
  const sisa = Number(rows[0].jumlah) - (await sudahDikembalikan(db, kodePesanan));
  if (sisa <= 0) return false;
  return catatTransaksi(db, {
    userId: rows[0].user_id, tipe: "masuk", jumlah: sisa,
    judul: "Saldo Masuk",
    keterangan: `Pengembalian dana pesanan ${kodePesanan} dibatalkan`,
    kanal: "Saldo Dompet",
    ref: `refund:${kodePesanan}`,
  });
}

// Refund komplain yang SUDAH disetujui admin/BUMDes: dana item yang di-refund kembali ke dompet (sekali per pesanan,
// tidak melebihi yang dibayar dengan saldo). Pesanan yang tidak dibayar dengan saldo diabaikan (refund manual).
async function kembalikanSaldoKomplain(db, kodePesanan, jumlah) {
  const [rows] = await db.query("SELECT user_id, jumlah FROM wallet_transactions WHERE ref = ? AND tipe = 'keluar' AND berhasil = 1 LIMIT 1", [`bayar:${kodePesanan}`]);
  if (!rows.length) return false;
  const sisa = Number(rows[0].jumlah) - (await sudahDikembalikan(db, kodePesanan));
  const nilai = Math.min(Math.round(Number(jumlah)), sisa);
  if (nilai <= 0) return false;
  return catatTransaksi(db, {
    userId: rows[0].user_id, tipe: "masuk", jumlah: nilai,
    judul: "Saldo Masuk",
    keterangan: `Refund komplain pesanan ${kodePesanan} disetujui`,
    kanal: "Saldo Dompet",
    ref: `komplain:${kodePesanan}`,
  });
}

const bentukTransaksi = (t) => ({
  id: Number(t.id),
  title: t.judul,
  subtitle: t.keterangan,
  amount: t.tipe === "masuk" ? Number(t.jumlah) : -Number(t.jumlah),
  channel: t.kanal,
  time: new Date(t.created_at).toISOString(),
  success: Boolean(t.berhasil),
  ref: t.ref || null,
});

// Isi saldo yang sudah lewat batas waktu: pastikan ke Midtrans dulu (bisa saja sudah dibayar), baru ditandai gagal.
async function sinkronTopup(topup) {
  let data = null;
  try {
    data = await midtrans.cekStatus(topup.kode);
  } catch (e) {
    console.warn(`TOPUP ${topup.kode}: sinkron gagal:`, e.message);
    return;
  }
  const kedaluwarsa = new Date(topup.expires_at).getTime() < Date.now() - 60_000;
  if (data?.transaction_status) {
    await terapkanTopup(topup.kode, data, "sinkron");
  } else if (kedaluwarsa) {
    // Tidak ada transaksi di Midtrans (pengguna tak pernah membuka Snap) → dianggap kedaluwarsa.
    await terapkanTopup(topup.kode, { order_id: topup.kode, transaction_status: "expire", gross_amount: topup.jumlah }, "sinkron");
  }
}

// Satu-satunya tempat isi saldo berubah. Dipakai webhook Midtrans dan sinkronisasi dari aplikasi. Idempoten.
async function terapkanTopup(kode, data) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query("SELECT * FROM wallet_topups WHERE kode = ? FOR UPDATE", [kode]);
    if (!rows.length) {
      await connection.rollback();
      return { ditemukan: false, hasil: "topup-tidak-ditemukan" };
    }
    const t = rows[0];

    if (data.gross_amount !== undefined && Math.round(Number(data.gross_amount)) !== Number(t.jumlah)) {
      console.error(`TOPUP: nominal tidak cocok untuk ${kode}: midtrans=${data.gross_amount} server=${t.jumlah}`);
      await connection.commit();
      return { ditemukan: true, hasil: "nominal-tidak-cocok" };
    }

    const baru = midtrans.petakanStatus(data);
    const jenis = data.payment_type || null;
    const kanal = midtrans.kanalDariNotifikasi(data);
    const labelKanal = kanal ? `Midtrans ${String(kanal).toUpperCase()}` : "Midtrans";
    let hasil;

    if (baru === "lunas") {
      if (t.status === "lunas") {
        hasil = "sudah-lunas";
      } else {
        await connection.query(
          "UPDATE wallet_topups SET status = 'lunas', paid_at = NOW(), payment_type = ?, payment_channel = ? WHERE id = ?",
          [jenis, kanal, t.id]
        );
        await catatTransaksi(connection, {
          userId: t.user_id, tipe: "masuk", jumlah: t.jumlah,
          judul: "Isi saldo berhasil",
          keterangan: `${kode} • ${labelKanal}`,
          kanal: labelKanal,
          ref: `topup:${kode}`,
        });
        hasil = "lunas-saldo-bertambah";
      }
    } else if ((baru === "gagal" || baru === "kedaluwarsa") && t.status === "menunggu") {
      await connection.query("UPDATE wallet_topups SET status = ?, payment_type = COALESCE(?, payment_type) WHERE id = ?", [baru, jenis, t.id]);
      await catatTransaksi(connection, {
        userId: t.user_id, tipe: "masuk", jumlah: t.jumlah,
        judul: "Isi Saldo Gagal",
        keterangan: `${kode} • ${baru === "kedaluwarsa" ? "Waktu pembayaran habis" : "Pembayaran dibatalkan"}`,
        kanal: labelKanal,
        berhasil: false,
        ref: `gagal:${kode}`,
      });
      hasil = baru;
    } else {
      // pending, atau notifikasi terlambat yang tidak boleh menurunkan status lunas.
      if (t.status === "menunggu") {
        await connection.query("UPDATE wallet_topups SET payment_type = COALESCE(?, payment_type), payment_channel = COALESCE(?, payment_channel) WHERE id = ?", [jenis, kanal, t.id]);
      }
      hasil = t.status === "menunggu" ? "menunggu" : "abaikan";
    }

    await connection.commit();
    return { ditemukan: true, hasil };
  } catch (e) {
    await connection.rollback();
    throw e;
  } finally {
    connection.release();
  }
}

// GET /api/wallet — saldo dan riwayat transaksi pengguna yang login.
async function lihatSaldo(req, res) {
  try {
    // Isi saldo yang masih menunggu dicocokkan dengan Midtrans di latar belakang (tidak menahan jawaban bila Midtrans lambat):
    // yang sudah dibayar tanpa webhook ikut masuk, yang kedaluwarsa ditandai gagal. Hasilnya tampil pada pengambilan berikutnya.
    pool.query(
      "SELECT * FROM wallet_topups WHERE user_id = ? AND status = 'menunggu' ORDER BY id LIMIT 5",
      [req.user.id]
    ).then(async ([usang]) => {
      for (const t of usang) await sinkronTopup(t);
    }).catch((e) => console.warn("WALLET: rapikan topup:", e.message));

    const [rows] = await pool.query(
      "SELECT id, tipe, jumlah, judul, keterangan, kanal, berhasil, ref, created_at FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 200",
      [req.user.id]
    );
    // Isi saldo yang belum dibayar tampil sebagai "menunggu pembayaran" dan masih bisa dilanjutkan selama belum kedaluwarsa.
    const [menunggu] = await pool.query(
      "SELECT id, kode, jumlah, created_at, GREATEST(TIMESTAMPDIFF(SECOND, NOW(), expires_at), 0) AS sisa FROM wallet_topups WHERE user_id = ? AND status = 'menunggu' ORDER BY created_at DESC",
      [req.user.id]
    );
    const tertunda = menunggu.map((t) => ({
      id: -Number(t.id),
      title: "Menunggu Pembayaran",
      subtitle: Number(t.sisa) > 0 ? `${t.kode} • Ketuk untuk melanjutkan pembayaran` : `${t.kode} • Waktu pembayaran habis`,
      amount: Number(t.jumlah),
      channel: "Midtrans",
      time: new Date(t.created_at).toISOString(),
      success: true,
      pending: true,
      code: t.kode,
      expiresInSeconds: Number(t.sisa),
      ref: `topup:${t.kode}`,
    }));
    const transactions = [...tertunda, ...rows.map(bentukTransaksi)].sort((a, b) => new Date(b.time) - new Date(a.time));
    res.json({ success: true, data: { balance: await saldoUser(pool, req.user.id), transactions } });
  } catch (e) {
    console.error("WALLET LIHAT:", e);
    res.status(500).json({ success: false, message: "Gagal mengambil saldo." });
  }
}

// POST /api/wallet/topup { amount } — membuat tagihan Snap untuk isi saldo.
async function buatTopup(req, res) {
  try {
    const jumlah = Number(req.body?.amount ?? req.body?.jumlah);
    if (!Number.isInteger(jumlah) || jumlah < MIN_TOPUP || jumlah > MAKS_TOPUP) {
      return res.status(400).json({ success: false, message: `Nominal isi saldo harus ${rupiah(MIN_TOPUP)} sampai ${rupiah(MAKS_TOPUP)}.` });
    }

    const [[menunggu]] = await pool.query("SELECT COUNT(*) AS n FROM wallet_topups WHERE user_id = ? AND status = 'menunggu' AND expires_at > NOW()", [req.user.id]);
    if (Number(menunggu.n) >= MAKS_TOPUP_MENUNGGU) {
      return res.status(429).json({ success: false, message: "Masih ada beberapa isi saldo yang menunggu pembayaran. Selesaikan atau tunggu hingga kedaluwarsa." });
    }

    const [users] = await pool.query("SELECT name FROM users WHERE id = ? LIMIT 1", [req.user.id]);
    const kode = `TOP-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
    await pool.query(
      "INSERT INTO wallet_topups (kode, user_id, jumlah, expires_at) VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE))",
      [kode, req.user.id, jumlah, MENIT_TOPUP]
    );

    const base = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
    let snap;
    try {
      snap = await midtrans.buatSnap({
        orderId: kode,
        grossAmount: jumlah,
        itemDetails: [{ id: "TOPUP", price: jumlah, quantity: 1, name: "Isi Saldo PasarDesa" }],
        pembeli: users[0]?.name,
        menitKedaluwarsa: MENIT_TOPUP,
        urlSelesai: base ? `${base}/api/payments/midtrans/finish` : undefined,
      });
    } catch (e) {
      await pool.query("DELETE FROM wallet_topups WHERE kode = ?", [kode]);
      throw e;
    }
    await pool.query("UPDATE wallet_topups SET midtrans_token = ?, midtrans_redirect_url = ? WHERE kode = ?", [snap.token, snap.redirect_url, kode]);

    res.status(201).json({
      success: true,
      data: { kode, amount: jumlah, token: snap.token, redirectUrl: snap.redirect_url, expiresInSeconds: MENIT_TOPUP * 60 },
    });
  } catch (e) {
    console.error("WALLET TOPUP:", e);
    if (/MIDTRANS_SERVER_KEY|Server Key/.test(e.message || "")) return res.status(503).json({ success: false, message: "Pembayaran online belum dikonfigurasi di server." });
    if (e.code === "MIDTRANS_UNREACHABLE") return res.status(502).json({ success: false, message: "Layanan pembayaran tidak dapat dihubungi. Coba lagi." });
    res.status(500).json({ success: false, message: "Gagal membuat tagihan isi saldo." });
  }
}

// GET /api/wallet/topup/:kode/status — aplikasi menanyakan status; server menyinkronkannya dengan Midtrans lebih dulu
// (jalan keluar juga saat webhook belum sampai, mis. server lokal tanpa URL publik).
async function statusTopup(req, res) {
  try {
    const baca = async () => {
      const [rows] = await pool.query("SELECT * FROM wallet_topups WHERE kode = ? AND user_id = ? LIMIT 1", [req.params.kode, req.user.id]);
      return rows[0];
    };
    let t = await baca();
    if (!t) return res.status(404).json({ success: false, message: "Isi saldo tidak ditemukan." });

    if (t.status === "menunggu") {
      await sinkronTopup(t);
      t = await baca();
    }
    res.json({ success: true, data: { kode: t.kode, status: t.status, amount: Number(t.jumlah), balance: await saldoUser(pool, req.user.id) } });
  } catch (e) {
    console.error("WALLET STATUS:", e);
    res.status(500).json({ success: false, message: "Gagal memeriksa status isi saldo." });
  }
}

// GET /api/wallet/topup/:kode — tautan pembayaran isi saldo yang masih menunggu, untuk dilanjutkan.
async function lanjutkanTopup(req, res) {
  try {
    const [rows] = await pool.query(
      "SELECT kode, jumlah, status, midtrans_redirect_url, GREATEST(TIMESTAMPDIFF(SECOND, NOW(), expires_at), 0) AS sisa FROM wallet_topups WHERE kode = ? AND user_id = ? LIMIT 1",
      [req.params.kode, req.user.id]
    );
    const t = rows[0];
    if (!t) return res.status(404).json({ success: false, message: "Isi saldo tidak ditemukan." });
    if (t.status === "lunas") return res.status(409).json({ success: false, message: "Isi saldo ini sudah dibayar." });
    if (t.status !== "menunggu" || Number(t.sisa) <= 30 || !t.midtrans_redirect_url) {
      return res.status(409).json({ success: false, message: "Waktu pembayaran sudah habis. Silakan buat isi saldo baru." });
    }
    res.json({ success: true, data: { kode: t.kode, amount: Number(t.jumlah), redirectUrl: t.midtrans_redirect_url, expiresInSeconds: Number(t.sisa) } });
  } catch (e) {
    console.error("WALLET LANJUTKAN:", e);
    res.status(500).json({ success: false, message: "Gagal membuka isi saldo." });
  }
}

module.exports = { lanjutkanTopup, kembalikanSaldoKomplain, saldoUser, catatTransaksi, potongSaldoPesanan, kembalikanSaldoPesanan, terapkanTopup, lihatSaldo, buatTopup, statusTopup, rupiah };
