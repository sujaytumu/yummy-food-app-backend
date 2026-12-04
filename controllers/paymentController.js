const Razorpay = require('razorpay');
const crypto = require('crypto');
const Product = require('../models/Product');
const Order = require('../models/Order');
const Vendor = require('../models/Vendor');
const { buildReceiptPdf } = require('../utils/receiptPdf');
const { sendReceiptEmail, EMAIL_RE } = require('../utils/mailer'); // NEW
const { checkRazorpayKeys, getKeyState } = require('../utils/razorpayCheck'); // NEW
const { STATUS_ORDER, STATUS_LABEL, canAdvance } = require('../utils/orderStatus'); // NEW
const { buildAnalytics, periodStart } = require('../utils/analytics');
const Promo = require('../models/Promo');
const Firm = require('../models/Firm');
const { normalizeCode, computeDiscount } = require('../utils/promo');
const { computeEta } = require('../utils/eta');
const { canCancel, cleanReason } = require('../utils/cancel');

// NEW: lazy init so the server still boots if env vars are missing (dotenv loads after requires in index.js)
const getRazorpay = () => new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET
});

// NEW: Product.price is a String in the DB and may be saved like "₹80", "80/-", "1,200" or "Rs. 99.50".
// Strip everything except digits and '.', then parse -> avoids NaN reaching Razorpay.
const parsePrice = (raw) => {
    const n = parseFloat(String(raw ?? '').replace(/[^0-9.]/g, ''));
    return Number.isFinite(n) ? n : NaN;
};

// NEW: turn Razorpay's payment object into a short readable string
const describePayment = (pay) => {
    switch (pay.method) {
        case 'upi': return `UPI${pay.vpa ? ': ' + pay.vpa : ''}`;
        case 'card': {
            const c = pay.card || {};
            return `${c.network || ''} ${c.type || ''} card${c.last4 ? ' ending ' + c.last4 : ''}`.replace(/\s+/g, ' ').trim();
        }
        case 'netbanking': return `Netbanking${pay.bank ? ': ' + pay.bank : ''}`;
        case 'wallet': return `Wallet${pay.wallet ? ': ' + pay.wallet : ''}`;
        default: return pay.method || 'Online';
    }
};

// NEW: a receipt/summary is only released for a PAID order and only with its payment id (not guessable from the order id alone)
const findPaidOrder = async (orderId, pid) => {
    if (!/^[a-f0-9]{24}$/i.test(String(orderId || '')) || !pid) {
        console.log(`[receipt] rejected: bad id or missing pid (id=${orderId})`);
        return null;
    }
    const order = await Order.findById(orderId).populate('firm', 'firmName area prepMinutes');
    if (!order) { console.log(`[receipt] order ${orderId} not found`); return null; }
    if (order.status !== 'paid') { console.log(`[receipt] order ${orderId} status=${order.status}`); return null; }
    if (order.razorpayPaymentId !== pid) { console.log(`[receipt] order ${orderId} pid mismatch`); return null; }
    return order;
};

// GET /payment/order/:orderId?pid=pay_xxx  -> JSON summary shown after payment
const getOrderSummary = async (req, res) => {
    try {
        const order = await findPaidOrder(req.params.orderId, req.query.pid);
        if (!order) return res.status(404).json({ error: "Order not found" });
        res.status(200).json({
            orderId: order._id,
            restaurant: order.firm?.firmName,
            items: order.items,
            amount: order.amount / 100,
            paymentId: order.razorpayPaymentId,
            paymentMethod: order.paymentMethod,
            paymentDetail: order.paymentDetail,
            paidAt: order.paidAt,
            note: order.note || '',
            discount: order.promo?.discount ? order.promo.discount / 100 : 0,
            promoCode: order.promo?.code || '',
            deliveryStatus: order.deliveryStatus,       // NEW
            statusLabel: STATUS_LABEL[order.deliveryStatus], // NEW
            statusHistory: order.statusHistory,          // NEW
            ...cancelInfo(order),
            ...etaFor(order)
        });
    } catch (error) {
        console.error("❌ getOrderSummary error:", error);
        res.status(500).json({ error: "Could not load order" });
    }
};

