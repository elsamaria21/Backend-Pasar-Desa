const { db } = require('../config/database');

async function getCart(req, res) {
  try {
    const [items] = await db.query(
      `
      SELECT
        c.id,
        c.product_id,
        c.quantity,
        p.name,
        p.price,
        p.image,
        (p.price * c.quantity) AS subtotal
      FROM carts c
      JOIN products p
        ON c.product_id = p.id
      WHERE c.user_id = ?
      ORDER BY c.id DESC
      `,
      [req.user.id]
    );

    res.json({
      success: true,
      data: items
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      message: 'Gagal mengambil keranjang'
    });
  }
}

async function addToCart(req, res) {
  try {
    const {
      product_id,
      quantity
    } = req.body;

    if (!product_id || !quantity) {
      return res.status(400).json({
        success: false,
        message: 'Produk dan quantity wajib diisi'
      });
    }

    const idProduk = Number(product_id);
    const jumlah = Number(quantity);
    if (!Number.isInteger(idProduk) || idProduk <= 0 || !Number.isFinite(jumlah) || jumlah <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Produk atau quantity tidak valid'
      });
    }

    // Produk harus ada, tampil, dan stoknya cukup (termasuk yang sudah ada di keranjang).
    const [produk] = await db.query(
      'SELECT id, name, stock, is_visible FROM products WHERE id = ?',
      [idProduk]
    );
    if (produk.length === 0 || !produk[0].is_visible) {
      return res.status(404).json({
        success: false,
        message: 'Produk tidak tersedia'
      });
    }

    const [existing] = await db.query(
      `SELECT id, quantity
       FROM carts
       WHERE user_id = ? AND product_id = ?`,
      [
        req.user.id,
        product_id
      ]
    );

    const sudahDiKeranjang = existing.length > 0 ? Number(existing[0].quantity) : 0;
    if (sudahDiKeranjang + jumlah > Number(produk[0].stock)) {
      return res.status(400).json({
        success: false,
        message: `Stok ${produk[0].name} tidak mencukupi`
      });
    }

    if (existing.length > 0) {
      await db.query(
        `UPDATE carts
         SET quantity = quantity + ?
         WHERE id = ?`,
        [
          jumlah,
          existing[0].id
        ]
      );
    } else {
      await db.query(
        `INSERT INTO carts
         (user_id, product_id, quantity)
         VALUES (?, ?, ?)`,
        [
          req.user.id,
          idProduk,
          jumlah
        ]
      );
    }

    res.json({
      success: true,
      message: 'Produk berhasil ditambahkan ke keranjang'
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      message: 'Gagal menambahkan produk ke keranjang'
    });
  }
}

async function updateCart(req, res) {
  try {
    const { id } = req.params;
    const { quantity } = req.body;

    const jumlah = Number(quantity);
    if (!Number.isFinite(jumlah) || jumlah <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Quantity tidak valid'
      });
    }

    const [baris] = await db.query(
      `SELECT c.id, p.name, p.stock, p.is_visible
       FROM carts c
       JOIN products p ON p.id = c.product_id
       WHERE c.id = ? AND c.user_id = ?`,
      [id, req.user.id]
    );
    if (baris.length === 0 || !baris[0].is_visible) {
      return res.status(404).json({
        success: false,
        message: 'Item keranjang tidak ditemukan'
      });
    }
    if (jumlah > Number(baris[0].stock)) {
      return res.status(400).json({
        success: false,
        message: `Stok ${baris[0].name} tidak mencukupi`
      });
    }

    await db.query(
      `UPDATE carts
       SET quantity = ?
       WHERE id = ? AND user_id = ?`,
      [
        jumlah,
        id,
        req.user.id
      ]
    );

    res.json({
      success: true,
      message: 'Keranjang berhasil diperbarui'
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      message: 'Gagal memperbarui keranjang'
    });
  }
}

async function deleteCart(req, res) {
  try {
    const { id } = req.params;

    await db.query(
      `DELETE FROM carts
       WHERE id = ? AND user_id = ?`,
      [
        id,
        req.user.id
      ]
    );

    res.json({
      success: true,
      message: 'Produk berhasil dihapus dari keranjang'
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      message: 'Gagal menghapus produk'
    });
  }
}

module.exports = {
  getCart,
  addToCart,
  updateCart,
  deleteCart
};