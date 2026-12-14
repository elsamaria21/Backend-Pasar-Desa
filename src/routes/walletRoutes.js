const router = require("express").Router();
const authMiddleware = require("../middleware/authMiddleware");
const { buatPembatas } = require("../middleware/rateLimit");
const { lanjutkanTopup, lihatSaldo, buatTopup, statusTopup } = require("../controllers/walletController");

router.get("/", authMiddleware, lihatSaldo);
router.post("/topup", authMiddleware, buatPembatas({ maks: 10, pesan: "Terlalu banyak permintaan isi saldo. Tunggu sebentar lalu coba lagi." }), buatTopup);
router.get("/topup/:kode/status", authMiddleware, statusTopup);
router.get("/topup/:kode", authMiddleware, lanjutkanTopup);

module.exports = router;
