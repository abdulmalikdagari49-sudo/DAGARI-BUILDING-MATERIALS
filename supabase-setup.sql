create table if not exists public.dagari_members (
  user_id uuid primary key references auth.users (id) on delete cascade,
  role text not null check (role in ('admin', 'staff')),
  created_at timestamptz not null default now()
);

alter table public.dagari_members enable row level security;
drop policy if exists "Members can read their own role" on public.dagari_members;
create policy "Members can read their own role"
  on public.dagari_members for select to authenticated
  using (user_id = auth.uid());
grant select on public.dagari_members to authenticated; grant select, insert, update, delete on public.dagari_members to service_role;

create table if not exists public.dagari_state (
  id text primary key check (id = 'main'),
  state jsonb not null check (jsonb_typeof(state) = 'object'),
  revision bigint not null default 1,
  updated_at timestamptz not null default now()
);

alter table public.dagari_state enable row level security;
revoke all on public.dagari_state from anon, authenticated;

create or replace function public.dagari_get_state()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  member_role text;
  saved_state jsonb;
  saved_revision bigint;
  staff_events jsonb;
begin
  select role into member_role
  from public.dagari_members
  where user_id = auth.uid();

  if member_role is null then
    raise exception 'No Dagari account role is assigned to this user';
  end if;

  select state, revision into saved_state, saved_revision
  from public.dagari_state
  where id = 'main';

  if not found then
    return jsonb_build_object(
      'role', member_role,
      'initialized', false,
      'revision', 0,
      'state', null
    );
  end if;

  if member_role = 'staff' then
    select coalesce(jsonb_agg(entries.event order by entries.ordinality), '[]'::jsonb)
      into staff_events
    from jsonb_array_elements(coalesce(saved_state->'activityLog', '[]'::jsonb))
      with ordinality as entries(event, ordinality)
    where entries.event->>'user' = 'Shop staff';

    saved_state := saved_state - 'admin' - 'staff' - 'expenses' - 'suppliers';
    saved_state := jsonb_set(saved_state, '{activityLog}', staff_events, true);
    saved_state := jsonb_set(saved_state, '{dailyArchive}', '{}'::jsonb, true);
  end if;

  return jsonb_build_object(
    'role', member_role,
    'initialized', true,
    'revision', saved_revision,
    'state', saved_state
  );
end;
$$;

