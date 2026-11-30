import type { Order, PaymentMethod, Product, InventoryEvent } from '../types.js';
import {
  PersistApproveConflictError,
  cancelOrderInStore,
  getOrder,
  listProducts,
  updateOrderPayment,
} from '../repo/index.js';

export async function recordPayment(input: {
  businessId: string;
  orderId: string;
  amount: number;
  method?: PaymentMethod;
  /** Client-stable id for idempotent retries. */
  paymentId?: string;
}) {
  const order = await getOrder(input.businessId, input.orderId);
  if (!order) return { ok: false as const, status: 404, reason: 'Order not found' };
  if (order.orderStatus === 'cancelled') {
    return { ok: false as const, status: 409, reason: 'Order is cancelled' };
  }
  if (input.amount <= 0) {
    return { ok: false as const, status: 400, reason: 'Enter a payment amount' };
  }

  const paymentId = input.paymentId?.trim() || crypto.randomUUID();
  const method = input.method ?? 'cash';
  const pay = input.amount;
  const now = new Date().toISOString();

  // Optimistic fields for first apply; replay ignores these and re-reads after persist.
  const amountPaid = order.amountPaid + pay;
  const balance = Math.max(0, order.total - amountPaid);
  const paymentStatus: Order['paymentStatus'] =
    balance <= 0 ? 'paid' : amountPaid > 0 ? 'partially_paid' : 'unpaid';
  const updated: Order = { ...order, amountPaid, balance, paymentStatus };
  const payment = {
    id: paymentId,
    businessId: input.businessId,
    orderId: order.id,
    amount: pay,
    method,
    createdAt: now,
  };

  try {
    await updateOrderPayment({
      businessId: input.businessId,
      order: updated,
      payment,
      customerId: order.customerId,
      balanceDelta: -pay,
      memory: {
        id: crypto.randomUUID(),
        businessId: input.businessId,
        kind: 'payment',
        content: `Recorded ₦${pay.toLocaleString('en-NG')} (${payment.method}) on order ${order.id}.`,
        trustLevel: 'confirmed',
        orderId: order.id,
        createdAt: now,
      },
    });
  } catch (err) {
    if (err instanceof PersistApproveConflictError) {
      return { ok: false as const, status: err.status, reason: err.message };
    }
    throw err;
  }

  const fresh = (await getOrder(input.businessId, input.orderId)) ?? updated;
  return { ok: true as const, order: fresh, payment };
}

export async function cancelOrder(input: { businessId: string; orderId: string }) {
  const order = await getOrder(input.businessId, input.orderId);
  if (!order) return { ok: false as const, status: 404, reason: 'Order not found' };
  if (order.orderStatus === 'cancelled') {
    return { ok: false as const, status: 409, reason: 'Already cancelled' };
  }

  const now = new Date().toISOString();
  const previousStatus = order.orderStatus;
  const products = await listProducts(input.businessId);
  const productUpdates: Product[] = [];
  const inventoryEvents: InventoryEvent[] = [];

  if (previousStatus === 'reserved' || previousStatus === 'confirmed' || previousStatus === 'fulfilled') {
    for (const item of order.items) {
      const product = products.find(
        (p) =>
          (item.productId && p.id === item.productId) ||
          (p.name.toLowerCase() === item.productName.toLowerCase() &&
            (!item.variant || p.variant === item.variant)),
      );
      if (!product) continue;

      const next = { ...product };
      if (previousStatus === 'reserved') {
        next.available += item.quantity;
        next.reserved = Math.max(0, next.reserved - item.quantity);
        inventoryEvents.push({
          id: crypto.randomUUID(),
          businessId: input.businessId,
          productId: product.id,
          productName: product.name,
          eventType: 'release',
          quantity: item.quantity,
          orderId: order.id,
          createdAt: now,
        });
      } else {
        next.available += item.quantity;
        inventoryEvents.push({
          id: crypto.randomUUID(),
          businessId: input.businessId,
          productId: product.id,
          productName: product.name,
          eventType: 'restock',
          quantity: item.quantity,
          orderId: order.id,
          createdAt: now,
        });
      }
      productUpdates.push(next);
      const idx = products.findIndex((p) => p.id === product.id);
      if (idx >= 0) products[idx] = next;
    }
  }

  const updated = { ...order, orderStatus: 'cancelled' as const };
  try {
    await cancelOrderInStore({
      order: updated,
      customerId: order.customerId,
      releasedBalance: order.balance,
      productUpdates,
      inventoryEvents,
      previousStatus,
      memory: {
        id: crypto.randomUUID(),
        businessId: input.businessId,
        kind: 'cancellation',
        content: `Order cancelled (${previousStatus}). Balance ₦${order.balance.toLocaleString('en-NG')} released; stock adjusted.`,
        trustLevel: 'confirmed',
        orderId: order.id,
        createdAt: now,
      },
    });
  } catch (err) {
    if (err instanceof PersistApproveConflictError) {
      return { ok: false as const, status: err.status, reason: err.message };
    }
    throw err;
  }
  return { ok: true as const, order: updated };
}
