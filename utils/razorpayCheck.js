const Razorpay = require('razorpay');

// NEW: verifies the Razorpay keys on the server by making one cheap authenticated call.
// Result is logged at start-up (so it shows in the Render logs) and exposed via GET /payment/config.
// Only the PUBLIC key id is ever logged - never the secret.
let state = { status: 'unknown', detail: '', checkedAt: null };

const checkRazorpayKeys = async () => {
    const id = process.env.RAZORPAY_KEY_ID;
    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!id || !secret) {
        state = { status: 'missing', detail: 'RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set', checkedAt: new Date().toISOString() };
        console.error('[razorpay] keys MISSING: set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in the server environment');
        return state;
    }
    try {
        await new Razorpay({ key_id: id, key_secret: secret }).orders.all({ count: 1 });
        state = { status: 'ok', detail: '', checkedAt: new Date().toISOString() };
        console.log(`[razorpay] keys OK (${id.slice(0, 12)}...)`);
    } catch (e) {
        const detail = e?.error?.description || e?.message || 'unknown error';
        state = { status: e?.statusCode === 401 ? 'invalid' : 'error', detail, checkedAt: new Date().toISOString() };
        console.error(`[razorpay] keys check FAILED for ${id.slice(0, 12)}...: ${detail} (HTTP ${e?.statusCode ?? '?'})` +
            (e?.statusCode === 401 ? ' -> the key id/secret is wrong, was regenerated, or is from a different account' : ''));
    }
    return state;
};

const getKeyState = () => state;

module.exports = { checkRazorpayKeys, getKeyState };
