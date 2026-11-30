-- Atomic record_payment + cancel_order. service_role only (FreBob API).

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
    'order_id', v_order_id,
    'amount_paid', v_amount_paid,
    'balance', v_balance,
    'payment_status', v_payment_status,
    'paid_now', v_pay
  );
end;
$$;

create or replace function public.cancel_order(payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_business_id uuid := (payload->>'business_id')::uuid;
  v_order_id uuid := (payload->>'order_id')::uuid;
  v_memory_id uuid := (payload->>'memory_id')::uuid;
  v_memory_content text := payload->>'memory_content';
  v_created_at timestamptz := coalesce((payload->>'created_at')::timestamptz, now());
  v_order public.orders%rowtype;
  v_prev_status text;
  v_item record;
  v_event_type text;
  v_product_id uuid;
begin
  if v_business_id is null or v_order_id is null then
    return jsonb_build_object('ok', false, 'status', 400, 'reason', 'Invalid cancel payload');
  end if;

  select * into v_order
  from public.orders
  where id = v_order_id and business_id = v_business_id
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'status', 404, 'reason', 'Order not found');
  end if;
  if v_order.order_status = 'cancelled' then
    return jsonb_build_object('ok', false, 'status', 409, 'reason', 'Already cancelled');
  end if;

  v_prev_status := v_order.order_status;

  update public.orders
  set order_status = 'cancelled'
  where id = v_order_id and business_id = v_business_id;

  if v_order.customer_id is not null and v_order.balance > 0 then
    update public.customers
    set balance_owed = greatest(0, balance_owed - v_order.balance)
    where id = v_order.customer_id and business_id = v_business_id;
  end if;

  if v_prev_status in ('reserved', 'confirmed', 'fulfilled') then
    for v_item in
      select * from public.order_items where order_id = v_order_id
    loop
      v_product_id := v_item.product_id;
      if v_product_id is null then
        select id into v_product_id
        from public.products
        where business_id = v_business_id
          and lower(name) = lower(v_item.product_name)
          and (v_item.variant is null or variant is not distinct from v_item.variant)
        limit 1;
      end if;

      if v_product_id is null then
        continue;
      end if;

      if v_prev_status = 'reserved' then
        update public.products
        set
          available = available + v_item.quantity,
          reserved = greatest(0, reserved - v_item.quantity)
        where id = v_product_id and business_id = v_business_id;
        v_event_type := 'release';
      else
        update public.products
        set available = available + v_item.quantity
        where id = v_product_id and business_id = v_business_id;
        v_event_type := 'restock';
      end if;

      insert into public.inventory_events (
        id, business_id, product_id, product_name, event_type, quantity, order_id, created_at
      ) values (
        gen_random_uuid(),
        v_business_id,
        v_product_id,
        v_item.product_name,
        v_event_type,
        v_item.quantity,
        v_order_id,
        v_created_at
      );
    end loop;
  end if;

  insert into public.business_memories (id, business_id, kind, content, trust_level, order_id, created_at)
  values (
    coalesce(v_memory_id, gen_random_uuid()),
    v_business_id,
    'cancellation',
    coalesce(
      v_memory_content,
      format('Order cancelled (%s). Balance released; stock adjusted.', v_prev_status)
    ),
    'confirmed',
    v_order_id,
    v_created_at
  );

  return jsonb_build_object(
    'ok', true,
    'order_id', v_order_id,
    'previous_status', v_prev_status,
    'released_balance', v_order.balance
  );
end;
$$;

revoke all on function public.record_payment(jsonb) from public;
revoke all on function public.record_payment(jsonb) from anon, authenticated;
grant execute on function public.record_payment(jsonb) to service_role;

revoke all on function public.cancel_order(jsonb) from public;
revoke all on function public.cancel_order(jsonb) from anon, authenticated;
grant execute on function public.cancel_order(jsonb) to service_role;
