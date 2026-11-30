import { getSupabase } from '../supabase.js';
import type {
  AuditLog,
  Business,
  ConversationRecord,
  Customer,
  ExtractionRecord,
  InventoryEvent,
  MemoryNote,
  Order,
  OrderItem,
  Payment,
  Product,
} from '../types.js';
import { normalizeName } from '../lib/normalizeName.js';
import { getMemoryDb, isDemoBusiness, resetMemoryDb, resetMemoryDbForCategory } from './memoryDb.js';
import { DEMO_BUSINESS_ID } from '../data/seed.js';

export type StoreMode = 'memory' | 'supabase';

export function storeMode(): StoreMode {
  return getSupabase() ? 'supabase' : 'memory';
}

export function resetDemoStore(): void {
  resetMemoryDb();
}

export function resetDemoStoreForCategory(category?: string): void {
  resetMemoryDbForCategory(category);
}

export async function getBusiness(businessId: string): Promise<Business | null> {
  if (storeMode() === 'memory') {
    return getMemoryDb().businesses.find((b) => b.id === businessId) ?? null;
  }
  const supabase = getSupabase()!;
  const { data } = await supabase.from('businesses').select('*').eq('id', businessId).maybeSingle();
  if (!data) return null;
  return mapBusiness(data);
}

export async function updateBusiness(
  businessId: string,
  patch: {
    name?: string;
    category?: string;
    location?: string;
    phone?: string | null;
    currency?: string;
    preferredLanguage?: string;
  },
): Promise<Business | null> {
  if (storeMode() === 'memory') {
    const row = getMemoryDb().businesses.find((b) => b.id === businessId);
    if (!row) return null;
    if (patch.name !== undefined) row.name = patch.name;
    if (patch.category !== undefined) row.category = patch.category;
    if (patch.location !== undefined) row.location = patch.location;
    if (patch.phone !== undefined) row.phone = patch.phone ?? undefined;
    if (patch.currency !== undefined) row.currency = patch.currency;
    if (patch.preferredLanguage !== undefined) {
      row.preferredLanguage = patch.preferredLanguage;
    }
    return { ...row };
  }

  const payload: Record<string, unknown> = {};
  if (patch.name !== undefined) payload.name = patch.name;
  if (patch.category !== undefined) payload.category = patch.category;
  if (patch.location !== undefined) payload.location = patch.location;
  if (patch.phone !== undefined) payload.phone = patch.phone;
  if (patch.currency !== undefined) payload.currency = patch.currency;
  if (patch.preferredLanguage !== undefined) {
    payload.preferred_language = patch.preferredLanguage;
  }
  if (!Object.keys(payload).length) {
    return getBusiness(businessId);
  }

  const { data, error } = await getSupabase()!
    .from('businesses')
    .update(payload)
    .eq('id', businessId)
    .select('*')
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? mapBusiness(data) : null;
}

export async function listProducts(
  businessId: string,
  since?: string,
): Promise<Product[]> {
  if (storeMode() === 'memory') {
    return getMemoryDb().products.filter((p) => p.businessId === businessId);
  }
  let query = getSupabase()!
    .from('products')
    .select('*')
    .eq('business_id', businessId)
    .order('name');
  if (since) query = query.gt('updated_at', since);
  const { data } = await query;
  return (data ?? []).map(mapProduct);
}

export async function addProduct(
  input: Omit<Product, 'id'> & { id?: string },
): Promise<Product> {
  const product: Product = {
    id: input.id ?? crypto.randomUUID(),
    businessId: input.businessId,
    name: input.name,
    variant: input.variant,
    unitPrice: input.unitPrice,
    available: input.available,
    reserved: input.reserved ?? 0,
    lowStockThreshold: input.lowStockThreshold ?? 5,
  };
  if (storeMode() === 'memory') {
    getMemoryDb().products.unshift(product);
    return product;
  }
  const { error } = await getSupabase()!.from('products').insert({
    id: product.id,
    business_id: product.businessId,
    name: product.name,
    variant: product.variant ?? null,
    unit_price: product.unitPrice,
    available: product.available,
    reserved: product.reserved,
    low_stock_threshold: product.lowStockThreshold,
  });
  if (error) throw new Error(error.message);
  return product;
}

