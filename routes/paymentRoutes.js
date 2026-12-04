const express = require('express');
const {
  createPaymentCharge,
  handleMidtransWebhook,
  getPaymentStatusByOrderId,
} = require('../controllers/paymentController');
const { authMiddleware } = require('../middlewares/authMiddleware');

const router = express.Router();

// Buat transaksi Snap (butuh login)
router.post('/charge', authMiddleware, createPaymentCharge);

// Notifikasi HTTP dari Midtrans (publik, diverifikasi lewat signature SHA-512)
router.post('/webhook', handleMidtransWebhook);

// Cek status pembayaran (butuh login)
router.get('/status/:orderId', authMiddleware, getPaymentStatusByOrderId);

module.exports = router;
