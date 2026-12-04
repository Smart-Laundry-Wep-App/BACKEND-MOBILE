# SCA Smart Laundry API

## Menjalankan backend

1. Pastikan MySQL aktif, lalu buka terminal di `BACKEND-MOBILE-main`.
2. Jalankan:

   ```powershell
   npm install
   npm run migrate
   npm run dev
   ```

## Pembayaran Midtrans (Sandbox)

1. Salin `.env.example` menjadi `.env`, lalu isi:
   - `MIDTRANS_SERVER_KEY` (Server Key dari dashboard Midtrans sandbox)
   - `MIDTRANS_IS_PRODUCTION=false`
2. Endpoint pembayaran:
   - `POST /api/orders/:id/pay` — dipakai aplikasi mobile, membuat transaksi Snap dan mengembalikan `payment_url` + `snap_token`.
   - `POST /api/payments/charge` — alternatif dengan body `{ orderId, paymentMethod }`.
   - `POST /api/payments/webhook` — URL notifikasi Midtrans. Daftarkan sebagai **Payment Notification URL** di dashboard Midtrans (`Settings > Configuration`). Payload diverifikasi dengan signature SHA-512 (`order_id + status_code + gross_amount + ServerKey`).
   - `GET /api/payments/status/:orderId` — untuk polling status pembayaran dari mobile.
3. Untuk testing di localhost, gunakan **Midtrans Payment Simulator** dari dashboard sandbox, atau kirim notifikasi webhook manual dengan signature yang valid.