export async function updateProductStock(input: {
  businessId: string;
  productId: string;
  available: number;
}): Promise<Product | null> {
  const available = Math.max(0, Math.floor(input.available));
  const now = new Date().toISOString();

  if (storeMode() === 'memory') {
    const db = getMemoryDb();
    const existing = db.products.find(
      (p) => p.id === input.productId && p.businessId === input.businessId,
    );
    if (!existing) return null;
    const previous = existing.available;
    const product: Product = { ...existing, available };
    const delta = available - previous;
    db.products = db.products.map((p) => (p.id === product.id ? product : p));
    if (delta !== 0) {
      db.inventoryEvents.unshift({
        id: crypto.randomUUID(),
        businessId: input.businessId,
        productId: product.id,
        productName: product.name,
        eventType: 'restock',
        quantity: Math.abs(delta),
        createdAt: now,
      });
    }
    return product;
  }

  const eventId = crypto.randomUUID();
  const { data, error } = await getSupabase()!.rpc('adjust_product_stock', {
    payload: {
      business_id: input.businessId,
      product_id: input.productId,
      available,
      event_id: eventId,
      created_at: now,
    },
  });
  if (error) throw new Error(error.message);
  const result = data as { ok?: boolean; status?: number; reason?: string } | null;
  if (!result?.ok) {
    if (result?.status === 404) return null;
    throw new PersistApproveConflictError(
      result?.status ?? 500,
      result?.reason ?? 'Stock update failed',
    );
  }

  const { data: row, error: fetchErr } = await getSupabase()!
    .from('products')
    .select('*')
    .eq('id', input.productId)
    .eq('business_id', input.businessId)
    .maybeSingle();
  if (fetchErr) throw new Error(fetchErr.message);
  return row ? mapProduct(row) : null;
}

export const LIST_CUSTOMERS_DEFAULT_LIMIT = 200;

