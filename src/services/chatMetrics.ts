import {
  listCustomers,
  listOrders,
  listProducts,
  storeMode,
} from '../repo/index.js';
import { getSupabase } from '../supabase.js';

function isToday(iso: string): boolean {
  const d = new Date(iso);
  const n = new Date();
  return (
    d.getFullYear() === n.getFullYear() &&
    d.getMonth() === n.getMonth() &&
    d.getDate() === n.getDate()
  );
}

function startOfTodayIso(): string {
  const n = new Date();
  n.setHours(0, 0, 0, 0);
  return n.toISOString();
}

/**
 * Dashboard / chat metrics. On Supabase, aggregates in SQL so capped list
 * endpoints do not understate totals.
 */
export async function dashboardMetrics(businessId: string) {
  if (storeMode() === 'supabase') {
    const supabase = getSupabase()!;
    const todayStart = startOfTodayIso();

    const [todayOrders, balRes, productsRes] = await Promise.all([
      supabase
        .from('orders')
        .select('total, amount_paid')
        .eq('business_id', businessId)
        .gte('created_at', todayStart)
        .neq('order_status', 'cancelled'),
      supabase
        .from('customers')
        .select('balance_owed')
        .eq('business_id', businessId)
        .gt('balance_owed', 0),
      supabase
        .from('products')
        .select('id, name, available, low_stock_threshold')
        .eq('business_id', businessId),
    ]);

    if (todayOrders.error) throw new Error(todayOrders.error.message);
    if (balRes.error) throw new Error(balRes.error.message);
    if (productsRes.error) throw new Error(productsRes.error.message);

    const todays = todayOrders.data ?? [];
    const salesToday = todays.reduce((s, o) => s + Number(o.total), 0);
    const moneyInToday = todays.reduce((s, o) => s + Number(o.amount_paid), 0);
    const balancesOwed = (balRes.data ?? []).reduce(
      (s, c) => s + Number(c.balance_owed),
      0,
    );
    const lowStock = (productsRes.data ?? [])
      .filter((p) => Number(p.available) <= Number(p.low_stock_threshold))
      .map((p) => ({
        id: p.id as string,
        name: p.name as string,
        available: Number(p.available),
      }));

    return {
      salesToday,
      moneyInToday,
      balancesOwed,
      ordersToday: todays.length,
      lowStock,
    };
  }

  const orders = await listOrders(businessId, 10_000);
  const customers = await listCustomers(businessId);
  const products = await listProducts(businessId);
  const todays = orders.filter((o) => isToday(o.createdAt) && o.orderStatus !== 'cancelled');
  return {
    salesToday: todays.reduce((s, o) => s + o.total, 0),
    moneyInToday: todays.reduce((s, o) => s + o.amountPaid, 0),
    balancesOwed: customers.reduce((s, c) => s + c.balanceOwed, 0),
    ordersToday: todays.length,
    lowStock: products
      .filter((p) => p.available <= p.lowStockThreshold)
      .map((p) => ({ id: p.id, name: p.name, available: p.available })),
  };
}