// What the customer app needs to know about cancellation
const cancelInfo = (order) => ({
    cancelled: !!order.cancelledAt,
    cancelledBy: order.cancelledBy || null,
    refund: order.refund && order.refund.status ? { status: order.refund.status, amount: (order.refund.amount || 0) / 100 } : null,
    canCancel: canCancel(order, 'customer')
});

// { etaAt, late } for an order (etaAt is null once delivered)
const etaFor = (order) => computeEta({
    paidAt: order.paidAt, prepMinutes: order.firm?.prepMinutes, status: order.deliveryStatus, statusHistory: order.statusHistory
});

// GET /payment/receipt/:orderId?pid=pay_xxx  -> PDF download
const downloadReceipt = async (req, res) => {
    try {
        const order = await findPaidOrder(req.params.orderId, req.query.pid);
        if (!order) return res.status(404).json({ error: "Receipt not found" });
        // UPDATED: build the whole PDF in memory and send it with a Content-Length (more reliable than streaming through proxies)
        const doc = buildReceiptPdf(order);
        const chunks = [];
        doc.on('data', (c) => chunks.push(c));
        doc.on('end', () => {
            const pdf = Buffer.concat(chunks);
            const disposition = req.query.inline === '1' ? 'inline' : 'attachment';
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Length', pdf.length);
            res.setHeader('Content-Disposition', `${disposition}; filename="Yummy-Receipt-${order._id.toString().slice(-8).toUpperCase()}.pdf"`);
            res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
            res.end(pdf);
            console.log(`[receipt] sent ${pdf.length} bytes for order ${order._id}`);
        });
        doc.on('error', (e) => {
            console.error("❌ receipt pdf stream error:", e);
            if (!res.headersSent) res.status(500).json({ error: "Could not generate receipt" });
        });
        doc.end();
    } catch (error) {
        console.error("❌ downloadReceipt error:", error);
        if (!res.headersSent) res.status(500).json({ error: "Could not generate receipt" });
    }
};

// POST /payment/send-receipt  body: { orderId, pid, email }  -> (re)send the receipt PDF by email
const sendReceipt = async (req, res) => {
    try {
        const { orderId, pid, email } = req.body || {};
        const to = String(email || '').trim();
        if (!EMAIL_RE.test(to)) return res.status(400).json({ error: "Please enter a valid email address" });
        const order = await findPaidOrder(orderId, pid);
        if (!order) return res.status(404).json({ error: "Order not found" });
        if ((order.emailCount || 0) >= 5) {
            return res.status(429).json({ error: "Email limit reached for this order. Please download the PDF instead." });
        }
        const r = await sendReceiptEmail(order, to);
        if (!r.ok) {
            order.emailStatus = `failed: ${r.error}`;
            await order.save();
            return res.status(502).json({ error: r.error });
        }
        order.emailStatus = 'sent';
        order.emailSentTo = to;
        order.emailCount = (order.emailCount || 0) + 1;
        await order.save();
        res.status(200).json({ message: "Receipt emailed", emailTo: to });
    } catch (error) {
        console.error("❌ sendReceipt error:", error);
        res.status(500).json({ error: "Could not send email" });
    }
};

// GET /payment/vendor-orders  (vendor login required) -> paid orders of this vendor's firms
const getVendorOrders = async (req, res) => {
    try {
        const vendor = await Vendor.findById(req.vendorId);
        if (!vendor) return res.status(404).json({ error: "Vendor not found" });
        const orders = await Order.find({ firm: { $in: vendor.firm }, status: 'paid' })
            .populate('firm', 'firmName')
            .sort({ paidAt: -1, createdAt: -1 })
            .limit(200);
        res.status(200).json({ orders });
    } catch (error) {
        console.error("❌ getVendorOrders error:", error);
        res.status(500).json({ error: "Could not load orders" });
    }
};

// GET /payment/vendor-analytics?days=7|30|90  (vendor login required)
// Revenue per day, totals and best-selling items over paid orders of this vendor's restaurants.
const getVendorAnalytics = async (req, res) => {
    try {
        const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
        const vendor = await Vendor.findById(req.vendorId);
        if (!vendor) return res.status(404).json({ error: "Vendor not found" });
        const orders = await Order.find({
            firm: { $in: vendor.firm },
            status: 'paid',
            cancelledAt: null,
            paidAt: { $gte: periodStart(days) }
        }).select('paidAt createdAt amount items deliveryStatus').limit(10000).lean();
        res.status(200).json(buildAnalytics(orders, days));
    } catch (error) {
        console.error("❌ getVendorAnalytics error:", error);
        res.status(500).json({ error: "Could not load analytics" });
    }
};

