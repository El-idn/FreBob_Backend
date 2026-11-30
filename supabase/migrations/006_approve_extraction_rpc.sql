-- Atomic approve: claim extraction + order/stock/balance in one transaction.
-- Callable only by service_role (FreBob API). Not exposed to anon/authenticated.

create or replace function public.approve_extraction(payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_business_id uuid := (payload->>'business_id')::uuid;
  v_extraction_id uuid := (payload->>'extraction_id')::uuid;
  v_customer_id uuid;
  v_customer_name text := coalesce(nullif(trim(payload->>'customer_name'), ''), 'Walk-in customer');
  v_order jsonb := payload->'order';
  v_item jsonb := payload->'order_item';
  v_payment jsonb := payload->'payment';
  v_inventory jsonb := payload->'inventory_event';
  v_memory jsonb := payload->'memory';
  v_audit jsonb := payload->'audit';
  v_product_id uuid := nullif(payload->>'product_id', '')::uuid;
  v_stock_mode text := nullif(payload->>'stock_mode', '');
  v_quantity integer := coalesce((payload->>'quantity')::integer, 0);
  v_balance_delta numeric(14, 2) := coalesce((payload->>'customer_balance_delta')::numeric, 0);
  v_fields jsonb := coalesce(payload->'fields', '{}'::jsonb);
  v_ext_status text;
  v_updated integer;
begin
  if v_business_id is null or v_extraction_id is null then
    raise exception 'INVALID_PAYLOAD' using errcode = 'P0001';
  end if;

  -- 1. Claim extraction (idempotent gate)
  update public.ai_extractions
  set
    status = 'confirmed',
    corrected_json = v_fields,
    reviewed_at = now()
  where id = v_extraction_id
    and business_id = v_business_id
    and status = 'unconfirmed';

  if not found then
    select status into v_ext_status
    from public.ai_extractions
    where id = v_extraction_id and business_id = v_business_id;

    if v_ext_status is null then
      return jsonb_build_object('ok', false, 'status', 404, 'reason', 'Extraction not found');
    end if;
    if v_ext_status = 'confirmed' then
      return jsonb_build_object('ok', false, 'status', 409, 'reason', 'Extraction already approved');
    end if;
    return jsonb_build_object('ok', false, 'status', 409, 'reason', 'Extraction was rejected');
  end if;

  -- 2. Find or create customer
  select id into v_customer_id
  from public.customers
  where business_id = v_business_id
    and lower(name) = lower(v_customer_name)
  limit 1;

  if v_customer_id is null then
    v_customer_id := coalesce(nullif(payload->>'customer_id', '')::uuid, gen_random_uuid());
    insert into public.customers (id, business_id, name, balance_owed)
    values (v_customer_id, v_business_id, v_customer_name, 0);
  end if;

  -- 3. Order + item
  insert into public.orders (
    id, business_id, customer_id, customer_name,
    total, amount_paid, balance, payment_status, order_status, source, notes, created_at
  ) values (
    (v_order->>'id')::uuid,
    v_business_id,
    v_customer_id,
    coalesce(v_order->>'customer_name', v_customer_name),
    (v_order->>'total')::numeric,
    (v_order->>'amount_paid')::numeric,
    (v_order->>'balance')::numeric,
    v_order->>'payment_status',
    v_order->>'order_status',
    v_order->>'source',
    nullif(v_order->>'notes', ''),
    coalesce((v_order->>'created_at')::timestamptz, now())
  );

  insert into public.order_items (
    id, order_id, product_id, product_name, variant, quantity, unit_price, line_total
  ) values (
    (v_item->>'id')::uuid,
    (v_order->>'id')::uuid,
    nullif(v_item->>'product_id', '')::uuid,
    v_item->>'product_name',
    nullif(v_item->>'variant', ''),
    (v_item->>'quantity')::integer,
    (v_item->>'unit_price')::numeric,
    (v_item->>'line_total')::numeric
  );

  -- 4. Optional payment
  if v_payment is not null and v_payment <> 'null'::jsonb then
    insert into public.payments (id, business_id, order_id, amount, method, created_at)
    values (
      (v_payment->>'id')::uuid,
      v_business_id,
      (v_order->>'id')::uuid,
      (v_payment->>'amount')::numeric,
      v_payment->>'method',
      coalesce((v_payment->>'created_at')::timestamptz, now())
    );
  end if;

  -- 5. Stock (conditional) + inventory event
  if v_product_id is not null and v_stock_mode in ('sale', 'reserve') and v_quantity > 0 then
    if v_stock_mode = 'reserve' then
      update public.products
      set
        available = available - v_quantity,
        reserved = reserved + v_quantity
      where id = v_product_id
        and business_id = v_business_id
        and available >= v_quantity;
    else
      update public.products
      set available = available - v_quantity
      where id = v_product_id
        and business_id = v_business_id
        and available >= v_quantity;
    end if;

    get diagnostics v_updated = row_count;
    if v_updated = 0 then
      raise exception 'INSUFFICIENT_STOCK' using errcode = 'P0001';
    end if;

    if v_inventory is not null and v_inventory <> 'null'::jsonb then
      insert into public.inventory_events (
        id, business_id, product_id, product_name, event_type, quantity, order_id, created_at
      ) values (
        (v_inventory->>'id')::uuid,
        v_business_id,
        v_product_id,
        v_inventory->>'product_name',
        v_inventory->>'event_type',
        (v_inventory->>'quantity')::integer,
        (v_order->>'id')::uuid,
        coalesce((v_inventory->>'created_at')::timestamptz, now())
      );
    end if;
  end if;

  -- 6. Balance
  if v_balance_delta <> 0 then
    update public.customers
    set balance_owed = balance_owed + v_balance_delta
    where id = v_customer_id and business_id = v_business_id;
  end if;

  -- 7. Memory + audit
  insert into public.business_memories (id, business_id, kind, content, trust_level, order_id, created_at)
  values (
    (v_memory->>'id')::uuid,
    v_business_id,
    v_memory->>'kind',
    case
      when nullif(v_memory->>'title', '') is not null
        then (v_memory->>'title') || ': ' || (v_memory->>'content')
      else v_memory->>'content'
    end,
    coalesce(v_memory->>'trust_level', 'confirmed'),
    (v_order->>'id')::uuid,
    coalesce((v_memory->>'created_at')::timestamptz, now())
  );

  insert into public.audit_logs (id, business_id, action, meta, created_at)
  values (
    (v_audit->>'id')::uuid,
    v_business_id,
    v_audit->>'action',
    v_audit->'meta',
    coalesce((v_audit->>'created_at')::timestamptz, now())
  );

  return jsonb_build_object(
    'ok', true,
    'order_id', v_order->>'id',
    'customer_id', v_customer_id
  );
exception
  when raise_exception then
    if SQLERRM = 'INSUFFICIENT_STOCK' then
      return jsonb_build_object('ok', false, 'status', 409, 'reason', 'Not enough available stock');
    end if;
    raise;
end;
$$;

revoke all on function public.approve_extraction(jsonb) from public;
revoke all on function public.approve_extraction(jsonb) from anon, authenticated;
grant execute on function public.approve_extraction(jsonb) to service_role;
