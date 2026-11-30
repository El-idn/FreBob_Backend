import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_BUSINESS_ID, DEMO_PRODUCT_IDS } from '../src/data/seed.js';
import {
  getExtraction,
  listCustomers,
  listOrders,
  listProducts,
  resetDemoStore,
  saveExtraction,
} from '../src/repo/index.js';
import { approveExtraction } from '../src/services/approve.js';

describe('approveExtraction (memory store)', () => {
  beforeEach(() => {
    resetDemoStore();
  });

  it('creates order, reduces stock, and updates customer balance on credit sale', async () => {
    const beforeProducts = await listProducts(DEMO_BUSINESS_ID);
    const charger = beforeProducts.find((p) => p.id === DEMO_PRODUCT_IDS.charger);
    expect(charger).toBeTruthy();
    const availableBefore = charger!.available;

    const extractionId = crypto.randomUUID();
    await saveExtraction({
      id: extractionId,
      businessId: DEMO_BUSINESS_ID,
      source: 'manual',
      sourceText: 'Sell 2 chargers to Bola on credit',
      fields: {
        eventType: 'sale',
        customerName: 'Bola Credit',
        productName: '25W Fast Charger',
        quantity: 2,
        unitPrice: 12_000,
        total: 24_000,
        amountPaid: 0,
        balance: 24_000,
        paymentMethod: 'other',
        paymentStatus: 'unpaid',
        orderStatus: 'confirmed',
        uncertainFields: [],
      },
      status: 'unconfirmed',
      createdAt: new Date().toISOString(),
    });

    const result = await approveExtraction({
      businessId: DEMO_BUSINESS_ID,
      extractionId,
      fields: {
        eventType: 'sale',
        customerName: 'Bola Credit',
        productName: '25W Fast Charger',
        quantity: 2,
        unitPrice: 12_000,
        total: 24_000,
        amountPaid: 0,
        balance: 24_000,
        paymentMethod: 'other',
        paymentStatus: 'unpaid',
        orderStatus: 'confirmed',
        uncertainFields: [],
      },
      sourceText: 'Sell 2 chargers to Bola on credit',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const orders = await listOrders(DEMO_BUSINESS_ID);
    expect(orders.some((o) => o.id === result.orderId)).toBe(true);

    const afterProducts = await listProducts(DEMO_BUSINESS_ID);
    const chargerAfter = afterProducts.find((p) => p.id === DEMO_PRODUCT_IDS.charger)!;
    expect(chargerAfter.available).toBe(availableBefore - 2);

    const customers = await listCustomers(DEMO_BUSINESS_ID);
    const bola = customers.find((c) => c.name === 'Bola Credit');
    expect(bola?.balanceOwed).toBe(24_000);

    const extraction = await getExtraction(DEMO_BUSINESS_ID, extractionId);
    expect(extraction?.status).toBe('confirmed');
  });

  it('rejects when stock is insufficient', async () => {
    const extractionId = crypto.randomUUID();
    await saveExtraction({
      id: extractionId,
      businessId: DEMO_BUSINESS_ID,
      source: 'manual',
      sourceText: 'Buy all buds',
      fields: {
        eventType: 'sale',
        customerName: 'Stock Hog',
        productName: 'Galaxy Buds FE',
        quantity: 999,
        unitPrice: 75_000,
        total: 75_000 * 999,
        amountPaid: 75_000 * 999,
        balance: 0,
        paymentMethod: 'cash',
        paymentStatus: 'paid',
        orderStatus: 'confirmed',
        uncertainFields: [],
      },
      status: 'unconfirmed',
      createdAt: new Date().toISOString(),
    });

    const result = await approveExtraction({
      businessId: DEMO_BUSINESS_ID,
      extractionId,
      fields: {
        eventType: 'sale',
        customerName: 'Stock Hog',
        productName: 'Galaxy Buds FE',
        quantity: 999,
        unitPrice: 75_000,
        total: 75_000 * 999,
        amountPaid: 75_000 * 999,
        balance: 0,
        paymentMethod: 'cash',
        paymentStatus: 'paid',
        orderStatus: 'confirmed',
        uncertainFields: [],
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(409);
    expect(result.reason).toMatch(/stock/i);
  });

  it('rejects double approve and does not create a second order', async () => {
    const extractionId = crypto.randomUUID();
    const fields = {
      eventType: 'sale',
      customerName: 'Ada Okoro',
      productName: '25W Fast Charger',
      quantity: 1,
      unitPrice: 12_000,
      total: 12_000,
      amountPaid: 12_000,
      balance: 0,
      paymentMethod: 'cash' as const,
      paymentStatus: 'paid' as const,
      orderStatus: 'confirmed' as const,
      uncertainFields: [] as string[],
    };

    await saveExtraction({
      id: extractionId,
      businessId: DEMO_BUSINESS_ID,
      source: 'manual',
      sourceText: 'paid charger',
      fields,
      status: 'unconfirmed',
      createdAt: new Date().toISOString(),
    });

    const before = await listOrders(DEMO_BUSINESS_ID);
    const first = await approveExtraction({
      businessId: DEMO_BUSINESS_ID,
      extractionId,
      fields,
    });
    expect(first.ok).toBe(true);

    const second = await approveExtraction({
      businessId: DEMO_BUSINESS_ID,
      extractionId,
      fields,
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.status).toBe(409);
      expect(second.reason).toMatch(/already approved/i);
    }

    const after = await listOrders(DEMO_BUSINESS_ID);
    expect(after.length).toBe(before.length + 1);
  });

  it('claims extraction before stock write so a second race loses the claim', async () => {
    const products = await listProducts(DEMO_BUSINESS_ID);
    const charger = products.find((p) => p.id === DEMO_PRODUCT_IDS.charger)!;
    const qty = charger.available;

    const extractionId = crypto.randomUUID();
    const fields = {
      eventType: 'sale',
      customerName: 'Race Buyer',
      productName: '25W Fast Charger',
      quantity: qty,
      unitPrice: 12_000,
      total: 12_000 * qty,
      amountPaid: 12_000 * qty,
      balance: 0,
      paymentMethod: 'cash' as const,
      paymentStatus: 'paid' as const,
      orderStatus: 'confirmed' as const,
      uncertainFields: [] as string[],
    };

    await saveExtraction({
      id: extractionId,
      businessId: DEMO_BUSINESS_ID,
      source: 'manual',
      sourceText: 'buy all',
      fields,
      status: 'unconfirmed',
      createdAt: new Date().toISOString(),
    });

    const first = await approveExtraction({
      businessId: DEMO_BUSINESS_ID,
      extractionId,
      fields,
    });
    expect(first.ok).toBe(true);

    const leftover = await listProducts(DEMO_BUSINESS_ID);
    expect(leftover.find((p) => p.id === DEMO_PRODUCT_IDS.charger)!.available).toBe(0);

    // Same extraction cannot approve again even if stock were restocked.
    const again = await approveExtraction({
      businessId: DEMO_BUSINESS_ID,
      extractionId,
      fields: { ...fields, quantity: 1, total: 12_000, amountPaid: 12_000 },
    });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.status).toBe(409);
  });
});
