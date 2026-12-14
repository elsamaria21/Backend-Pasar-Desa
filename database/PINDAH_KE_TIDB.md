# Pindah database PasarDesa ke TiDB Cloud Starter

Setelah selesai, backend hanya bicara ke TiDB Cloud. MySQL lokal (Laragon/XAMPP) tidak dipakai lagi.

## 1. Isi `.env` (kamu sendiri, jangan kirim ke chat atau commit)

```
DB_HOST=<host dari tombol Connect di TiDB Cloud>
DB_PORT=4000
DB_USER=<user lengkap, biasanya berformat awalan.root>
DB_PASSWORD=<password>
DB_NAME=pasar_desa
DB_SSL=true
DB_TIMEZONE=+07:00
```

`DB_SSL_CA` biasanya dikosongkan. Isi path file sertifikat hanya kalau muncul error sertifikat/TLS.

## 2. Ambil angka "sebelum" dari database lokal (jalur A saja)

Saat `.env` masih menunjuk ke MySQL lokal (`DB_SSL=false`, port lokal):

```
npm run db:verify -- --simpan sebelum.json
```

Lalu ekspor datanya (data saja, tanpa struktur):

```
mysqldump -u root -p -h 127.0.0.1 --default-character-set=utf8mb4 --no-create-info --replace --complete-insert --single-transaction --skip-add-locks --skip-disable-keys --skip-triggers pasar_desa > data-pasar_desa.sql
```

`--replace` penting: langkah 3 sudah mengisi satu voucher bawaan (`PANENRAYA`), dan opsi ini membuat data lamamu menimpanya, bukan bentrok. Kalau `mysqldump` menolak salah satu opsi, hapus opsi itu. Lalu ganti `.env` ke TiDB.

## 3. Buat struktur tabel di TiDB (selalu, untuk kedua jalur)

```
npm run db:migrate
```

Perintah ini membuat database bila belum ada, mengatur kolase `utf8mb4_general_ci`, lalu menjalankan berurutan:

1. `database/pasar_desa.sql`
2. `database/migrations/2026-11-titik-antar-pesanan.sql` (kolom `latitude`/`longitude` pesanan)
3. `database/migrations/2026-11-voucher-pengguna.sql`
4. `database/migrations/2026-11-voucher-admin.sql`
5. `database/migrations/2026-11-password-reset-otps-authcontroller.sql`
6. `database/migrations/2026-12-payment-notifications-sumber-admin.sql`

File lain di `database/migrations/` tidak perlu dijalankan. Aman diulang: yang sudah ada dilewati.

## 4. Pilih jalur isi data

**Jalur A, data lama masih penting.** Pakai bila ada pesanan, pengguna, atau produk asli yang tidak boleh hilang.

```
npm run db:migrate -- --file data-pasar_desa.sql --tanpa-fk
```

`--tanpa-fk` mematikan pengecekan relasi sementara supaya urutan tabel di file dump tidak jadi masalah.

**Jalur B, data lama hanya contoh.** Cukup langkah 3. Repo ini tidak punya skrip seed, jadi tabel kosong. Daftar akun lewat `/api/auth/register`, lalu jadikan admin:

```
npm run make-admin -- email@desa.id
```

Foto produk dan foto profil ada di folder `uploads/` pada server, bukan di database. Memindahkan database tidak memindahkan foto.

## 5. Verifikasi

```
npm run db:verify -- --bandingkan sebelum.json   # jalur A: cocokkan dengan angka lokal
npm run db:verify                                # jalur B: lihat daftar tabel dan jumlah baris
npm run db:smoke                                 # uji JSON_EXTRACT/JSON_REMOVE, kolase, lock, zona waktu
```

`db:verify` hanya membaca. `db:smoke` hanya menulis ke tabel sementara yang hilang otomatis.

## 6. Jalankan backend

```
npm start
```

Log awal harus menampilkan `Database berhasil terhubung (...SSL aktif...)`. Sebagai bukti tidak lagi bergantung pada MySQL lokal, matikan Laragon/XAMPP lalu coba login dan buka daftar produk.

## Kalau ada masalah

- `Konfigurasi database belum lengkap`: ada variabel di `.env` yang kosong atau barisnya hilang.
- Error sertifikat/TLS: isi `DB_SSL_CA` dengan path sertifikat CA dari panel TiDB Cloud.
- `Access denied`: pastikan `DB_USER` ditulis lengkap, termasuk awalannya.
- `Unsupported multi schema change`: ada `ALTER TABLE` yang mengubah beberapa hal sekaligus. Pisahkan jadi perintah terpisah (sudah dilakukan untuk file di repo ini).
- Login atau pencarian jadi peka huruf besar/kecil: `db:smoke` akan menandainya. Penyebabnya kolase database bukan `utf8mb4_general_ci`.
