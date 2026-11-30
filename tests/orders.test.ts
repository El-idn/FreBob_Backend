import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_BUSINESS_ID, DEMO_PRODUCT_IDS } from '../src/data/seed.js';
import {
  listCustomers,
  listCustomersBefore,
  listInventoryEvents,
  listOrders,
  listOrdersBefore,
  listPayments,
  listPaymentsBefore,
  listProducts,
  resetDemoStore,
  saveExtraction,
  updateProductStock,
} from '../src/repo/index.js';
import { approveExtraction } from '../src/services/approve.js';
import { cancelOrder, recordPayment } from '../src/services/orders.js';

async function approveCreditSale(qty = 2) {
  const extractionId = crypto.randomUUID();
  const fields = {
    eventType: 'sale',
    customerName: 'Pay Test Customer',
    productName: '25W Fast Charger',
    quantity: qty,
    unitPrice: 12_000,
    total: 12_000 * qty,
    amountPaid: 0,
    balance: 12_000 * qty,
    paymentMethod: 'other' as const,
    paymentStatus: 'unpaid' as const,
    orderStatus: 'confirmed' as const,
    uncertainFields: [] as string[],
  };
  await saveExtraction({
    id: extractionId,
    businessId: DEMO_BUSINESS_ID,
    source: 'manual',
    sourceText: 'credit sale',
    fields,
    status: 'unconfirmed',
    createdAt: new Date().toISOString(),
  });
  const result = await approveExtraction({
    businessId: DEMO_BUSINESS_ID,
    extractionId,
    fields,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('approve failed');
  return result;
}

describe('recordPayment / cancelOrder (memory store)', () => {
  beforeEach(() => {
    resetDemoStore();
  });

  it('records payment and reduces customer balance', async () => {
    const approved = await approveCreditSale(2);
    const customersBefore = await listCustomers(DEMO_BUSINESS_ID);
    const customer = customersBefore.find((c) => c.name === 'Pay Test Customer')!;
    expect(customer.balanceOwed).toBe(24_000);

    const pay = await recordPayment({
      businessId: DEMO_BUSINESS_ID,
      orderId: approved.orderId,
      amount: 10_000,
      method: 'transfer',
    });
    expect(pay.ok).toBe(true);
    if (!pay.ok) return;
    expect(pay.order.amountPaid).toBe(10_000);
    expect(pay.order.balance).toBe(14_000);
    expect(pay.order.paymentStatus).toBe('partially_paid');

    const customersAfter = await listCustomers(DEMO_BUSINESS_ID);
    expect(customersAfter.find((c) => c.id === customer.id)!.balanceOwed).toBe(14_000);
  });

  it('rejects overpay beyond remaining balance', async () => {
    const approved = await approveCreditSale(1);
    const result = await recordPayment({
      businessId: DEMO_BUSINESS_ID,
      orderId: approved.orderId,
      amount: 99_999,
      method: 'cash',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(409);
      expect(result.reason).toMatch(/exceeds/i);
    }
  });

  it('replays the same paymentId without double-charging', async () => {
    const approved = await approveCreditSale(2);
    const paymentId = crypto.randomUUID();
    const first = await recordPayment({
      businessId: DEMO_BUSINESS_ID,
      orderId: approved.orderId,
      amount: 5_000,
      method: 'cash',
      paymentId,
    });
    expect(first.ok).toBe(true);

    const second = await recordPayment({
      businessId: DEMO_BUSINESS_ID,
      orderId: approved.orderId,
      amount: 5_000,
      method: 'cash',
      paymentId,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    const order = (await listOrders(DEMO_BUSINESS_ID)).find((o) => o.id === approved.orderId)!;
    expect(order.amountPaid).toBe(5_000);
    expect(order.balance).toBe(19_000);
  });

  it('cancels order, restores stock, and rejects double cancel', async () => {
    const productsBefore = await listProducts(DEMO_BUSINESS_ID);
    const chargerBefore = productsBefore.find((p) => p.id === DEMO_PRODUCT_IDS.charger)!;
    const availableBefore = chargerBefore.available;

    const approved = await approveCreditSale(2);
    const afterSale = await listProducts(DEMO_BUSINESS_ID);
    expect(afterSale.find((p) => p.id === DEMO_PRODUCT_IDS.charger)!.available).toBe(
      availableBefore - 2,
    );

    const cancelled = await cancelOrder({
      businessId: DEMO_BUSINESS_ID,
      orderId: approved.orderId,
    });
    expect(cancelled.ok).toBe(true);

    const afterCancel = await listProducts(DEMO_BUSINESS_ID);
    expect(afterCancel.find((p) => p.id === DEMO_PRODUCT_IDS.charger)!.available).toBe(
      availableBefore,
    );

    const orders = await listOrders(DEMO_BUSINESS_ID);
    expect(orders.find((o) => o.id === approved.orderId)?.orderStatus).toBe('cancelled');

    const again = await cancelOrder({
      businessId: DEMO_BUSINESS_ID,
      orderId: approved.orderId,
    });
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.status).toBe(409);
      expect(again.reason).toMatch(/cancelled/i);
    }
  });

  it('adjusts product stock and records an inventory event', async () => {
    const before = (await listProducts(DEMO_BUSINESS_ID)).find(
      (p) => p.id === DEMO_PRODUCT_IDS.charger,
    )!;
    const next = await updateProductStock({
      businessId: DEMO_BUSINESS_ID,
      productId: DEMO_PRODUCT_IDS.charger,
      available: before.available + 3,
    });
    expect(next?.available).toBe(before.available + 3);
    const events = await listInventoryEvents(DEMO_BUSINESS_ID, 10);
    expect(events.some((e) => e.productId === DEMO_PRODUCT_IDS.charger && e.quantity === 3)).toBe(
      true,
    );
  });

  it('lists orders before a cursor', async () => {
    const approved = await approveCreditSale(1);
    const page = await listOrders(DEMO_BUSINESS_ID, 200);
    const anchor = page.find((o) => o.id === approved.orderId)!;
    const older = await listOrdersBefore(
      DEMO_BUSINESS_ID,
      { createdAt: anchor.createdAt, id: anchor.id },
      50,
    );
    expect(older.every((o) => o.id !== anchor.id)).toBe(true);
    expect(
      older.every(
        (o) =>
          o.createdAt < anchor.createdAt ||
          (o.createdAt === anchor.createdAt && o.id < anchor.id),
      ),
    ).toBe(true);
  });

  it('lists customers before a cursor', async () => {
    await approveCreditSale(1);
    const page = await listCustomers(DEMO_BUSINESS_ID, undefined, 200);
    expect(page.length).toBeGreaterThan(0);
    const anchor = page[0]!;
    const older = await listCustomersBefore(
      DEMO_BUSINESS_ID,
      { createdAt: anchor.createdAt, id: anchor.id },
      50,
    );
    expect(older.every((c) => c.id !== anchor.id)).toBe(true);
    expect(
      older.every(
        (c) =>
          c.createdAt < anchor.createdAt ||
          (c.createdAt === anchor.createdAt && c.id < anchor.id),
      ),
    ).toBe(true);
  });

  it('lists payments before a cursor', async () => {
    const approved = await approveCreditSale(1);
    await recordPayment({
      businessId: DEMO_BUSINESS_ID,
      orderId: approved.orderId,
      amount: 5_000,
      method: 'transfer',
      paymentId: crypto.randomUUID(),
    });
    const page = await listPayments(DEMO_BUSINESS_ID, 200);
    expect(page.length).toBeGreaterThan(0);
    const anchor = page[0]!;
    const older = await listPaymentsBefore(
      DEMO_BUSINESS_ID,
      { createdAt: anchor.createdAt, id: anchor.id },
      50,
    );
    expect(older.every((p) => p.id !== anchor.id)).toBe(true);
    expect(
      older.every(
        (p) =>
          p.createdAt < anchor.createdAt ||
          (p.createdAt === anchor.createdAt && p.id < anchor.id),
      ),
    ).toBe(true);
  });
});
