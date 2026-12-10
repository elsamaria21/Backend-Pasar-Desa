const multer = require("multer");
const path = require("path");

// Foto untuk scan produk hanya diteruskan ke ai-service lalu dibuang,
// jadi disimpan di memori (tidak menumpuk di folder uploads/products).
const ALLOWED_MIME = ["image/jpeg", "image/jpg", "image/png", "image/webp"];
const ALLOWED_EXT = [".jpg", ".jpeg", ".png", ".webp"];

const scanUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    const ext = path.extname(file.originalname || "").toLowerCase();
    // Sebagian klien mobile mengirim octet-stream; terima bila ekstensinya gambar.
    const ok =
      ALLOWED_MIME.includes(file.mimetype) ||
      (file.mimetype === "application/octet-stream" && ALLOWED_EXT.includes(ext));

    if (ok) return cb(null, true);
    cb(new Error("Format gambar harus JPG, JPEG, PNG, atau WEBP."), false);
  },
});

module.exports = scanUpload;
