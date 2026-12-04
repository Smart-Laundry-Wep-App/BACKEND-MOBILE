const crypto = require('crypto');
const midtransClient = require('midtrans-client');

const isProduction =
  String(process.env.MIDTRANS_IS_PRODUCTION || 'false').toLowerCase() === 'true';
const serverKey = process.env.MIDTRANS_SERVER_KEY || '';

// Snap client (Sandbox bila MIDTRANS_IS_PRODUCTION=false)
const snap = new midtransClient.Snap({
  isProduction,
  serverKey,
});

const isConfigured = () => Boolean(serverKey);

/**
 * Membuat transaksi Snap untuk sebuah order di database.
 * Nominal SELALU diambil dari total_price di database (tidak mempercayai client).
 */
const createSnapTransaction = async ({ order, paymentMethod, user }) => {
  // order_id Midtrans harus unik untuk setiap percobaan pembayaran.
  const externalId = `${order.order_code}-${Date.now()}`;
  const amount = Math.round(Number(order.total_price));
  const itemName = String(order.service_name || 'Layanan Laundry').slice(0, 50);

  const parameter = {
    transaction_details: {
      order_id: externalId,
      gross_amount: amount,
    },
    item_details: [
      {
        id: String(order.order_code),
        price: amount,
        quantity: 1,
        name: itemName,
      },
    ],
    customer_details: {
      first_name: String(user?.name || 'Pelanggan').slice(0, 50),
      email: user?.email || undefined,
      phone: user?.phone || undefined,
    },
    // Halaman finish dipakai WebView mobile untuk mendeteksi selesainya proses.
    callbacks: {
      finish: process.env.MIDTRANS_FINISH_URL || 'https://sca-smart-laundry.web.app/payment/finish',
    },
  };

  const transaction = await snap.createTransaction(parameter);

  return {
    externalId,
    amount,
    paymentMethod,
    token: transaction.token,
    redirectUrl: transaction.redirect_url,
    raw: transaction,
  };
};

/**
 * Verifikasi signature_key notifikasi HTTP Midtrans.
 * signature_key = SHA512(order_id + status_code + gross_amount + ServerKey)
 */
const verifySignature = (notification) => {
  const { order_id: orderId, status_code: statusCode, gross_amount: grossAmount, signature_key: signatureKey } =
    notification || {};

  if (!serverKey || !orderId || !statusCode || !grossAmount || !signatureKey) {
    return false;
  }

  const expected = crypto
    .createHash('sha512')
    .update(`${orderId}${statusCode}${grossAmount}${serverKey}`)
    .digest('hex');

  if (expected.length !== String(signatureKey).length) return false;

  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(signatureKey)));
};

/**
 * Mengambil status transaksi langsung dari API Midtrans.
 * Dipakai sebagai fallback polling ketika webhook belum/tidak bisa menjangkau
 * backend (mis. backend masih berjalan di localhost).
 */
const getTransactionStatus = async (externalId) => {
  if (!isConfigured() || !externalId) return null;

  const baseUrl = isProduction
    ? 'https://api.midtrans.com'
    : 'https://api.sandbox.midtrans.com';
  const authorization = Buffer.from(`${serverKey}:`).toString('base64');

  try {
    const response = await fetch(
      `${baseUrl}/v2/${encodeURIComponent(externalId)}/status`,
      {
        headers: {
          Accept: 'application/json',
          Authorization: `Basic ${authorization}`,
        },
        signal: AbortSignal.timeout(10000),
      }
    );
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      // 404 = transaksi belum ada / sudah kedaluwarsa di sisi Midtrans.
      return null;
    }
    return body;
  } catch {
    return null;
  }
};

/**
 * Memetakan status transaksi Midtrans ke status payment_transactions lokal.
 */const mapTransactionStatus = (transactionStatus, fraudStatus) => {
  switch (transactionStatus) {
    case 'capture':
      return fraudStatus === 'accept' ? 'paid' : 'pending';
    case 'settlement':
      return 'paid';
    case 'pending':
      return 'pending';
    case 'deny':
    case 'failure':
      return 'failed';
    case 'expire':
    case 'cancel':
      return 'expired';
    default:
      return null;
  }
};

module.exports = {
  snap,
  isProduction,
  isConfigured,
  createSnapTransaction,
  getTransactionStatus,
  verifySignature,
  mapTransactionStatus,
};
