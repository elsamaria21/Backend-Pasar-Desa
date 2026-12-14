

## Dashboard Web dan Mobile

Dashboard mengambil data operasional dari MySQL, bukan data contoh yang ditanam pada endpoint.

- `GET /api/dashboard` — ringkasan, antrean pesanan, stok kritis, kategori, tren penjualan, kurir aktif, dan warta.
- `GET /api/mobile/dashboard` — endpoint yang sama untuk aplikasi mobile.
- Jalankan bagian `DASHBOARD WEB & MOBILE` di `database/pasar_desa.sql` setelah schema dasar.
- Endpoint tidak mengisi data contoh otomatis. Jika database belum memiliki pesanan, transaksi kas, kurir, atau warta, bagian tersebut dikembalikan kosong/nol sampai data asli dimasukkan.


### Hasil Panen
- `GET /api/harvests` — daftar hasil panen, dengan filter tanggal dan nama tanaman opsional.
- `POST /api/harvests` — menyimpan catatan hasil panen ke MySQL.
- Dashboard web dan mobile menampilkan ringkasan panen 30 hari terakhir serta daftar hasil panen terbaru.
- Jalankan ulang bagian terbaru dari `database/pasar_desa.sql` untuk membuat tabel `harvest_results`. Tidak ada hasil panen contoh yang ditambahkan.


## CRUD Web Admin dan Mobile

Gunakan `DASHBOARD_API.md` untuk endpoint CRUD bersama produk, kategori, pesanan, kas, dan hasil panen. Web admin dan aplikasi mobile membaca sumber data MySQL yang sama; jangan mengisi database dengan data contoh saat setup.

Run ai : cd ai-service
py -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python app.py


## Database online (TiDB Cloud)

Backend membaca koneksi dari `.env` (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL`) dan tidak lagi memakai MySQL lokal. Langkah lengkap: `database/PINDAH_KE_TIDB.md`. Perintah: `npm run db:migrate`, `npm run db:verify`, `npm run db:smoke`, `npm test`.

## Alur pemesanan: aturan penting

- **Metode bayar** dari aplikasi harus dikenali (COD, QRIS/transfer/VA/e-wallet/kartu). Yang tidak dikenali ditolak (400), bukan diam-diam dianggap COD.
- **Saldo PasarDesa** ditolak sampai server punya pencatatan saldo. Hanya nyalakan dengan `SALDO_PASARDESA_AKTIF=true` bila Anda paham pesanan saldo dianggap lunas tanpa pemotongan di server.
- **Batas pesanan**: maksimal `MAKS_PESANAN_PENDING` pesanan menunggu bayar per pengguna, pesanan identik dalam `DETIK_PESANAN_KEMBAR` detik ditolak (klik ganda), dan `ORDER_RATE_LIMIT_PER_MINUTE` percobaan per menit.
- **Refund**: pesanan Midtrans yang sudah dibayar lalu dibatalkan muncul di `GET /api/admin/orders/perlu-refund`. Setelah dana dikembalikan lewat dashboard Midtrans, tandai dengan `POST /api/admin/orders/:id/refund` (body opsional `{ "catatan": "..." }`). Jejaknya tersimpan di `payment_notifications` (sumber `admin`).
- **Jalur lama** `/api/order-management` mati secara bawaan (`LEGACY_ORDER_API=false`).
