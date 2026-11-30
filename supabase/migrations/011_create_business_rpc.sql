-- Atomic onboarding: app user + business + owner membership + starter products (+ optional notes).
-- Callable only by service_role (FreBob API). Not exposed to anon/authenticated.

create or replace function public.create_business(payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_auth_user_id uuid := nullif(payload->>'auth_user_id', '')::uuid;
  v_user_id uuid;
  v_user_name text := coalesce(nullif(trim(payload->>'user_name'), ''), 'FreBob user');
  v_user_email text := coalesce(nullif(trim(payload->>'user_email'), ''), '');
  v_lang text := coalesce(nullif(trim(payload->>'preferred_language'), ''), 'en');
  v_business_id uuid := coalesce(nullif(payload->>'business_id', '')::uuid, gen_random_uuid());
  v_biz_name text := nullif(trim(payload->>'name'), '');
  v_category text := nullif(trim(payload->>'category'), '');
  v_location text := nullif(trim(payload->>'location'), '');
  v_phone text := nullif(trim(payload->>'phone'), '');
  v_currency text := coalesce(nullif(trim(payload->>'currency'), ''), 'NGN');
  v_products jsonb := coalesce(payload->'starter_products', '[]'::jsonb);
  v_notes text := nullif(trim(payload->>'inventory_notes'), '');
  v_elem jsonb;
  v_existing_biz_id uuid;
  v_user public.users%rowtype;
  v_biz public.businesses%rowtype;
begin
  if v_auth_user_id is null or v_biz_name is null then
    return jsonb_build_object('ok', false, 'status', 400, 'reason', 'Invalid create_business payload');
  end if;

  if v_lang not in ('en', 'pcm', 'yo', 'ha', 'ig') then
    v_lang := 'en';
  end if;

  select * into v_user
  from public.users
  where auth_user_id = v_auth_user_id
  limit 1;

  if not found then
    insert into public.users (id, auth_user_id, name, email, preferred_language)
    values (gen_random_uuid(), v_auth_user_id, v_user_name, nullif(v_user_email, ''), v_lang)
    returning * into v_user;
  else
    update public.users
    set
      name = case
        when v_user_name <> 'FreBob user' and v_user_name <> name then v_user_name
        else name
      end,
      email = case
        when v_user_email <> '' and v_user_email is distinct from email then v_user_email
        else email
      end,
      preferred_language = case
        when payload ? 'preferred_language' then v_lang
        else preferred_language
      end
    where id = v_user.id
    returning * into v_user;
  end if;

  v_user_id := v_user.id;

  -- Idempotent onboarding: already an owner somewhere → return that business.
  select b.id into v_existing_biz_id
  from public.business_members m
  join public.businesses b on b.id = m.business_id
  where m.user_id = v_user_id and m.role = 'owner'
  order by b.created_at asc
  limit 1;

  if v_existing_biz_id is not null then
    select * into v_biz from public.businesses where id = v_existing_biz_id;
    return jsonb_build_object(
      'ok', true,
      'idempotent', true,
      'user', jsonb_build_object(
        'id', v_user.id,
        'auth_user_id', v_user.auth_user_id,
        'name', v_user.name,
        'email', coalesce(v_user.email, ''),
        'preferred_language', v_user.preferred_language,
        'phone', v_user.phone
      ),
      'business', jsonb_build_object(
        'id', v_biz.id,
        'name', v_biz.name,
        'category', coalesce(v_biz.category, ''),
        'location', coalesce(v_biz.location, ''),
        'currency', v_biz.currency,
        'preferred_language', v_biz.preferred_language,
        'phone', v_biz.phone,
        'owner_user_id', v_biz.owner_user_id
      )
    );
  end if;

  insert into public.businesses (
    id, name, category, location, phone, currency, preferred_language, owner_user_id
  ) values (
    v_business_id,
    v_biz_name,
    v_category,
    v_location,
    v_phone,
    v_currency,
    v_lang,
    v_user_id
  )
  returning * into v_biz;

  insert into public.business_members (business_id, user_id, role)
  values (v_business_id, v_user_id, 'owner');

  if jsonb_typeof(v_products) = 'array' then
    for v_elem in select * from jsonb_array_elements(v_products)
    loop
      insert into public.products (
        id, business_id, name, variant, unit_price, available, reserved, low_stock_threshold
      ) values (
        coalesce(nullif(v_elem->>'id', '')::uuid, gen_random_uuid()),
        v_business_id,
        v_elem->>'name',
        nullif(v_elem->>'variant', ''),
        coalesce((v_elem->>'unit_price')::numeric, 10000),
        coalesce((v_elem->>'available')::integer, 10),
        0,
        coalesce((v_elem->>'low_stock_threshold')::integer, 5)
      );
    end loop;
  end if;

  if v_notes is not null then
    insert into public.business_memories (id, business_id, kind, content, trust_level)
    values (gen_random_uuid(), v_business_id, 'onboarding', v_notes, 'unconfirmed');
  end if;

  return jsonb_build_object(
    'ok', true,
    'user', jsonb_build_object(
      'id', v_user.id,
      'auth_user_id', v_user.auth_user_id,
      'name', v_user.name,
      'email', coalesce(v_user.email, ''),
      'preferred_language', v_user.preferred_language,
      'phone', v_user.phone
    ),
    'business', jsonb_build_object(
      'id', v_biz.id,
      'name', v_biz.name,
      'category', coalesce(v_biz.category, ''),
      'location', coalesce(v_biz.location, ''),
      'currency', v_biz.currency,
      'preferred_language', v_biz.preferred_language,
      'phone', v_biz.phone,
      'owner_user_id', v_biz.owner_user_id
    )
  );
end;
$$;

revoke all on function public.create_business(jsonb) from public;
revoke all on function public.create_business(jsonb) from anon, authenticated;
grant execute on function public.create_business(jsonb) to service_role;
