const express = require('express');
const paymentController = require('../controllers/paymentController');
const verifyToken = require('../middlewares/verifyToken');

const router = express.Router();

// NEW: Razorpay routes
router.get('/config', paymentController.getPaymentConfig);
router.post('/create-order', paymentController.createOrder);
router.post('/verify', paymentController.verifyPayment);
router.post('/report-failure', paymentController.reportFailure);              // NEW (diagnostics)
router.get('/order/:orderId', paymentController.getOrderSummary);       // NEW
router.get('/receipt/:orderId', paymentController.downloadReceipt);      // NEW (PDF)
router.post('/send-receipt', paymentController.sendReceipt);               // NEW (email PDF)
router.get('/vendor-orders', verifyToken, paymentController.getVendorOrders); // NEW (vendor dashboard)
router.get('/vendor-analytics', verifyToken, paymentController.getVendorAnalytics); // vendor dashboard charts
router.get('/track/:orderId', paymentController.trackOrder);                              // NEW (customer polling)
router.post('/cancel/:orderId', paymentController.customerCancel);                       // customer cancel + refund
router.post('/vendor-cancel/:orderId', verifyToken, paymentController.vendorCancel);       // vendor cancel + refund
router.patch('/order-status/:orderId', verifyToken, paymentController.updateOrderStatus); // NEW (vendor)

module.exports = router;
