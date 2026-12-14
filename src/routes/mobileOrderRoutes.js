const router = require("express").Router();
const authMiddleware = require("../middleware/authMiddleware");
const { buatPembatas } = require("../middleware/rateLimit");
const { listMyOrders, createMyOrder, getMyOrder, cancelMyOrder, receiveMyOrder, komplainMyOrder, reviewMyOrder } = require("../controllers/mobileOrderController");
router.use(authMiddleware);
// Pembuatan pesanan mengunci stok; batasi per pengguna agar tidak bisa dibanjiri (bawaan 20 per menit).
const batasiBuatPesanan = buatPembatas({
  maks: Math.max(1, Number(process.env.ORDER_RATE_LIMIT_PER_MINUTE) || 20),
  pesan: "Terlalu banyak percobaan membuat pesanan. Tunggu sebentar lalu coba lagi.",
});
router.get("/", listMyOrders);
router.post("/", batasiBuatPesanan, createMyOrder);
router.get("/:id", getMyOrder);
router.patch("/:id/status", cancelMyOrder);
router.patch("/:id/receive", receiveMyOrder);
router.post("/:id/komplain", komplainMyOrder);
router.post("/:id/review", reviewMyOrder);
module.exports = router;
