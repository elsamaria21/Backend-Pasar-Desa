// Uji aturan metode bayar (ketat), ongkir, dan pembatas laju. Tanpa database.
//   Jalankan dari folder backend:  node --test tests/pembayaran-dan-batas.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { jenisMetode, hitungBiaya, saldoAktif } = require(path.join(process.cwd(), "src/utils/pembayaran"));
const { buatPembatas } = require(path.join(process.cwd(), "src/middleware/rateLimit"));

test("metode COD dan variasinya dikenali", () => {
  for (const t of ["COD", "Bayar di tempat (COD)", "Tunai", "cod bumdes"]) assert.equal(jenisMetode(t, { ketat: true }), "cod", t);
});

test("pembayaran online (QRIS, VA, bank, e-wallet, kartu) dikenali sebagai midtrans", () => {
  for (const t of ["QRIS", "Transfer Bank", "Virtual Account BCA", "VA BNI", "GoPay", "OVO", "DANA", "ShopeePay", "Kartu Kredit", "Midtrans"]) {
    assert.equal(jenisMetode(t, { ketat: true }), "midtrans", t);
  }
});

test("Saldo PasarDesa dikenali sebagai saldo", () => {
  assert.equal(jenisMetode("Saldo PasarDesa", { ketat: true }), "saldo");
});

test("mode ketat: teks tak dikenal ditolak (null), tidak diam-diam jadi COD", () => {
  for (const t of ["Bitcoin", "Nova Pay", "kupon"]) assert.equal(jenisMetode(t, { ketat: true }), null, t);
});

test("mode biasa (dashboard/admin) dan teks kosong tetap COD", () => {
  assert.equal(jenisMetode("Bitcoin"), "cod");
  assert.equal(jenisMetode(""), "cod");
  assert.equal(jenisMetode(undefined, { ketat: true }), "cod");
});

test("Saldo PasarDesa mati secara bawaan dan hanya hidup dengan SALDO_PASARDESA_AKTIF=true", () => {
  const asal = process.env.SALDO_PASARDESA_AKTIF;
  try {
    delete process.env.SALDO_PASARDESA_AKTIF;
    assert.equal(saldoAktif(), false);
    process.env.SALDO_PASARDESA_AKTIF = "false";
    assert.equal(saldoAktif(), false);
    process.env.SALDO_PASARDESA_AKTIF = "TRUE";
    assert.equal(saldoAktif(), true);
  } finally {
    if (asal === undefined) delete process.env.SALDO_PASARDESA_AKTIF; else process.env.SALDO_PASARDESA_AKTIF = asal;
  }
});

test("ongkir: ambil mandiri 0, kurir desa flat, diskon tidak melebihi ongkir", () => {
  assert.deepEqual(hitungBiaya("ambil-mandiri", 5000), { biayaKirim: 0, diskon: 0 });
  const kurir = hitungBiaya("kurir-desa", 0);
  assert.equal(kurir.diskon, 0);
  assert.ok(kurir.biayaKirim > 0);
  assert.equal(hitungBiaya("kurir-desa", 999999).diskon, kurir.biayaKirim);
});

function balasan() {
  const r = { code: 200, body: null, header: {} };
  r.set = (k, v) => { r.header[k] = v; return r; };
  r.status = (c) => { r.code = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}

test("pembatas laju: melewati batas dibalas 429 dengan Retry-After, pengguna lain tidak terpengaruh", () => {
  const batas = buatPembatas({ maks: 3, jendelaMs: 60_000 });
  const panggil = (id) => { const r = balasan(); let lanjut = false; batas({ user: { id } }, r, () => { lanjut = true; }); return { r, lanjut }; };
  for (let i = 0; i < 3; i++) assert.equal(panggil(1).lanjut, true);
  const ditolak = panggil(1);
  assert.equal(ditolak.lanjut, false);
  assert.equal(ditolak.r.code, 429);
  assert.equal(ditolak.r.body.success, false);
  assert.ok(Number(ditolak.r.header["Retry-After"]) >= 1);
  assert.equal(panggil(2).lanjut, true);
  batas.reset();
  assert.equal(panggil(1).lanjut, true);
});

test("pembatas laju: hitungan kembali nol setelah jendela waktu lewat", async () => {
  const batas = buatPembatas({ maks: 1, jendelaMs: 50 });
  const panggil = () => { const r = balasan(); let lanjut = false; batas({ user: { id: 9 } }, r, () => { lanjut = true; }); return lanjut; };
  assert.equal(panggil(), true);
  assert.equal(panggil(), false);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(panggil(), true);
});