create or replace function public.dagari_save_state(p_state jsonb, p_expected_revision bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  member_role text;
  saved_state jsonb;
  next_state jsonb;
  saved_revision bigint;
  next_revision bigint;
  old_product_fields jsonb;
  new_product_fields jsonb;
  old_product jsonb;
  new_product jsonb;
  new_sale jsonb;
  sale_line jsonb;
  sale_subtotal numeric;
  movement jsonb;
  day_key text;
  day_events jsonb;
  new_day_events jsonb;
  new_activity jsonb;
  delta numeric;
begin
  if p_state is null or jsonb_typeof(p_state) <> 'object' then
    raise exception 'Invalid Dagari state';
  end if;

  foreach day_key in array array['products', 'customers', 'sales', 'payments', 'orders', 'stockMovements'] loop
    if jsonb_typeof(p_state->day_key) is distinct from 'array' then
      raise exception 'Invalid % list in Dagari state', day_key;
    end if;
  end loop;

  select role into member_role
  from public.dagari_members
  where user_id = auth.uid();

  if member_role is null then
    raise exception 'No Dagari account role is assigned to this user';
  end if;

  select state, revision into saved_state, saved_revision
  from public.dagari_state
  where id = 'main'
  for update;

  if not found then
    if member_role <> 'admin' or p_expected_revision <> 0 then
      raise exception 'An administrator must initialize the shared workspace first';
    end if;

    next_state := p_state - 'admin' - 'staff';
    insert into public.dagari_state (id, state, revision)
    values ('main', next_state, 1);
    return jsonb_build_object('revision', 1);
  end if;

  if p_expected_revision is distinct from saved_revision then
    raise exception 'STALE_STATE: another device updated the workspace. Refresh and retry.';
  end if;

  if member_role = 'admin' then
    next_state := p_state - 'admin' - 'staff';
  else
    if p_state->'settings' is distinct from saved_state->'settings' then
      raise exception 'Staff cannot change business settings';
    end if;

    select coalesce(jsonb_agg(item - 'stock' order by item->>'id'), '[]'::jsonb)
      into old_product_fields
    from jsonb_array_elements(coalesce(saved_state->'products', '[]'::jsonb)) as entries(item);
    select coalesce(jsonb_agg(item - 'stock' order by item->>'id'), '[]'::jsonb)
      into new_product_fields
    from jsonb_array_elements(coalesce(p_state->'products', '[]'::jsonb)) as entries(item);

    if old_product_fields is distinct from new_product_fields then
      raise exception 'Staff cannot add, remove, or change product details or prices';
    end if;

    foreach day_key in array array['customers', 'sales', 'payments', 'orders', 'stockMovements'] loop
      if not (
        coalesce(p_state->day_key, '[]'::jsonb)
        @> coalesce(saved_state->day_key, '[]'::jsonb)
      ) then
        raise exception 'Staff records cannot edit or remove existing %', day_key;
      end if;
      if exists (
        select 1
        from jsonb_array_elements(coalesce(p_state->day_key, '[]'::jsonb)) as records(record)
        group by records.record->>'id'
        having count(*) > 1
      ) then
        raise exception 'Staff records in % must have unique IDs', day_key;
      end if;
    end loop;

    for new_sale in
      select sales_rows.sale
      from jsonb_array_elements(coalesce(p_state->'sales', '[]'::jsonb)) as sales_rows(sale)
      where not exists (
        select 1
        from jsonb_array_elements(coalesce(saved_state->'sales', '[]'::jsonb)) as old_sales(sale)
        where old_sales.sale->>'id' = sales_rows.sale->>'id'
      )
    loop
      if jsonb_typeof(new_sale->'items') is distinct from 'array' then
        raise exception 'A staff sale must contain an item list';
      end if;
      if jsonb_array_length(new_sale->'items') = 0 then
        raise exception 'A staff sale must contain at least one item';
      end if;

      select coalesce(sum((line->>'quantity')::numeric * (line->>'price')::numeric), 0)
        into sale_subtotal
      from jsonb_array_elements(new_sale->'items') as sale_lines(line);

      for sale_line in
        select line
        from jsonb_array_elements(new_sale->'items') as sale_lines(line)
      loop
        if coalesce((sale_line->>'quantity')::numeric, 0) <= 0
          or coalesce((sale_line->>'price')::numeric, -1) < 0
          or not exists (
            select 1
            from jsonb_array_elements(coalesce(p_state->'products', '[]'::jsonb)) as products(product)
            where products.product->>'id' = sale_line->>'id'
          )
          or not exists (
            select 1
            from jsonb_array_elements(coalesce(p_state->'stockMovements', '[]'::jsonb)) as movements(movement)
            where movements.movement->>'reference' = new_sale->>'id'
              and movements.movement->>'productId' = sale_line->>'id'
              and (movements.movement->>'quantity')::numeric = -((sale_line->>'quantity')::numeric)
              and movements.movement->>'responsible' = 'Shop staff'
              and movements.movement->>'type' = 'sold'
          ) then
          raise exception 'A staff sale item must match a product and stock movement';
        end if;
      end loop;

      if coalesce((new_sale->>'subtotal')::numeric, -1) <> sale_subtotal
        or coalesce((new_sale->>'discount')::numeric, -1) <> 0
        or coalesce((new_sale->>'total')::numeric, -1) <> sale_subtotal
        or coalesce((new_sale->>'paid')::numeric, -1) <> sale_subtotal then
        raise exception 'Staff sale totals do not match the recorded items';
      end if;
      if not exists (
        select 1
        from jsonb_array_elements(coalesce(p_state->'payments', '[]'::jsonb)) as payments(payment)
        where payments.payment->>'saleId' = new_sale->>'id'
          and (payments.payment->>'amount')::numeric = sale_subtotal
      ) then
        raise exception 'A staff sale must have a matching payment record';
      end if;
    end loop;

    for new_product in
      select item
      from jsonb_array_elements(coalesce(p_state->'products', '[]'::jsonb)) as entries(item)
    loop
      select item into old_product
      from jsonb_array_elements(coalesce(saved_state->'products', '[]'::jsonb)) as entries(item)
      where item->>'id' = new_product->>'id';

      select coalesce(sum((movement_row->>'quantity')::numeric), 0)
        into delta
      from jsonb_array_elements(coalesce(p_state->'stockMovements', '[]'::jsonb)) as new_movements(movement_row)
      where movement_row->>'productId' = new_product->>'id'
        and not exists (
          select 1
          from jsonb_array_elements(coalesce(saved_state->'stockMovements', '[]'::jsonb)) as old_movements(movement_row)
          where old_movements.movement_row->>'id' = new_movements.movement_row->>'id'
        );

      if coalesce((new_product->>'stock')::numeric, 0)
        <> coalesce((old_product->>'stock')::numeric, 0) + delta then
        raise exception 'Staff stock changes must match recorded sales movements';
      end if;
    end loop;

    for movement in
      select new_movements.movement_row
      from jsonb_array_elements(coalesce(p_state->'stockMovements', '[]'::jsonb)) as new_movements(movement_row)
      where not exists (
        select 1
        from jsonb_array_elements(coalesce(saved_state->'stockMovements', '[]'::jsonb)) as old_movements(movement_row)
        where old_movements.movement_row->>'id' = new_movements.movement_row->>'id'
      )
    loop
      if movement->>'responsible' is distinct from 'Shop staff'
        or movement->>'type' is distinct from 'sold' then
        raise exception 'Staff can only record stock movements from sales';
      end if;
      if not exists (
        select 1
        from jsonb_array_elements(coalesce(p_state->'sales', '[]'::jsonb)) as sales(sale)
        cross join lateral jsonb_array_elements(coalesce(sales.sale->'items', '[]'::jsonb)) as sale_lines(line)
        where sales.sale->>'id' = movement->>'reference'
          and sale_lines.line->>'id' = movement->>'productId'
          and (sale_lines.line->>'quantity')::numeric = -((movement->>'quantity')::numeric)
          and not exists (
            select 1
            from jsonb_array_elements(coalesce(saved_state->'sales', '[]'::jsonb)) as old_sales(sale)
            where old_sales.sale->>'id' = movement->>'reference'
          )
      ) then
        raise exception 'A staff stock movement must match a new sale item';
      end if;
    end loop;

    if exists (
      select 1
      from jsonb_array_elements(coalesce(p_state->'activityLog', '[]'::jsonb)) as entries(item)
      where item->>'user' is distinct from 'Shop staff'
    ) then
      raise exception 'Staff activity entries must identify the staff account';
    end if;

    next_state := saved_state || jsonb_build_object(
      'products', p_state->'products',
      'customers', p_state->'customers',
      'sales', p_state->'sales',
      'payments', p_state->'payments',
      'orders', p_state->'orders',
      'stockMovements', p_state->'stockMovements'
    );

    select coalesce(jsonb_agg(new_events.event order by new_events.ordinality), '[]'::jsonb)
      into new_activity
    from jsonb_array_elements(coalesce(p_state->'activityLog', '[]'::jsonb))
      with ordinality as new_events(event, ordinality)
    where not exists (
      select 1
      from jsonb_array_elements(coalesce(saved_state->'activityLog', '[]'::jsonb)) as old_events(event)
      where old_events.event->>'id' = new_events.event->>'id'
    );
    new_activity := new_activity || coalesce(saved_state->'activityLog', '[]'::jsonb);
    select coalesce(jsonb_agg(latest.event order by latest.ordinality), '[]'::jsonb)
      into new_activity
    from (
      select entries.event, entries.ordinality
      from jsonb_array_elements(new_activity) with ordinality as entries(event, ordinality)
      order by entries.ordinality
      limit 100
    ) as latest;
    next_state := jsonb_set(next_state, '{activityLog}', new_activity, true);

    for day_key, day_events in
      select key, value
      from jsonb_each(coalesce(p_state->'dailyArchive', '{}'::jsonb))
    loop
      if day_key !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        or jsonb_typeof(day_events) is distinct from 'array' then
        raise exception 'Invalid staff activity archive';
      end if;
      if exists (
        select 1
        from jsonb_array_elements(day_events) as entries(event)
        where event->>'user' is distinct from 'Shop staff'
      ) then
        raise exception 'Staff archive entries must identify the staff account';
      end if;

      select coalesce(jsonb_agg(incoming_day.event order by incoming_day.ordinality), '[]'::jsonb)
        into new_day_events
      from jsonb_array_elements(day_events) with ordinality as incoming_day(event, ordinality)
      where not exists (
        select 1
        from jsonb_array_elements(coalesce(saved_state->'dailyArchive'->day_key, '[]'::jsonb)) as old_day_events(event)
        where old_day_events.event->>'id' = incoming_day.event->>'id'
      );
      next_state := jsonb_set(
        next_state,
        array['dailyArchive', day_key],
        new_day_events || coalesce(saved_state->'dailyArchive'->day_key, '[]'::jsonb),
        true
      );
    end loop;
  end if;

  next_revision := saved_revision + 1;
  update public.dagari_state
  set state = next_state,
      revision = next_revision,
      updated_at = now()
  where id = 'main';

  return jsonb_build_object('revision', next_revision);
end;
$$;

revoke all on function public.dagari_get_state() from public, anon;
revoke all on function public.dagari_save_state(jsonb, bigint) from public, anon;
grant execute on function public.dagari_get_state() to authenticated;
grant execute on function public.dagari_save_state(jsonb, bigint) to authenticated;

-- Create the administrator and staff users in Supabase Authentication first.
-- Then replace the example emails and run this as a project administrator:
-- insert into public.dagari_members (user_id, role)
-- select id, 'admin' from auth.users where lower(email) = lower('admin@example.com')
-- on conflict (user_id) do update set role = excluded.role;
-- insert into public.dagari_members (user_id, role)
-- select id, 'staff' from auth.users where lower(email) = lower('staff@example.com')
-- on conflict (user_id) do update set role = excluded.role;
