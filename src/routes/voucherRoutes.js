const express = require("express");
const router = express.Router();
const authMiddleware = require("../middleware/authMiddleware");
const { listMyVouchers, klaimVoucher } = require("../controllers/voucherController");

router.use(authMiddleware);
router.get("/", listMyVouchers);
router.post("/klaim", klaimVoucher);

module.exports = router;