// GET /payment/track/:orderId?pid=pay_xxx -> lightweight polling endpoint for the customer-facing tracker
const trackOrder = async (req, res) => {
    try {
        const order = await findPaidOrder(req.params.orderId, req.query.pid);
        if (!order) return res.status(404).json({ error: "Order not found" });
        res.status(200).json({
            deliveryStatus: order.deliveryStatus,
            statusLabel: STATUS_LABEL[order.deliveryStatus],
            steps: STATUS_ORDER.map((s) => ({ status: s, label: STATUS_LABEL[s] })),
            statusHistory: order.statusHistory,
            ...cancelInfo(order),
            ...etaFor(order)
        });
    } catch (error) {
        console.error("❌ trackOrder error:", error);
        res.status(500).json({ error: "Could not load status" });
    }
};

// PATCH /payment/order-status/:orderId  (vendor auth)  body: { status }
const updateOrderStatus = async (req, res) => {
    try {
        const { status } = req.body || {};
        if (!STATUS_ORDER.includes(status)) {
            return res.status(400).json({ error: "Invalid status" });
        }
        const vendor = await Vendor.findById(req.vendorId);
        if (!vendor) return res.status(404).json({ error: "Vendor not found" });

        const order = await Order.findById(req.params.orderId);
        if (!order || order.status !== 'paid') return res.status(404).json({ error: "Order not found" });
        if (!vendor.firm.some((f) => f.toString() === order.firm.toString())) {
            return res.status(403).json({ error: "This order does not belong to your restaurant" });
        }
        if (order.cancelledAt) return res.status(400).json({ error: "This order was cancelled" });
        if (!canAdvance(order.deliveryStatus, status)) {
            return res.status(400).json({ error: `Cannot move status backward from "${order.deliveryStatus}" to "${status}"` });
        }
        if (status !== order.deliveryStatus) {
            order.deliveryStatus = status;
            order.statusHistory.push({ status });
            await order.save();
        }
        res.status(200).json({ deliveryStatus: order.deliveryStatus });
    } catch (error) {
        console.error("❌ updateOrderStatus error:", error);
        res.status(500).json({ error: "Could not update status" });
    }
};

// Refund the full amount of a paid order through Razorpay (test mode only unless live payments were deliberately allowed).
// Never throws: the outcome is stored on the order so a failed refund can be retried.
const refundOrder = async (order) => {
    if (order.refund && order.refund.id) return order.refund; // already refunded - never refund twice
    if (livePaymentsBlocked()) {
        order.refund = { amount: order.amount, status: 'failed', error: 'Payments are in test mode only; refund not sent' };
        return order.refund;
    }
    try {
        const r = await getRazorpay().payments.refund(order.razorpayPaymentId, {
            amount: order.amount,
            speed: 'normal',
            notes: { reason: 'Order cancelled', orderId: String(order._id) }
        });
        order.refund = { id: r.id, amount: r.amount ?? order.amount, status: r.status || 'processed' };
    } catch (err) {
        const msg = String(err?.error?.description || err?.message || 'Refund failed').slice(0, 200);
        console.error('❌ refund error:', msg);
        order.refund = { amount: order.amount, status: 'failed', error: msg };
    }
    return order.refund;
};

// Shared by the customer and vendor routes. `by` is 'customer' | 'vendor'.
// The order is claimed with one atomic update (still in a cancellable state, not yet cancelled), so a status change
// or a double tap cannot slip in between the check and the cancel.
const cancelOrder = async (order, by, reason) => {
    const claimed = await Order.findOneAndUpdate(
        { _id: order._id, status: 'paid', cancelledAt: null, deliveryStatus: { $in: require('../utils/cancel').CANCEL_WINDOW[by] } },
        { $set: { cancelledAt: new Date(), cancelledBy: by, cancelReason: cleanReason(reason) } },
        { new: true }
    );
    if (!claimed) return null;
    await refundOrder(claimed);
    await claimed.save();
    return claimed;
};

