// Pembatas laju sederhana di memori (tanpa paket tambahan). Cocok untuk satu server;
// bila nanti memakai beberapa server sekaligus, pindahkan hitungannya ke penyimpanan bersama.
function buatPembatas({
  jendelaMs = 60_000,
  maks = 20,
  kunci = (req) => (req.user && req.user.id !== undefined ? `u${req.user.id}` : `ip${req.ip}`),
  pesan = "Terlalu banyak permintaan. Coba lagi sebentar.",
} = {}) {
  const hitungan = new Map(); // kunci -> { mulai, jumlah }

  const pembersih = setInterval(() => {
    const batas = Date.now() - jendelaMs;
    for (const [k, v] of hitungan) if (v.mulai < batas) hitungan.delete(k);
  }, Math.max(jendelaMs, 10_000));
  pembersih.unref();

  function pembatas(req, res, next) {
    const sekarang = Date.now();
    const k = kunci(req);
    let entri = hitungan.get(k);
    if (!entri || sekarang - entri.mulai >= jendelaMs) {
      entri = { mulai: sekarang, jumlah: 0 };
      hitungan.set(k, entri);
    }
    entri.jumlah += 1;
    if (entri.jumlah > maks) {
      const tunggu = Math.max(1, Math.ceil((entri.mulai + jendelaMs - sekarang) / 1000));
      res.set("Retry-After", String(tunggu));
      return res.status(429).json({ success: false, message: pesan });
    }
    return next();
  }
  pembatas.reset = () => hitungan.clear();
  return pembatas;
}

module.exports = { buatPembatas };
