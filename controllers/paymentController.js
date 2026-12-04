const { pool } = require('../config/database');
const {
  isConfigured,
  createSnapTransaction,
  getTransactionStatus,
  verifySignature,
  mapTransactionStatus,
} = require('../config/midtrans');

const buildPaymentResponse = ({ order, payment, token, redirectUrl }) => ({
  order_code: order.order_code,
  order_id: order.id,
  payment_status: order.payment_status,
  payment_method: order.payment_method,
  snap_token: token,
  payment_url: redirectUrl,
  redirect_url: redirectUrl,
  amount: Number(payment?.amount ?? order.total_price),
  external_id: payment?.external_id ?? null,
  expires_at: null,
});

/**
 * POST /api/payments/charge
 * Body: { orderId, grossAmount?, paymentMethod?, customerDetails? }
 *
 * grossAmount hanya dipakai sebagai validasi silang; nominal yang dikirim
 * ke Midtrans selalu diambil dari total_price order di database.
 */
const createPaymentCharge = async (req, res, next) => {
  try {
    if (!isConfigured()) {
      return res.status(503).json({
        success: false,
        message: 'Pembayaran Midtrans belum dikonfigurasi. Atur MIDTRANS_SERVER_KEY di backend.',
      });
    }

    const userId = req.user.id;
    const { orderId, grossAmount, paymentMethod = 'QRIS' } = req.body || {};
    if (!orderId) {
      return res.status(400).json({
        success: false,
        field: 'orderId',
        message: 'orderId wajib diisi.',
      });
    }

    const method = String(paymentMethod).toUpperCase();
    const supportedMethods = ['QRIS', 'GOPAY', 'DANA', 'SHOPEEPAY', 'OVO'];
    if (!supportedMethods.includes(method)) {
      return res.status(400).json({
        success: false,
        field: 'paymentMethod',
        message: 'Metode pembayaran tidak didukung.',
      });
    }

    const [orders] = await pool.query(
      'SELECT * FROM orders WHERE (id = ? OR order_code = ?) AND user_id = ? LIMIT 1',
      [orderId, orderId, userId]
    );
    if (!orders.length) {
      return res.status(404).json({
        success: false,
        message: 'Pesanan tidak ditemukan.',
      });
    }
    const order = orders[0];

    if (order.payment_status === 'paid') {
      return res.status(200).json({
        success: true,
        message: 'Pesanan ini sudah dibayar.',
        data: buildPaymentResponse({ order }),
      });
    }

    if (order.weighing_method === 'store' && Number(order.total_price) <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Pesanan Timbang di Toko belum ditimbang oleh petugas. Total pembayaran akan tersedia setelah ditimbang.',
      });
    }

    if (grossAmount != null && Math.round(Number(grossAmount)) !== Math.round(Number(order.total_price))) {
      return res.status(400).json({
        success: false,
        field: 'grossAmount',
        message: 'Nominal pembayaran tidak sesuai dengan total pesanan.',
      });
    }

    // Pakai kembali tagihan pending yang masih ada agar tidak membuat transaksi ganda.
    const [existing] = await pool.query(
      `SELECT external_id, provider_invoice_id, checkout_url, provider_response, amount, status
       FROM payment_transactions
       WHERE order_id = ? AND payment_method = ? AND status = 'pending'
       ORDER BY id DESC LIMIT 1`,
      [order.id, method]
    );
    if (existing.length && existing[0].checkout_url) {
      let token = existing[0].provider_invoice_id;
      try {
        const parsed = typeof existing[0].provider_response === 'string'
          ? JSON.parse(existing[0].provider_response)
          : existing[0].provider_response;
        token = parsed?.token || token;
      } catch {
        // abaikan, pakai provider_invoice_id
      }
      return res.status(200).json({
        success: true,
        message: 'Tagihan pembayaran masih aktif.',
        data: buildPaymentResponse({
          order,
          payment: existing[0],
          token,
          redirectUrl: existing[0].checkout_url,
        }),
      });
    }

    const transaction = await createSnapTransaction({
      order,
      paymentMethod: method,
      user: req.user,
    });

    await pool.query(
      `INSERT INTO payment_transactions
        (order_id, provider, external_id, provider_invoice_id, payment_method, amount, status, checkout_url, provider_response)
       VALUES (?, 'midtrans', ?, ?, ?, ?, 'pending', ?, ?)`,
      [
        order.id,
        transaction.externalId,
        transaction.token || null,
        method,
        transaction.amount,
        transaction.redirectUrl || null,
        JSON.stringify(transaction.raw || {}),
      ]
    );
    await pool.query('UPDATE orders SET payment_method = ? WHERE id = ?', [method, order.id]);

    return res.status(200).json({
      success: true,
      message: 'Transaksi Midtrans berhasil dibuat.',
      data: buildPaymentResponse({
        order: { ...order, payment_method: method },
        payment: { amount: transaction.amount, external_id: transaction.externalId },
        token: transaction.token,
        redirectUrl: transaction.redirectUrl,
      }),
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Menyimpan status pembayaran ke database beserta efek sampingnya.
 * Dipakai oleh webhook maupun fallback polling.
 */
const applyPaymentStatus = async (payment, paymentStatus, rawPayload) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    await connection.query(
      `UPDATE payment_transactions
       SET status = ?,
           provider_response = ?,
           paid_at = IF(? = 'paid', COALESCE(paid_at, NOW()), paid_at)
       WHERE id = ?`,
      [paymentStatus, JSON.stringify(rawPayload || {}), paymentStatus, payment.id]
    );

    if (paymentStatus === 'paid') {
      await connection.query(
        `UPDATE orders
         SET payment_status = 'paid', order_status = 'sedang_dicuci'
         WHERE id = ? AND payment_status <> 'paid'`,
        [payment.order_id]
      );
      await connection.query(
        `UPDATE order_tracking
         SET current_step = 'Proses Cuci', step_index = 2,
             last_status_message = 'Pembayaran terkonfirmasi. Cucian Anda sedang diproses.'
         WHERE order_id = ?`,
        [payment.order_id]
      );
    }

    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * Menanyakan status terbaru ke Midtrans, lalu menyinkronkan database lokal.
 * Berguna saat backend lokal belum bisa menerima webhook.
 */
const syncPaymentStatusFromGateway = async (payment) => {
  if (!payment || payment.status === 'paid' || !payment.external_id) {
    return payment;
  }

  const transaction = await getTransactionStatus(payment.external_id);
  if (!transaction) return payment;

  const mapped = mapTransactionStatus(
    transaction.transaction_status,
    transaction.fraud_status
  );
  if (!mapped || mapped === payment.status) return payment;

  await applyPaymentStatus(payment, mapped, transaction);
  return { ...payment, status: mapped };
};

/**
 * POST /api/payments/webhook
 * Notifikasi HTTP dari Midtrans. Publik (tanpa JWT), tetapi wajib lolos verifikasi signature SHA-512.
 */
const handleMidtransWebhook = async (req, res, next) => {
  try {
    const notification = req.body || {};

    if (!verifySignature(notification)) {
      return res.status(401).json({
        success: false,
        message: 'Signature notifikasi Midtrans tidak valid.',
      });
    }

    const { order_id: externalId, transaction_status: transactionStatus, fraud_status: fraudStatus } =
      notification;
    const paymentStatus = mapTransactionStatus(transactionStatus, fraudStatus);
    if (!paymentStatus) {
      // Status yang tidak perlu disimpan (mis. refund/partial) tetap di-ACK.
      return res.status(200).json({ success: true, received: true });
    }

    const [payments] = await pool.query(
      `SELECT id, order_id, status FROM payment_transactions
       WHERE external_id = ? LIMIT 1`,
      [externalId]
    );

    if (!payments.length) {
      // Tetap ACK agar Midtrans tidak mengulang terus-menerus.
      return res.status(200).json({ success: true, received: true });
    }

    await applyPaymentStatus(payments[0], paymentStatus, notification);

    return res.status(200).json({ success: true, received: true });
  } catch (error) {
    return next(error);
  }
};

/**
 * GET /api/payments/status/:orderId
 * Dipakai mobile untuk polling status pembayaran.
 */
const getPaymentStatusByOrderId = async (req, res, next) => {
  try {
    const [orders] = await pool.query(
      'SELECT id, order_code, payment_status, payment_method, total_price FROM orders WHERE (id = ? OR order_code = ?) AND user_id = ? LIMIT 1',
      [req.params.orderId, req.params.orderId, req.user.id]
    );
    if (!orders.length) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan.' });
    }

    const order = orders[0];
    const [payments] = await pool.query(
      `SELECT id, order_id, external_id, provider_invoice_id, payment_method, amount, status,
              checkout_url, paid_at, created_at
       FROM payment_transactions WHERE order_id = ? ORDER BY id DESC LIMIT 1`,
      [order.id]
    );

    const syncedPayment = payments[0]
      ? await syncPaymentStatusFromGateway(payments[0])
      : null;

    // Re-query agar payment_status order mencerminkan hasil sinkronisasi.
    const [refreshed] = await pool.query(
      'SELECT payment_status FROM orders WHERE id = ?',
      [order.id]
    );

    const { id: _paymentId, order_id: _orderId, ...paymentView } = syncedPayment || {};

    return res.status(200).json({
      success: true,
      data: {
        order_id: order.id,
        order_code: order.order_code,
        payment_status: refreshed[0]?.payment_status || order.payment_status,
        payment_method: order.payment_method,
        total_price: Number(order.total_price),
        payment: syncedPayment ? paymentView : null,
      },
    });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  createPaymentCharge,
  handleMidtransWebhook,
  getPaymentStatusByOrderId,
  syncPaymentStatusFromGateway,
};
