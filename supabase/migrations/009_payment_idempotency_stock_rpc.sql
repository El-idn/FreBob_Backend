-- Phase 4: idempotent record_payment + atomic adjust_product_stock.
-- service_role only.

create or replace function public.record_payment(payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_business_id uuid := (payload->>'business_id')::uuid;
  v_order_id uuid := (payload->>'order_id')::uuid;
  v_payment_id uuid := (payload->>'payment_id')::uuid;
  v_amount numeric(14, 2) := (payload->>'amount')::numeric;
  v_method text := coalesce(payload->>'method', 'cash');
  v_memory_id uuid := (payload->>'memory_id')::uuid;
  v_memory_content text := payload->>'memory_content';
  v_created_at timestamptz := coalesce((payload->>'created_at')::timestamptz, now());
  v_order public.orders%rowtype;
  v_existing public.payments%rowtype;
  v_pay numeric(14, 2);
  v_amount_paid numeric(14, 2);
  v_balance numeric(14, 2);
  v_payment_status text;
begin
  if v_business_id is null or v_order_id is null or v_payment_id is null or v_amount is null then
    return jsonb_build_object('ok', false, 'status', 400, 'reason', 'Invalid payment payload');
  end if;
  if v_amount <= 0 then
    return jsonb_build_object('ok', false, 'status', 400, 'reason', 'Enter a payment amount');
  end if;

  -- Idempotent replay: same payment id already applied
  select * into v_existing
  from public.payments
  where id = v_payment_id;

  if found then
    if v_existing.business_id <> v_business_id
      or v_existing.order_id <> v_order_id
      or v_existing.amount <> v_amount
      or v_existing.method <> v_method then
      return jsonb_build_object(
        'ok', false,
        'status', 409,
        'reason', 'Payment id already used with different details'
      );
    end if;

    select * into v_order
    from public.orders
    where id = v_order_id and business_id = v_business_id;

    return jsonb_build_object(
      'ok', true,
      'replay', true,
      'order_id', v_order_id,
      'amount_paid', coalesce(v_order.amount_paid, 0),
      'balance', coalesce(v_order.balance, 0),
      'payment_status', coalesce(v_order.payment_status, 'paid'),
      'paid_now', v_existing.amount
    );
  end if;

  select * into v_order
  from public.orders
  where id = v_order_id and business_id = v_business_id
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'status', 404, 'reason', 'Order not found');
  end if;
  if v_order.order_status = 'cancelled' then
    return jsonb_build_object('ok', false, 'status', 409, 'reason', 'Order is cancelled');
  end if;
  if v_order.balance <= 0 then
    return jsonb_build_object('ok', false, 'status', 409, 'reason', 'Order is already paid');
  end if;
  if v_amount > v_order.balance then
    return jsonb_build_object('ok', false, 'status', 409, 'reason', 'Payment exceeds remaining balance');
  end if;

  v_pay := v_amount;
  v_amount_paid := v_order.amount_paid + v_pay;
  v_balance := greatest(0, v_order.total - v_amount_paid);
  v_payment_status := case
    when v_balance <= 0 then 'paid'
    when v_amount_paid > 0 then 'partially_paid'
    else 'unpaid'
  end;

  update public.orders
  set
    amount_paid = v_amount_paid,
    balance = v_balance,
    payment_status = v_payment_status
  where id = v_order_id;

  insert into public.payments (id, business_id, order_id, amount, method, created_at)
  values (v_payment_id, v_business_id, v_order_id, v_pay, v_method, v_created_at);

  if v_order.customer_id is not null and v_pay <> 0 then
    update public.customers
    set balance_owed = greatest(0, balance_owed - v_pay)
    where id = v_order.customer_id and business_id = v_business_id;
  end if;

  insert into public.business_memories (id, business_id, kind, content, trust_level, order_id, created_at)
  values (
    coalesce(v_memory_id, gen_random_uuid()),
    v_business_id,
    'payment',
    coalesce(v_memory_content, format('Recorded payment of %s on order %s', v_pay, v_order_id)),
    'confirmed',
    v_order_id,
    v_created_at
  );

  return jsonb_build_object(
    'ok', true,
    'replay', false,
    'order_id', v_order_id,
    'amount_paid', v_amount_paid,
    'balance', v_balance,
    'payment_status', v_payment_status,
    'paid_now', v_pay
  );
end;
$$;

create or replace function public.adjust_product_stock(payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_business_id uuid := (payload->>'business_id')::uuid;
  v_product_id uuid := (payload->>'product_id')::uuid;
  v_available integer := (payload->>'available')::integer;
  v_event_id uuid := coalesce(nullif(payload->>'event_id', '')::uuid, gen_random_uuid());
  v_created_at timestamptz := coalesce((payload->>'created_at')::timestamptz, now());
  v_product public.products%rowtype;
  v_delta integer;
begin
  if v_business_id is null or v_product_id is null or v_available is null then
    return jsonb_build_object('ok', false, 'status', 400, 'reason', 'Invalid stock payload');
  end if;
  if v_available < 0 then
    return jsonb_build_object('ok', false, 'status', 400, 'reason', 'Available cannot be negative');
  end if;

  select * into v_product
  from public.products
  where id = v_product_id and business_id = v_business_id
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'status', 404, 'reason', 'Product not found');
  end if;

  v_delta := v_available - v_product.available;

  update public.products
  set available = v_available
  where id = v_product_id;

  if v_delta <> 0 then
    insert into public.inventory_events (
      id, business_id, product_id, product_name, event_type, quantity, created_at
    ) values (
      v_event_id,
      v_business_id,
      v_product_id,
      v_product.name,
      'restock',
      abs(v_delta),
      v_created_at
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'product_id', v_product_id,
    'available', v_available,
    'previous_available', v_product.available,
    'delta', v_delta
  );
end;
$$;

revoke all on function public.record_payment(jsonb) from public;
revoke all on function public.record_payment(jsonb) from anon, authenticated;
grant execute on function public.record_payment(jsonb) to service_role;

revoke all on function public.adjust_product_stock(jsonb) from public;
revoke all on function public.adjust_product_stock(jsonb) from anon, authenticated;
grant execute on function public.adjust_product_stock(jsonb) to service_role;
