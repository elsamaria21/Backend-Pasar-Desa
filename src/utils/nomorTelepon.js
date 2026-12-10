// Menyeragamkan nomor telepon Indonesia ke bentuk 62xxxxxxxxxx.
// Menerima 08xx, +62 8xx, 62 8xx, dan pemisah spasi/tanda hubung/kurung. Mengembalikan null bila bukan nomor seluler Indonesia.
function normalisasiNomor(input) {
  if (input === undefined || input === null) return null;
  let digit = String(input).replace(/\D/g, "");
  if (digit.startsWith("62")) digit = digit.slice(2);
  digit = digit.replace(/^0+/, "");
  return /^8\d{8,11}$/.test(digit) ? `62${digit}` : null;
}

module.exports = { normalisasiNomor };
