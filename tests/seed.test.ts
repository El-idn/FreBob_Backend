import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO_BUSINESS_ID } from '../src/data/seed.js';
import { listMemories, listOrders, resetDemoStore } from '../src/repo/index.js';
import { seedWhatsAppSampleForBusiness } from '../src/services/onboardingSeed.js';
import { getMemoryDb } from '../src/repo/memoryDb.js';

describe('whatsapp onboarding seed (memory)', () => {
  beforeEach(() => {
    resetDemoStore();
    // Clear demo orders so seed can insert its marker path with room for products.
    const db = getMemoryDb();
    db.products = [];
    db.customers = [];
    db.orders = [];
    db.payments = [];
    db.inventoryEvents = [];
    db.memories = [];
    db.conversations = [];
  });

  it('seeds sample data once and no-ops on retry', async () => {
    await seedWhatsAppSampleForBusiness(DEMO_BUSINESS_ID, 'phones');
    const ordersAfterFirst = await listOrders(DEMO_BUSINESS_ID, 200);
    const memoriesAfterFirst = await listMemories(DEMO_BUSINESS_ID);
    expect(ordersAfterFirst.length).toBeGreaterThan(0);
    expect(memoriesAfterFirst.some((m) => m.kind === 'whatsapp_onboarding')).toBe(true);

    await seedWhatsAppSampleForBusiness(DEMO_BUSINESS_ID, 'phones');
    const ordersAfterSecond = await listOrders(DEMO_BUSINESS_ID, 200);
    const memoriesAfterSecond = await listMemories(DEMO_BUSINESS_ID);
    expect(ordersAfterSecond.length).toBe(ordersAfterFirst.length);
    expect(
      memoriesAfterSecond.filter((m) => m.kind === 'whatsapp_onboarding').length,
    ).toBe(1);
  });
});