export async function listCustomers(
  businessId: string,
  since?: string,
  limit: number = LIST_CUSTOMERS_DEFAULT_LIMIT,
): Promise<Customer[]> {
  if (storeMode() === 'memory') {
    return getMemoryDb()
      .customers.filter((c) => c.businessId === businessId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
  let query = getSupabase()!
    .from('customers')
    .select('*')
    .eq('business_id', businessId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (since) query = query.gt('updated_at', since);
  const { data } = await query;
  return (data ?? []).map(mapCustomer);
}

export async function listCustomersBefore(
  businessId: string,
  before: { createdAt: string; id: string },
  limit = 50,
): Promise<Customer[]> {
  if (storeMode() === 'memory') {
    return getMemoryDb()
      .customers.filter((c) => c.businessId === businessId)
      .filter(
        (c) =>
          c.createdAt < before.createdAt ||
          (c.createdAt === before.createdAt && c.id < before.id),
      )
      .sort((a, b) => {
        const cmp = b.createdAt.localeCompare(a.createdAt);
        return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
      })
      .slice(0, limit);
  }
  const { data, error } = await getSupabase()!
    .from('customers')
    .select('*')
    .eq('business_id', businessId)
    .or(
      `created_at.lt.${before.createdAt},and(created_at.eq.${before.createdAt},id.lt.${before.id})`,
    )
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []).map(mapCustomer);
}

/** Recent-list default for sync bundle — keeps free-tier payloads bounded. */
export const LIST_ORDERS_DEFAULT_LIMIT = 200;

export async function listOrders(
  businessId: string,
  limit: number = LIST_ORDERS_DEFAULT_LIMIT,
  since?: string,
): Promise<Order[]> {
  if (storeMode() === 'memory') {
    return getMemoryDb()
      .orders.filter((o) => o.businessId === businessId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
  let query = getSupabase()!
    .from('orders')
    .select('*, order_items(*)')
    .eq('business_id', businessId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (since) query = query.gt('updated_at', since);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return (data ?? []).map(mapOrderRow);
}

export async function getOrder(businessId: string, orderId: string): Promise<Order | null> {
  if (storeMode() === 'memory') {
    return (
      getMemoryDb().orders.find((o) => o.id === orderId && o.businessId === businessId) ?? null
    );
  }
  const { data, error } = await getSupabase()!
    .from('orders')
    .select('*, order_items(*)')
    .eq('business_id', businessId)
    .eq('id', orderId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? mapOrderRow(data) : null;
}

/** Older page: orders strictly before (createdAt, id) cursor, newest-first. */
export async function listOrdersBefore(
  businessId: string,
  before: { createdAt: string; id: string },
  limit = 50,
): Promise<Order[]> {
  if (storeMode() === 'memory') {
    return getMemoryDb()
      .orders.filter((o) => o.businessId === businessId)
      .filter(
        (o) =>
          o.createdAt < before.createdAt ||
          (o.createdAt === before.createdAt && o.id < before.id),
      )
      .sort((a, b) => {
        const c = b.createdAt.localeCompare(a.createdAt);
        return c !== 0 ? c : b.id.localeCompare(a.id);
      })
      .slice(0, limit);
  }

  // PostgREST: (created_at, id) < (before.createdAt, before.id)
  const { data, error } = await getSupabase()!
    .from('orders')
    .select('*, order_items(*)')
    .eq('business_id', businessId)
    .or(
      `created_at.lt.${before.createdAt},and(created_at.eq.${before.createdAt},id.lt.${before.id})`,
    )
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []).map(mapOrderRow);
}

export const LIST_MEMORIES_DEFAULT_LIMIT = 200;

export async function listMemories(
  businessId: string,
  limit: number = LIST_MEMORIES_DEFAULT_LIMIT,
  since?: string,
): Promise<MemoryNote[]> {
  if (storeMode() === 'memory') {
    return getMemoryDb()
      .memories.filter((m) => m.businessId === businessId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
  let query = getSupabase()!
    .from('business_memories')
    .select('*')
    .eq('business_id', businessId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (since) query = query.gt('updated_at', since);
  const { data } = await query;
  return (data ?? []).map(mapMemory);
}

export async function saveConversation(record: ConversationRecord): Promise<void> {
  if (storeMode() === 'memory') {
    getMemoryDb().conversations.unshift(record);
    return;
  }
  const { error } = await getSupabase()!.from('conversations').insert({
    id: record.id,
    business_id: record.businessId,
    source_label: record.sourceLabel,
    source_text: record.sourceText,
    created_at: record.createdAt,
  });
  if (error) throw new Error(error.message);
}

export async function listConversations(
  businessId: string,
  limit = 8,
  since?: string,
): Promise<ConversationRecord[]> {
  if (storeMode() === 'memory') {
    return getMemoryDb()
      .conversations.filter((c) => c.businessId === businessId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
  let query = getSupabase()!
    .from('conversations')
    .select('*')
    .eq('business_id', businessId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (since) query = query.gt('updated_at', since);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => ({
    id: row.id as string,
    businessId: row.business_id as string,
    sourceLabel: (row.source_label as string) || 'Approved conversation',
    sourceText: row.source_text as string,
    createdAt: row.created_at as string,
  }));
}

export const LIST_PAYMENTS_DEFAULT_LIMIT = 200;

export async function listPayments(
  businessId: string,
  limit: number = LIST_PAYMENTS_DEFAULT_LIMIT,
  since?: string,
): Promise<Payment[]> {
  if (storeMode() === 'memory') {
    return getMemoryDb()
      .payments.filter((p) => p.businessId === businessId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
  let query = getSupabase()!
    .from('payments')
    .select('*')
    .eq('business_id', businessId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (since) query = query.gt('updated_at', since);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return (data ?? []).map(mapPayment);
}

export async function listPaymentsBefore(
  businessId: string,
  before: { createdAt: string; id: string },
  limit = 50,
): Promise<Payment[]> {
  if (storeMode() === 'memory') {
    return getMemoryDb()
      .payments.filter((p) => p.businessId === businessId)
      .filter(
        (p) =>
          p.createdAt < before.createdAt ||
          (p.createdAt === before.createdAt && p.id < before.id),
      )
      .sort((a, b) => {
        const cmp = b.createdAt.localeCompare(a.createdAt);
        return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
      })
      .slice(0, limit);
  }
  const { data, error } = await getSupabase()!
    .from('payments')
    .select('*')
    .eq('business_id', businessId)
    .or(
      `created_at.lt.${before.createdAt},and(created_at.eq.${before.createdAt},id.lt.${before.id})`,
    )
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []).map(mapPayment);
}

export async function listInventoryEvents(
  businessId: string,
  limit = 40,
  since?: string,
): Promise<InventoryEvent[]> {
  if (storeMode() === 'memory') {
    return getMemoryDb()
      .inventoryEvents.filter((e) => e.businessId === businessId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
  let query = getSupabase()!
    .from('inventory_events')
    .select('*')
    .eq('business_id', businessId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (since) query = query.gt('updated_at', since);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return (data ?? []).map(mapInventoryEvent);
}

export async function saveExtraction(record: ExtractionRecord): Promise<void> {
  if (storeMode() === 'memory') {
    getMemoryDb().extractions.unshift(record);
    return;
  }
  const { error } = await getSupabase()!.from('ai_extractions').insert({
    id: record.id,
    business_id: record.businessId,
    source: record.source,
    raw_json: record.fields,
    status: record.status,
  });
  if (error) throw new Error(error.message);
}

export async function getExtraction(
  businessId: string,
  extractionId: string,
): Promise<ExtractionRecord | null> {
  if (storeMode() === 'memory') {
    return (
      getMemoryDb().extractions.find(
        (e) => e.id === extractionId && e.businessId === businessId,
      ) ?? null
    );
  }
  const { data } = await getSupabase()!
    .from('ai_extractions')
    .select('*')
    .eq('id', extractionId)
    .eq('business_id', businessId)
    .maybeSingle();
  if (!data) return null;
  return {
    id: data.id,
    businessId: data.business_id,
    source: data.source,
    sourceText: '',
    fields: (data.corrected_json ?? data.raw_json) as ExtractionRecord['fields'],
    status: data.status,
    createdAt: data.created_at,
    reviewedAt: data.reviewed_at ?? undefined,
  };
}

export async function updateExtractionStatus(
  extractionId: string,
  status: ExtractionRecord['status'],
  correctedFields?: ExtractionRecord['fields'],
  businessId?: string,
): Promise<boolean> {
  if (storeMode() === 'memory') {
    const row = getMemoryDb().extractions.find(
      (e) =>
        e.id === extractionId &&
        (!businessId || e.businessId === businessId),
    );
    if (!row) return false;
    row.status = status;
    row.reviewedAt = new Date().toISOString();
    if (correctedFields) row.fields = correctedFields;
    return true;
  }
  let query = getSupabase()!
    .from('ai_extractions')
    .update({
      status,
      corrected_json: correctedFields ?? null,
      reviewed_at: new Date().toISOString(),
    })
    .eq('id', extractionId);
  if (businessId) query = query.eq('business_id', businessId);
  const { data, error } = await query.select('id');
  if (error) throw new Error(error.message);
  return Boolean(data?.length);
}

export async function findProductMatch(
  businessId: string,
  productName: string,
  variant?: string,
): Promise<Product | null> {
  const products = await listProducts(businessId);
  const lower = productName.toLowerCase();
  return (
    products.find((p) => {
      const nameMatch =
        p.name.toLowerCase() === lower ||
        lower.includes(p.name.toLowerCase()) ||
        p.name.toLowerCase().includes(lower);
      const variantMatch = !variant || !p.variant || p.variant === variant;
      return nameMatch && variantMatch;
    }) ?? null
  );
}

export async function findOrCreateCustomer(
  businessId: string,
  name: string,
  phone?: string,
): Promise<Customer> {
  const displayName = normalizeName(name);
  const customers = await listCustomers(businessId);
  const existing = customers.find(
    (c) => c.name.toLowerCase() === displayName.toLowerCase(),
  );
  if (existing) return existing;

  const customer: Customer = {
    id: crypto.randomUUID(),
    businessId,
    name: displayName || 'Walk-in customer',
    phone,
    balanceOwed: 0,
    createdAt: new Date().toISOString(),
  };

  if (storeMode() === 'memory') {
    getMemoryDb().customers.push(customer);
    return customer;
  }
  const { error } = await getSupabase()!.from('customers').insert({
    id: customer.id,
    business_id: businessId,
    name: customer.name,
    phone: phone ?? null,
    balance_owed: 0,
  });
  if (error) throw new Error(error.message);
  return customer;
}

export class PersistApproveConflictError extends Error {
  status: number;
  constructor(status: number, reason: string) {
    super(reason);
    this.name = 'PersistApproveConflictError';
    this.status = status;
  }
}

export async function persistApprovedOrder(input: {
  order: Order;
  payment?: Payment;
  inventoryEvent?: InventoryEvent;
  memory: MemoryNote;
  audit: AuditLog;
  productUpdate?: Product;
  customerBalanceDelta: number;
  customerId: string;
  /** When set, claim extraction + persist atomically (memory) or via RPC (supabase). */
  extractionId?: string;
  correctedFields?: ExtractionRecord['fields'];
  stockMode?: 'sale' | 'reserve' | null;
  stockQuantity?: number;
}): Promise<void> {
  const {
    order,
    payment,
    inventoryEvent,
    memory,
    audit,
    productUpdate,
    customerBalanceDelta,
    customerId,
    extractionId,
    correctedFields,
    stockMode,
    stockQuantity,
  } = input;

  if (storeMode() === 'memory') {
    const db = getMemoryDb();
    let ext =
      extractionId != null
        ? db.extractions.find(
            (e) => e.id === extractionId && e.businessId === order.businessId,
          )
        : undefined;
    if (extractionId) {
      if (!ext) throw new PersistApproveConflictError(404, 'Extraction not found');
      if (ext.status === 'confirmed') {
        throw new PersistApproveConflictError(409, 'Extraction already approved');
      }
      if (ext.status === 'rejected') {
        throw new PersistApproveConflictError(409, 'Extraction was rejected');
      }
    }

    // Stock gate before claim so a shortfall does not leave a confirmed extraction.
    if (productUpdate && stockMode && (stockQuantity ?? 0) > 0) {
      const current = db.products.find((p) => p.id === productUpdate.id);
      if (!current || current.available < (stockQuantity ?? 0)) {
        throw new PersistApproveConflictError(409, 'Not enough available stock');
      }
    }

    if (ext) {
      ext.status = 'confirmed';
      ext.reviewedAt = new Date().toISOString();
      if (correctedFields) ext.fields = correctedFields;
    }

    if (productUpdate && stockMode && (stockQuantity ?? 0) > 0) {
      const current = db.products.find((p) => p.id === productUpdate.id)!;
      current.available -= stockQuantity!;
      if (stockMode === 'reserve') current.reserved += stockQuantity!;
    } else if (productUpdate) {
      db.products = db.products.map((p) => (p.id === productUpdate.id ? productUpdate : p));
    }

    db.orders.unshift(order);
    if (payment) db.payments.unshift(payment);
    if (inventoryEvent) db.inventoryEvents.unshift(inventoryEvent);
    db.memories.unshift(memory);
    db.auditLogs.unshift(audit);
    db.customers = db.customers.map((c) =>
      c.id === customerId
        ? { ...c, balanceOwed: c.balanceOwed + customerBalanceDelta }
        : c,
    );
    return;
  }

  // Supabase: extraction approve goes through atomic RPC.
  if (extractionId) {
    const item = order.items[0];
    if (!item) throw new Error('Approved order requires at least one line item');

    const payload = {
      business_id: order.businessId,
      extraction_id: extractionId,
      customer_id: customerId,
      customer_name: order.customerName,
      fields: correctedFields ?? null,
      quantity: stockQuantity ?? item.quantity,
      stock_mode: stockMode ?? null,
      product_id: productUpdate?.id ?? item.productId ?? null,
      customer_balance_delta: customerBalanceDelta,
      order: {
        id: order.id,
        customer_name: order.customerName,
        total: order.total,
        amount_paid: order.amountPaid,
        balance: order.balance,
        payment_status: order.paymentStatus,
        order_status: order.orderStatus,
        source: order.source,
        notes: order.notes ?? '',
        created_at: order.createdAt,
      },
      order_item: {
        id: item.id,
        product_id: item.productId ?? '',
        product_name: item.productName,
        variant: item.variant ?? '',
        quantity: item.quantity,
        unit_price: item.unitPrice,
        line_total: item.lineTotal,
      },
      payment: payment
        ? {
            id: payment.id,
            amount: payment.amount,
            method: payment.method,
            created_at: payment.createdAt,
          }
        : null,
      inventory_event: inventoryEvent
        ? {
            id: inventoryEvent.id,
            product_name: inventoryEvent.productName,
            event_type: inventoryEvent.eventType,
            quantity: inventoryEvent.quantity,
            created_at: inventoryEvent.createdAt,
          }
        : null,
      memory: {
        id: memory.id,
        kind: memory.kind,
        title: memory.title ?? '',
        content: memory.content,
        trust_level: memory.trustLevel,
        created_at: memory.createdAt,
      },
      audit: {
        id: audit.id,
        action: audit.action,
        meta: audit.meta ?? null,
        created_at: audit.createdAt,
      },
    };

    const { data, error } = await getSupabase()!.rpc('approve_extraction', { payload });
    if (error) throw new Error(error.message);
    const result = data as { ok?: boolean; status?: number; reason?: string } | null;
    if (!result?.ok) {
      throw new PersistApproveConflictError(
        result?.status ?? 500,
        result?.reason ?? 'Approve failed',
      );
    }
    return;
  }

  // Seed / non-extraction persists: atomic RPC (no extraction claim).
  await persistApprovedOrderViaRpc(input);
}

async function persistApprovedOrderViaRpc(input: {
  order: Order;
  payment?: Payment;
  inventoryEvent?: InventoryEvent;
  memory: MemoryNote;
  audit: AuditLog;
  productUpdate?: Product;
  customerBalanceDelta: number;
  customerId: string;
}): Promise<void> {
  const {
    order,
    payment,
    inventoryEvent,
    memory,
    audit,
    productUpdate,
    customerBalanceDelta,
    customerId,
  } = input;
  const item = order.items[0];
  if (!item) throw new Error('Approved order requires at least one line item');

  const payload = {
    business_id: order.businessId,
    customer_id: customerId,
    customer_balance_delta: customerBalanceDelta,
    order: {
      id: order.id,
      customer_name: order.customerName,
      total: order.total,
      amount_paid: order.amountPaid,
      balance: order.balance,
      payment_status: order.paymentStatus,
      order_status: order.orderStatus,
      source: order.source,
      notes: order.notes ?? '',
      created_at: order.createdAt,
    },
    order_item: {
      id: item.id,
      product_id: item.productId ?? '',
      product_name: item.productName,
      variant: item.variant ?? '',
      quantity: item.quantity,
      unit_price: item.unitPrice,
      line_total: item.lineTotal,
    },
    order_items: order.items.map((i) => ({
      id: i.id,
      product_id: i.productId ?? '',
      product_name: i.productName,
      variant: i.variant ?? '',
      quantity: i.quantity,
      unit_price: i.unitPrice,
      line_total: i.lineTotal,
    })),
    payment: payment
      ? {
          id: payment.id,
          amount: payment.amount,
          method: payment.method,
          created_at: payment.createdAt,
        }
      : null,
    inventory_event: inventoryEvent
      ? {
          id: inventoryEvent.id,
          product_id: inventoryEvent.productId ?? '',
          product_name: inventoryEvent.productName,
          event_type: inventoryEvent.eventType,
          quantity: inventoryEvent.quantity,
          created_at: inventoryEvent.createdAt,
        }
      : null,
    product_update: productUpdate
      ? {
          id: productUpdate.id,
          available: productUpdate.available,
          reserved: productUpdate.reserved,
        }
      : null,
    memory: {
      id: memory.id,
      kind: memory.kind,
      title: memory.title ?? '',
      content: memory.content,
      trust_level: memory.trustLevel,
      created_at: memory.createdAt,
    },
    audit: {
      id: audit.id,
      action: audit.action,
      meta: audit.meta ?? null,
      created_at: audit.createdAt,
    },
  };

  const { data, error } = await getSupabase()!.rpc('persist_approved_order', { payload });
  if (error) throw new Error(error.message);
  const result = data as { ok?: boolean; status?: number; reason?: string } | null;
  if (!result?.ok) {
    throw new Error(result?.reason ?? 'persist_approved_order failed');
  }
}

export async function updateOrderPayment(input: {
  businessId: string;
  order: Order;
  payment: Payment;
  customerId: string;
  balanceDelta: number;
  memory: MemoryNote;
}): Promise<void> {
  if (storeMode() === 'memory') {
    const db = getMemoryDb();
    const existingPay = db.payments.find((p) => p.id === input.payment.id);
    if (existingPay) {
      if (
        existingPay.orderId !== input.payment.orderId ||
        existingPay.amount !== input.payment.amount ||
        existingPay.method !== input.payment.method
      ) {
        throw new PersistApproveConflictError(
          409,
          'Payment id already used with different details',
        );
      }
      // Idempotent replay — money already applied.
      return;
    }
    const current = db.orders.find((o) => o.id === input.order.id);
    if (!current) throw new PersistApproveConflictError(404, 'Order not found');
    if (current.orderStatus === 'cancelled') {
      throw new PersistApproveConflictError(409, 'Order is cancelled');
    }
    if (current.balance <= 0) {
      throw new PersistApproveConflictError(409, 'Order is already paid');
    }
    if (input.payment.amount > current.balance + 1e-9) {
      throw new PersistApproveConflictError(409, 'Payment exceeds remaining balance');
    }
    db.orders = db.orders.map((o) => (o.id === input.order.id ? input.order : o));
    db.payments.unshift(input.payment);
    db.customers = db.customers.map((c) =>
      c.id === input.customerId
        ? { ...c, balanceOwed: Math.max(0, c.balanceOwed + input.balanceDelta) }
        : c,
    );
    db.memories.unshift(input.memory);
    return;
  }

  const { data, error } = await getSupabase()!.rpc('record_payment', {
    payload: {
      business_id: input.businessId,
      order_id: input.order.id,
      payment_id: input.payment.id,
      amount: input.payment.amount,
      method: input.payment.method,
      memory_id: input.memory.id,
      memory_content: input.memory.content,
      created_at: input.payment.createdAt,
    },
  });
  if (error) throw new Error(error.message);
  const result = data as { ok?: boolean; status?: number; reason?: string } | null;
  if (!result?.ok) {
    throw new PersistApproveConflictError(
      result?.status ?? 500,
      result?.reason ?? 'Payment failed',
    );
  }
}

export async function cancelOrderInStore(input: {
  order: Order;
  customerId: string;
  releasedBalance: number;
  memory: MemoryNote;
  productUpdates?: Product[];
  inventoryEvents?: InventoryEvent[];
  previousStatus?: Order['orderStatus'];
}): Promise<void> {
  if (storeMode() === 'memory') {
    const db = getMemoryDb();
    const current = db.orders.find((o) => o.id === input.order.id);
    if (!current) throw new PersistApproveConflictError(404, 'Order not found');
    if (current.orderStatus === 'cancelled') {
      throw new PersistApproveConflictError(409, 'Already cancelled');
    }
    db.orders = db.orders.map((o) => (o.id === input.order.id ? input.order : o));
    db.customers = db.customers.map((c) =>
      c.id === input.customerId
        ? { ...c, balanceOwed: Math.max(0, c.balanceOwed - input.releasedBalance) }
        : c,
    );
    if (input.productUpdates?.length) {
      for (const p of input.productUpdates) {
        db.products = db.products.map((row) => (row.id === p.id ? p : row));
      }
    }
    if (input.inventoryEvents?.length) {
      db.inventoryEvents.unshift(...input.inventoryEvents);
    }
    db.memories.unshift(input.memory);
    return;
  }

  const { data, error } = await getSupabase()!.rpc('cancel_order', {
    payload: {
      business_id: input.order.businessId,
      order_id: input.order.id,
      memory_id: input.memory.id,
      memory_content: input.memory.content,
      created_at: input.memory.createdAt,
      previous_status: input.previousStatus ?? undefined,
    },
  });
  if (error) throw new Error(error.message);
  const result = data as { ok?: boolean; status?: number; reason?: string } | null;
  if (!result?.ok) {
    throw new PersistApproveConflictError(
      result?.status ?? 500,
      result?.reason ?? 'Cancel failed',
    );
  }
}

export async function userBelongsToBusiness(
  authUserId: string,
  businessId: string,
): Promise<boolean> {
  if (storeMode() === 'memory') {
    return isDemoBusiness(businessId);
  }
  const supabase = getSupabase()!;
  const { data: user } = await supabase
    .from('users')
    .select('id')
    .eq('auth_user_id', authUserId)
    .maybeSingle();
  if (!user) return false;
  const { data: member } = await supabase
    .from('business_members')
    .select('id')
    .eq('user_id', user.id)
    .eq('business_id', businessId)
    .maybeSingle();
  return Boolean(member);
}

export type AppUser = {
  id: string;
  authUserId: string;
  name: string;
  email: string;
  preferredLanguage: string;
  phone?: string;
};

export async function bootstrapAppUser(input: {
  authUserId: string;
  email: string;
  name: string;
  preferredLanguage?: string;
}): Promise<AppUser> {
  if (storeMode() === 'memory') {
    throw new Error('User bootstrap requires Supabase');
  }
  const supabase = getSupabase()!;
  const { data: existing } = await supabase
    .from('users')
    .select('*')
    .eq('auth_user_id', input.authUserId)
    .maybeSingle();

  if (existing) {
    const patch: Record<string, unknown> = {};
    const nextName = normalizeName(input.name);
    if (nextName && nextName !== existing.name) patch.name = nextName;
    if (input.email && input.email !== existing.email) patch.email = input.email;
    if (
      input.preferredLanguage &&
      input.preferredLanguage !== existing.preferred_language
    ) {
      patch.preferred_language = input.preferredLanguage;
    }
    if (Object.keys(patch).length) {
      const { data: updated, error } = await supabase
        .from('users')
        .update(patch)
        .eq('id', existing.id)
        .select('*')
        .single();
      if (error) throw new Error(error.message);
      return mapAppUser(updated);
    }
    return mapAppUser(existing);
  }

  const row = {
    auth_user_id: input.authUserId,
    name:
      normalizeName(input.name) ||
      normalizeName(input.email.split('@')[0] ?? '') ||
      'FreBob user',
    email: input.email || null,
    preferred_language: input.preferredLanguage ?? 'en',
  };
  const { data, error } = await supabase.from('users').insert(row).select('*').single();
  if (error) throw new Error(error.message);
  return mapAppUser(data);
}

export async function getAppUserByAuthId(authUserId: string): Promise<AppUser | null> {
  if (storeMode() === 'memory') return null;
  const { data } = await getSupabase()!
    .from('users')
    .select('*')
    .eq('auth_user_id', authUserId)
    .maybeSingle();
  return data ? mapAppUser(data) : null;
}

export async function listBusinessesForAuthUser(authUserId: string): Promise<Business[]> {
  if (storeMode() === 'memory') return [];
  const user = await getAppUserByAuthId(authUserId);
  if (!user) return [];
  const supabase = getSupabase()!;
  const { data: members, error } = await supabase
    .from('business_members')
    .select('business_id')
    .eq('user_id', user.id);
  if (error) throw new Error(error.message);
  const ids = (members ?? []).map((m) => String(m.business_id));
  if (!ids.length) return [];
  const { data: businesses, error: bizErr } = await supabase
    .from('businesses')
    .select('*')
    .in('id', ids)
    .order('created_at', { ascending: true });
  if (bizErr) throw new Error(bizErr.message);
  return (businesses ?? []).map(mapBusiness);
}

export async function createBusinessForAuthUser(input: {
  authUserId: string;
  name: string;
  category?: string;
  location?: string;
  phone?: string;
  currency?: string;
  preferredLanguage?: string;
  starterProducts?: Array<{
    name: string;
    unitPrice: number;
    available: number;
    variant?: string;
  }>;
}): Promise<{ user: AppUser; business: Business }> {
  if (storeMode() === 'memory') {
    throw new Error('Creating a business requires Supabase');
  }

  let user = await getAppUserByAuthId(input.authUserId);
  if (!user) {
    user = await bootstrapAppUser({
      authUserId: input.authUserId,
      email: '',
      name: 'FreBob user',
      preferredLanguage: input.preferredLanguage,
    });
  }

  const supabase = getSupabase()!;
  const businessId = crypto.randomUUID();
  const { data: bizRow, error: bizErr } = await supabase
    .from('businesses')
    .insert({
      id: businessId,
      name: input.name,
      category: input.category ?? null,
      location: input.location ?? null,
      phone: input.phone ?? null,
      currency: input.currency ?? 'NGN',
      preferred_language: input.preferredLanguage ?? user.preferredLanguage,
      owner_user_id: user.id,
    })
    .select('*')
    .single();
  if (bizErr) throw new Error(bizErr.message);

  const { error: memErr } = await supabase.from('business_members').insert({
    business_id: businessId,
    user_id: user.id,
    role: 'owner',
  });
  if (memErr) throw new Error(memErr.message);

  const { data: membership, error: memCheckErr } = await supabase
    .from('business_members')
    .select('id')
    .eq('business_id', businessId)
    .eq('user_id', user.id)
    .maybeSingle();
  if (memCheckErr) throw new Error(memCheckErr.message);
  if (!membership) {
    throw new Error(
      'Business membership was not created. Please try again or contact support.',
    );
  }

  const business = mapBusiness(bizRow);

  for (const p of input.starterProducts ?? []) {
    await addProduct({
      businessId,
      name: p.name,
      variant: p.variant,
      unitPrice: p.unitPrice,
      available: p.available,
      reserved: 0,
      lowStockThreshold: 5,
    });
  }

  return { user, business };
}

export { DEMO_BUSINESS_ID, isDemoBusiness };

function mapAppUser(row: Record<string, unknown>): AppUser {
  return {
    id: String(row.id),
    authUserId: String(row.auth_user_id),
    name: String(row.name),
    email: String(row.email ?? ''),
    preferredLanguage: String(row.preferred_language ?? 'en'),
    phone: row.phone ? String(row.phone) : undefined,
  };
}

function mapBusiness(row: Record<string, unknown>): Business {
  return {
    id: String(row.id),
    name: String(row.name),
    category: String(row.category ?? ''),
    location: String(row.location ?? ''),
    currency: String(row.currency ?? 'NGN'),
    preferredLanguage: String(row.preferred_language ?? 'en'),
    phone: row.phone ? String(row.phone) : undefined,
    ownerUserId: row.owner_user_id ? String(row.owner_user_id) : undefined,
  };
}

function mapProduct(row: Record<string, unknown>): Product {
  return {
    id: String(row.id),
    businessId: String(row.business_id),
    name: String(row.name),
    variant: row.variant ? String(row.variant) : undefined,
    unitPrice: Number(row.unit_price),
    available: Number(row.available),
    reserved: Number(row.reserved),
    lowStockThreshold: Number(row.low_stock_threshold),
  };
}

function mapCustomer(row: Record<string, unknown>): Customer {
  return {
    id: String(row.id),
    businessId: String(row.business_id),
    name: String(row.name),
    phone: row.phone ? String(row.phone) : undefined,
    balanceOwed: Number(row.balance_owed),
    createdAt: row.created_at ? String(row.created_at) : new Date(0).toISOString(),
  };
}

function mapOrderRow(row: Record<string, unknown>): Order {
  const itemsRaw = (row.order_items as Record<string, unknown>[] | undefined) ?? [];
  const items: OrderItem[] = itemsRaw.map((i) => ({
    id: String(i.id),
    orderId: String(i.order_id),
    productId: i.product_id ? String(i.product_id) : undefined,
    productName: String(i.product_name),
    variant: i.variant ? String(i.variant) : undefined,
    quantity: Number(i.quantity),
    unitPrice: Number(i.unit_price),
    lineTotal: Number(i.line_total),
  }));
  return {
    id: String(row.id),
    businessId: String(row.business_id),
    customerId: String(row.customer_id ?? ''),
    customerName: String(row.customer_name),
    items,
    total: Number(row.total),
    amountPaid: Number(row.amount_paid),
    balance: Number(row.balance),
    paymentStatus: row.payment_status as Order['paymentStatus'],
    orderStatus: row.order_status as Order['orderStatus'],
    source: row.source as Order['source'],
    notes: row.notes ? String(row.notes) : undefined,
    createdAt: String(row.created_at),
  };
}

function mapMemory(row: Record<string, unknown>): MemoryNote {
  return {
    id: String(row.id),
    businessId: String(row.business_id),
    kind: String(row.kind),
    content: String(row.content),
    trustLevel: row.trust_level as MemoryNote['trustLevel'],
    orderId: row.order_id ? String(row.order_id) : undefined,
    createdAt: String(row.created_at),
  };
}

function mapPayment(row: Record<string, unknown>): Payment {
  return {
    id: String(row.id),
    businessId: String(row.business_id),
    orderId: String(row.order_id),
    amount: Number(row.amount),
    method: row.method as Payment['method'],
    createdAt: String(row.created_at),
  };
}

function mapInventoryEvent(row: Record<string, unknown>): InventoryEvent {
  return {
    id: String(row.id),
    businessId: String(row.business_id),
    productId: row.product_id ? String(row.product_id) : undefined,
    productName: String(row.product_name),
    eventType: row.event_type as InventoryEvent['eventType'],
    quantity: Number(row.quantity),
    orderId: row.order_id ? String(row.order_id) : undefined,
    createdAt: String(row.created_at),
  };
}
