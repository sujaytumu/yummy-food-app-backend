// Who may cancel a paid order, and when.
// Customers can cancel only while the kitchen has not started (status "placed").
// Vendors can also cancel once cooking has started ("preparing"), but not after the rider has left.
const CANCEL_WINDOW = {
    customer: ['placed'],
    vendor: ['placed', 'preparing']
};

const canCancel = (order, by) => {
    if (!order || order.cancelledAt) return false;
    return (CANCEL_WINDOW[by] || []).includes(order.deliveryStatus);
};

// Reason text is optional and kept short.
const cleanReason = (r) => String(r == null ? '' : r).replace(/\s+/g, ' ').trim().slice(0, 120);

module.exports = { CANCEL_WINDOW, canCancel, cleanReason };
