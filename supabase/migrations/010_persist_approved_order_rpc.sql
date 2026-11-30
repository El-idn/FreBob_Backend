-- Seed / non-extraction order persist in one transaction (no extraction claim).
-- Callable only by service_role (FreBob API). Not exposed to anon/authenticated.

create or replace function public.persist_approved_order(payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_business_id uuid := (payload->>'business_id')::uuid;
  v_customer_id uuid := (payload->>'customer_id')::uuid;
  v_order jsonb := payload->'order';
  v_item jsonb := payload->'order_item';
  v_items jsonb := payload->'order_items';
  v_payment jsonb := payload->'payment';
  v_inventory jsonb := payload->'inventory_event';
  v_memory jsonb := payload->'memory';
  v_audit jsonb := payload->'audit';
  v_product jsonb := payload->'product_update';
  v_balance_delta numeric(14, 2) := coalesce((payload->>'customer_balance_delta')::numeric, 0);
  v_order_id uuid;
  v_existing uuid;
  v_elem jsonb;
begin
  if v_business_id is null or v_customer_id is null or v_order is null then
    raise exception 'INVALID_PAYLOAD' using errcode = 'P0001';
  end if;

  v_order_id := (v_order->>'id')::uuid;
  if v_order_id is null then
    raise exception 'INVALID_PAYLOAD' using errcode = 'P0001';
  end if;

  -- Idempotent replay: same order id already present.
  select id into v_existing from public.orders where id = v_order_id;
  if v_existing is not null then
    return jsonb_build_object('ok', true, 'order_id', v_order_id, 'idempotent', true);
  end if;

  insert into public.orders (
    id, business_id, customer_id, customer_name,
    total, amount_paid, balance, payment_status, order_status, source, notes, created_at
  ) values (
    v_order_id,
    v_business_id,
    v_customer_id,
    coalesce(v_order->>'customer_name', 'Walk-in customer'),
    (v_order->>'total')::numeric,
    (v_order->>'amount_paid')::numeric,
    (v_order->>'balance')::numeric,
    v_order->>'payment_status',
    v_order->>'order_status',
    v_order->>'source',
    nullif(v_order->>'notes', ''),
    coalesce((v_order->>'created_at')::timestamptz, now())
  );

  if v_items is not null and jsonb_typeof(v_items) = 'array' and jsonb_array_length(v_items) > 0 then
    for v_elem in select * from jsonb_array_elements(v_items)
    loop
      insert into public.order_items (
        id, order_id, product_id, product_name, variant, quantity, unit_price, line_total
      ) values (
        (v_elem->>'id')::uuid,
        v_order_id,
        nullif(v_elem->>'product_id', '')::uuid,
        v_elem->>'product_name',
        nullif(v_elem->>'variant', ''),
        (v_elem->>'quantity')::integer,
        (v_elem->>'unit_price')::numeric,
        (v_elem->>'line_total')::numeric
      );
    end loop;
  elsif v_item is not null and v_item <> 'null'::jsonb then
    insert into public.order_items (
      id, order_id, product_id, product_name, variant, quantity, unit_price, line_total
    ) values (
      (v_item->>'id')::uuid,
      v_order_id,
      nullif(v_item->>'product_id', '')::uuid,
      v_item->>'product_name',
      nullif(v_item->>'variant', ''),
      (v_item->>'quantity')::integer,
      (v_item->>'unit_price')::numeric,
      (v_item->>'line_total')::numeric
    );
  else
    raise exception 'INVALID_PAYLOAD' using errcode = 'P0001';
  end if;

  if v_payment is not null and v_payment <> 'null'::jsonb then
    insert into public.payments (id, business_id, order_id, amount, method, created_at)
    values (
      (v_payment->>'id')::uuid,
      v_business_id,
      v_order_id,
      (v_payment->>'amount')::numeric,
      v_payment->>'method',
      coalesce((v_payment->>'created_at')::timestamptz, now())
    );
  end if;

  if v_inventory is not null and v_inventory <> 'null'::jsonb then
    insert into public.inventory_events (
      id, business_id, product_id, product_name, event_type, quantity, order_id, created_at
    ) values (
      (v_inventory->>'id')::uuid,
      v_business_id,
      nullif(v_inventory->>'product_id', '')::uuid,
      v_inventory->>'product_name',
      v_inventory->>'event_type',
      (v_inventory->>'quantity')::integer,
      v_order_id,
      coalesce((v_inventory->>'created_at')::timestamptz, now())
    );
  end if;

  if v_product is not null and v_product <> 'null'::jsonb then
    update public.products
    set
      available = (v_product->>'available')::integer,
      reserved = (v_product->>'reserved')::integer
    where id = (v_product->>'id')::uuid
      and business_id = v_business_id;
  end if;

  if v_balance_delta <> 0 then
    update public.customers
    set balance_owed = balance_owed + v_balance_delta
    where id = v_customer_id and business_id = v_business_id;
  end if;

  if v_memory is not null and v_memory <> 'null'::jsonb then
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
      v_order_id,
      coalesce((v_memory->>'created_at')::timestamptz, now())
    );
  end if;

  if v_audit is not null and v_audit <> 'null'::jsonb then
    insert into public.audit_logs (id, business_id, action, meta, created_at)
    values (
      (v_audit->>'id')::uuid,
      v_business_id,
      v_audit->>'action',
      v_audit->'meta',
      coalesce((v_audit->>'created_at')::timestamptz, now())
    );
  end if;

  return jsonb_build_object('ok', true, 'order_id', v_order_id);
end;
$$;

revoke all on function public.persist_approved_order(jsonb) from public;
revoke all on function public.persist_approved_order(jsonb) from anon, authenticated;
grant execute on function public.persist_approved_order(jsonb) to service_role;