// POST /payment/cancel/:orderId  body: { pid, reason }   (customer; proved by the payment id, like receipts)
const customerCancel = async (req, res) => {
    try {
        const order = await findPaidOrder(req.params.orderId, (req.body || {}).pid);
        if (!order) return res.status(404).json({ error: "Order not found" });
        if (order.cancelledAt) return res.status(200).json({ ...cancelInfo(order), message: "Already cancelled" });
        if (!canCancel(order, 'customer')) {
            return res.status(400).json({ error: "The restaurant has already started on this order, so it can no longer be cancelled here." });
        }
        const done = await cancelOrder(order, 'customer', (req.body || {}).reason);
        if (!done) return res.status(409).json({ error: "The order just moved on and can no longer be cancelled." });
        res.status(200).json(cancelInfo(done));
    } catch (error) {
        console.error("❌ customerCancel error:", error);
        res.status(500).json({ error: "Could not cancel the order" });
    }
};

// POST /payment/vendor-cancel/:orderId  (vendor auth)  body: { reason }
// Also retries a refund that failed earlier.
const vendorCancel = async (req, res) => {
    try {
        const vendor = await Vendor.findById(req.vendorId);
        if (!vendor) return res.status(404).json({ error: "Vendor not found" });
        if (!/^[a-f0-9]{24}$/i.test(req.params.orderId)) return res.status(404).json({ error: "Order not found" });
        const order = await Order.findById(req.params.orderId);
        if (!order || order.status !== 'paid') return res.status(404).json({ error: "Order not found" });
        if (!vendor.firm.some((f) => f.toString() === order.firm.toString())) {
            return res.status(403).json({ error: "This order does not belong to your restaurant" });
        }
        if (order.cancelledAt) {
            if (order.refund && order.refund.status === 'failed') { // retry a failed refund
                order.refund = undefined;
                await refundOrder(order);
                await order.save();
            }
            return res.status(200).json({ cancelled: true, refund: order.refund || null });
        }
        if (!canCancel(order, 'vendor')) {
            return res.status(400).json({ error: "This order is already out for delivery or delivered, so it can't be cancelled." });
        }
        const done = await cancelOrder(order, 'vendor', (req.body || {}).reason);
        if (!done) return res.status(409).json({ error: "The order just moved on and can no longer be cancelled." });
        res.status(200).json({ cancelled: true, refund: done.refund || null });
    } catch (error) {
        console.error("❌ vendorCancel error:", error);
        res.status(500).json({ error: "Could not cancel the order" });
    }
};

// POST /payment/create-order
// body: { firmId, items: [{ productId, qty }], customer: { name, phone, address } }
// Test-mode guard: this app only takes Razorpay TEST payments unless ALLOW_LIVE_PAYMENTS=true is set on purpose.
const isTestKey = () => String(process.env.RAZORPAY_KEY_ID || '').startsWith('rzp_test_');
const livePaymentsBlocked = () => !isTestKey() && process.env.ALLOW_LIVE_PAYMENTS !== 'true';

// GET /payment/config -> lets the frontends show test-payment help (no secrets)
const getPaymentConfig = (req, res) => {
    res.status(200).json({ testMode: isTestKey(), blocked: livePaymentsBlocked(), keys: getKeyState().status }); // keys: ok | invalid | missing | error | unknown
};

