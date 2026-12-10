// Pengiriman pesan WhatsApp lewat Fonnte (https://fonnte.com).
// Butuh FONNTE_TOKEN (token perangkat dari dashboard Fonnte) di .env.
// FONNTE_URL hanya perlu diisi bila alamat API Fonnte berubah.

const TIMEOUT_MS = 10_000;

class WhatsappError extends Error {
  constructor(message, kode) {
    super(message);
    this.name = "WhatsappError";
    this.kode = kode; // TIDAK_DIKONFIGURASI | DITOLAK | JARINGAN
  }
}

async function kirimWhatsapp(nomor, pesan) {
  const token = process.env.FONNTE_TOKEN;
  if (!token) throw new WhatsappError("FONNTE_TOKEN belum diisi di .env.", "TIDAK_DIKONFIGURASI");

  const url = process.env.FONNTE_URL || "https://api.fonnte.com/send";
  const pengendali = new AbortController();
  const timer = setTimeout(() => pengendali.abort(), TIMEOUT_MS);
  try {
    const respons = await fetch(url, {
      method: "POST",
      headers: { Authorization: token, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ target: nomor, message: pesan, countryCode: "62" }),
      signal: pengendali.signal,
    });
    const isi = await respons.json().catch(() => null);
    // Fonnte membalas HTTP 200 walau gagal; keberhasilan ditandai status === true.
    if (!respons.ok || !isi || isi.status !== true) {
      throw new WhatsappError(`Fonnte menolak pesan: ${(isi && isi.reason) || `HTTP ${respons.status}`}`, "DITOLAK");
    }
    return isi;
  } catch (e) {
    if (e instanceof WhatsappError) throw e;
    throw new WhatsappError(`Gagal menghubungi Fonnte: ${e.name === "AbortError" ? "waktu habis" : e.message}`, "JARINGAN");
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { kirimWhatsapp, WhatsappError };
