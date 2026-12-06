const router = require("express").Router();
const authMiddleware = require("../middleware/authMiddleware");
const adminMiddleware = require("../middleware/adminMiddleware");
const { listVouchers, createVoucher, updateVoucher } = require("../controllers/adminVoucherController");

// Kelola voucher gratis ongkir: hanya admin.
router.use(authMiddleware, adminMiddleware);
router.get("/", listVouchers);
router.post("/", createVoucher);
router.put("/:id", updateVoucher);

module.exports = router;