const createOrder = async (req, res) => {
    try {
        if (livePaymentsBlocked()) {
            return res.status(503).json({ error: "Payments are in test mode only. The server needs Razorpay TEST keys (rzp_test_...)." });
        }
        const { firmId, items, customer } = req.body;
        const note = String(req.body.note || '').trim().slice(0, 200);

        if (!firmId || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: "firmId and items are required" });
        }
        if (!customer?.name || !customer?.phone || !customer?.address) {
            return res.status(400).json({ error: "Customer name, phone and address are required" });
        }

        // NEW: email is optional here (older cached frontends don't send it) but must be valid if present
        const email = String(customer.email || '').trim();
        if (email && !EMAIL_RE.test(email)) {
            return res.status(400).json({ error: "Please enter a valid email address" });
        }

        // A closed restaurant can't take new orders
        const firmDoc = await Firm.findById(firmId).select('isOpen firmName');
        if (firmDoc && firmDoc.isOpen === false) {
            return res.status(400).json({ error: `${firmDoc.firmName} is closed right now. Please try again later.` });
        }

        // Price is calculated on the server from DB values so the client can't tamper with it
        const products = await Product.find({ _id: { $in: items.map(i => i.productId) } });
        const orderItems = [];
        let totalRupees = 0;

        for (const it of items) {
            const qty = parseInt(it.qty, 10);
            const product = products.find(p => p._id.toString() === it.productId);
            if (!product || !(qty > 0)) {
                return res.status(400).json({ error: "Invalid item in cart" });
            }
            if (product.inStock === false) {
                return res.status(400).json({ error: `${product.productName} is currently out of stock. Please remove it from your cart.` });
            }
            if (!product.firm.some(f => f.toString() === firmId)) {
                return res.status(400).json({ error: `${product.productName} does not belong to this restaurant` });
            }
            const price = parsePrice(product.price); // UPDATED: was Number(product.price) -> NaN for "₹80"
            if (!(price > 0)) {
                return res.status(400).json({ error: `Invalid price for ${product.productName}` });
            }
            totalRupees += price * qty;
            orderItems.push({ product: product._id, productName: product.productName, price, qty });
        }

        // Promo code (optional). The discount is always recomputed here from DB values, never trusted from the client.
        let discountRupees = 0;
        let promoCode = '';
        const wantedCode = normalizeCode(req.body.promoCode);
        if (wantedCode) {
            const promo = await Promo.findOne({ firm: firmId, code: wantedCode });
            const r = computeDiscount(promo, totalRupees);
            if (!r.ok) return res.status(400).json({ error: r.error });
            discountRupees = r.discount;
            promoCode = wantedCode;
        }

        const amount = Math.round((totalRupees - discountRupees) * 100); // paise
        // UPDATED: Razorpay needs an integer amount >= 100 paise (₹1)
        if (!Number.isInteger(amount) || amount < 100) {
            return res.status(400).json({ error: "Invalid order amount" });
        }
        // NEW: Razorpay's default per-order limit is ₹5,00,000 -> friendly message instead of a 500
        if (amount > 50000000) {
            return res.status(400).json({ error: "Order total is too high (max ₹5,00,000). Please reduce items or check the product prices." });
        }

        const dbOrder = await Order.create({
            firm: firmId, items: orderItems, amount, customer: { ...customer, email },
            ...(note ? { note } : {}),
            ...(promoCode ? { promo: { code: promoCode, discount: Math.round(discountRupees * 100) } } : {})
        });

        const rzpOrder = await getRazorpay().orders.create({
            amount,
            currency: 'INR',
            receipt: dbOrder._id.toString()
        });

        dbOrder.razorpayOrderId = rzpOrder.id;
        await dbOrder.save();

        res.status(200).json({
            orderId: rzpOrder.id,
            amount: rzpOrder.amount,
            currency: rzpOrder.currency,
            keyId: process.env.RAZORPAY_KEY_ID, // public key id, safe to send
            dbOrderId: dbOrder._id
        });
    } catch (error) {
        console.error("❌ createOrder error:", error);
        // NEW: pass Razorpay's own reason (e.g. "Amount exceeds maximum amount allowed.") to the client
        const rzpMsg = error?.error?.description;
        // NEW: Razorpay refusing OUR keys is a server setup problem, not something the customer did - say so clearly and re-check
        if (error?.statusCode === 401 || /authentication failed/i.test(rzpMsg || '')) {
            console.error('[razorpay] AUTH FAILED while creating an order: RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET on the server are not accepted by Razorpay');
            checkRazorpayKeys();
            return res.status(503).json({ error: "Payments are temporarily unavailable (the payment keys on the server are not accepted by Razorpay). Please try again later." });
        }
        if (rzpMsg) {
            return res.status(400).json({ error: rzpMsg });
        }
        res.status(500).json({ error: "Could not create payment order" });
    }
};

