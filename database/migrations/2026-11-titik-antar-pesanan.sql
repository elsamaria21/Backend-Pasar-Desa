-- Titik antar (koordinat peta) pada pesanan, diambil dari alamat yang dipilih pembeli.
-- Dipakai kurir/admin untuk membuka lokasi di peta. Kosong bila pembeli belum menentukan titik.
-- Jalankan sekali.
ALTER TABLE dashboard_orders
  ADD COLUMN latitude DECIMAL(10,7) NULL,
  ADD COLUMN longitude DECIMAL(10,7) NULL;