// POST /payment/verify
// body: { razorpay_order_id, razorpay_payment_id, razorpay_signature }
const verifyPayment = async (req, res) => {
    try {
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
            return res.status(400).json({ error: "Missing payment fields" });
        }

        const expected = crypto
            .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
            .update(`${razorpay_order_id}|${razorpay_payment_id}`)
            .digest('hex');

        const a = Buffer.from(expected);
        const b = Buffer.from(razorpay_signature);
        const valid = a.length === b.length && crypto.timingSafeEqual(a, b);

        const order = await Order.findOne({ razorpayOrderId: razorpay_order_id });
        if (!order) {
            return res.status(404).json({ error: "Order not found" });
        }

        if (!valid) {
            // SECURITY: only an order that was never paid may be marked failed. Before this, anyone who knew an
            // order id could send a bogus signature and flip a PAID order to "failed".
            if (order.status === 'created') {
                order.status = 'failed';
                await order.save();
            }
            return res.status(400).json({ error: "Payment verification failed" });
        }

        // Idempotent: a repeated verify (double tap, retry after a flaky network, replayed request) must not rewrite the
        // paid time, re-run side effects or send the receipt email again.
        if (order.status === 'paid') {
            return res.status(200).json({
                message: "Payment verified",
                orderId: order._id,
                paymentId: order.razorpayPaymentId,
                emailSent: order.emailStatus === 'sent',
                emailTo: order.emailSentTo || order.customer?.email || '',
                emailError: ''
            });
        }

        const firstPaid = order.status !== 'paid';
        order.status = 'paid';
        order.razorpayPaymentId = razorpay_payment_id;
        order.paidAt = new Date();

        // NEW: fetch how the customer paid (UPI / card / netbanking) for the receipt.
        // Best effort - a failure here must never fail a payment that is already verified.
        try {
            const pay = await getRazorpay().payments.fetch(razorpay_payment_id);
            order.paymentMethod = pay.method;
            order.paymentDetail = describePayment(pay);
        } catch (e) {
            console.error("⚠️ could not fetch payment details:", e?.error?.description || e.message);
        }
        await order.save();

        // Count the promo use once, on the first successful verification only (best effort, never fails a paid order)
        if (firstPaid && order.promo?.code) {
            Promo.updateOne({ firm: order.firm, code: order.promo.code }, { $inc: { usedCount: 1 } }).catch((e) => console.error('promo count error:', e.message));
        }

        // NEW: email the receipt PDF. Best effort - the payment is already verified, so this must never fail the request.
        let emailSent = false, emailError = '';
        const to = order.customer?.email;
        if (to) {
            try {
                await order.populate('firm', 'firmName area');
                const r = await sendReceiptEmail(order, to);
                emailSent = r.ok;
                emailError = r.ok ? '' : r.error;
                order.emailStatus = r.ok ? 'sent' : `failed: ${r.error}`;
                if (r.ok) { order.emailSentTo = to; order.emailCount = (order.emailCount || 0) + 1; }
                await order.save();
            } catch (e) {
                console.error("⚠️ receipt email step failed:", e.message);
                emailError = 'Could not send email';
            }
        }

        res.status(200).json({ message: "Payment verified", orderId: order._id, paymentId: razorpay_payment_id, emailSent, emailTo: to || '', emailError });
    } catch (error) {
        console.error("❌ verifyPayment error:", error);
        res.status(500).json({ error: "Verification error" });
    }
};

// POST /payment/report-failure  body: { razorpay_order_id, error: { code, description, reason, step, source } }
// NEW: the app/site reports Razorpay's failure reason so it shows up in the server logs (the payment itself never reaches /verify when it fails).
const reportFailure = async (req, res) => {
    try {
        const { razorpay_order_id, error } = req.body || {};
        const clip = (v) => String(v ?? '').slice(0, 200);
        const e = error && typeof error === 'object' ? error : {};
        console.log(`[payment-failed] order=${clip(razorpay_order_id)} code=${clip(e.code)} reason=${clip(e.reason)} step=${clip(e.step)} source=${clip(e.source)} desc=${clip(e.description)}`);
        if (typeof razorpay_order_id === 'string' && razorpay_order_id) {
            // only an order that has not been paid can be marked failed
            await Order.updateOne({ razorpayOrderId: razorpay_order_id, status: 'created' }, { $set: { status: 'failed' } });
        }
        res.status(200).json({ ok: true });
    } catch (err) {
        console.error("❌ reportFailure error:", err);
        res.status(200).json({ ok: false });
    }
};

module.exports = { reportFailure, getPaymentConfig, isTestKey, livePaymentsBlocked, createOrder, verifyPayment, getOrderSummary, downloadReceipt, getVendorOrders, getVendorAnalytics, sendReceipt, trackOrder, updateOrderStatus, customerCancel, vendorCancel };
