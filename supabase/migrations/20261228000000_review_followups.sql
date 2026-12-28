-- Backward compatible with the previous Worker: apply this before deploying the new one.

-- 1. Busy slots as one row. Supabase drops rows beyond `max_rows` (1,000) without an error, so
--    clinic_busy_range made fully booked days look open on busy ledgers. Still PII-free.
create or replace function public.clinic_busy_slots(
  p_workspace uuid,
  p_from date,
  p_to date
)
returns table (total_count integer, slots jsonb)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if p_workspace is null or p_workspace = '00000000-0000-0000-0000-000000000000' then
    raise exception 'Invalid workspace' using errcode = '22023';
  end if;
  if p_from is null or p_to is null or p_to < p_from or (p_to - p_from) > 90 then
    raise exception 'Invalid date range' using errcode = '22023';
  end if;
  return query
    select count(*)::integer, coalesce(
      jsonb_agg(
        jsonb_build_object('date', b.date, 'start_time', b.start_time, 'end_time', b.end_time)
        order by b.date, b.start_time, b.id
      ),
      '[]'::jsonb
    )
    from public.clinic_bookings b
    where b.workspace_id = p_workspace
      and b.status = 'booked'
      and b.date between p_from and p_to;
end;
$$;
revoke all on function public.clinic_busy_slots(uuid,date,date) from public, anon, authenticated, service_role;
grant execute on function public.clinic_busy_slots(uuid,date,date) to service_role;

-- 2. When the treatment itself ends. `end_time` also covers the buffer reserved after it, so
--    showing it to customers overstated their appointment. NULL means the two are the same.
alter table public.clinic_bookings add column if not exists service_end_time time(0);

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'clinic_service_end_check'
      and conrelid = 'public.clinic_bookings'::regclass
  ) then
    alter table public.clinic_bookings
      add constraint clinic_service_end_check
      check (service_end_time is null or (service_end_time > start_time and service_end_time <= end_time));
  end if;
end $$;

-- Same function as before, plus service_end_time in each booking.
create or replace function public.clinic_bookings_page(
  p_workspace uuid,
  p_date date,
  p_active_only boolean default false,
  p_limit integer default 50,
  p_offset integer default 0
)
returns table (
  total_count integer,
  bookings jsonb
)
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_total integer;
  v_items jsonb;
begin
  if p_workspace is null or p_workspace = '00000000-0000-0000-0000-000000000000' then
    raise exception 'Invalid workspace' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 200 or p_offset is null or p_offset < 0 then
    raise exception 'Invalid pagination parameters' using errcode = '22023';
  end if;

  select count(*)::integer into v_total
  from public.clinic_bookings b
  where b.workspace_id = p_workspace
    and b.date = p_date
    and (p_active_only is false or b.status = 'booked');

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', page.id,
        'workspace_id', page.workspace_id,
        'code', page.code,
        'date', page.date,
        'start_time', page.start_time,
        'end_time', page.end_time,
        'service_end_time', page.service_end_time,
        'service_id', page.service_id,
        'service_name', page.service_name,
        'price', page.price,
        'status', page.status,
        'customer_name', page.customer_name,
        'customer_contact', page.customer_contact,
        'notes', page.notes,
        'created_at', page.created_at,
        'cancelled_at', page.cancelled_at
      )
      order by page.start_time, page.created_at, page.id
    ),
    '[]'::jsonb
  ) into v_items
  from (
    select
      b.id, b.workspace_id, b.code, b.date, b.start_time, b.end_time, b.service_end_time,
      b.service_id, b.service_name, b.price, b.status,
      b.customer_name, b.customer_contact, b.notes, b.created_at, b.cancelled_at
    from public.clinic_bookings b
    where b.workspace_id = p_workspace
      and b.date = p_date
      and (p_active_only is false or b.status = 'booked')
    order by b.start_time, b.created_at, b.id
    limit p_limit offset p_offset
  ) page;

  return query select v_total, v_items;
end;
$$;
revoke all on function public.clinic_bookings_page(uuid,date,boolean,integer,integer) from public, anon, authenticated, service_role;
grant execute on function public.clinic_bookings_page(uuid,date,boolean,integer,integer) to service_role;

-- The result columns change below, so these functions are recreated instead of replaced.
-- p_service_end_time is optional: the previous Worker does not send it.
drop function if exists public.clinic_create_booking(uuid,date,time,time,text,text,integer,text,text,text,text,text);
create or replace function public.clinic_create_booking(
  p_workspace uuid,
  p_date date,
  p_start_time time,
  p_end_time time,
  p_service_id text,
  p_service_name text,
  p_price integer,
  p_customer_name text default null,
  p_customer_contact text default null,
  p_notes text default null,
  p_cancel_token_hash text default null,
  p_idempotency_key text default null,
  p_service_end_time time default null
)
returns table (
  id uuid,
  workspace_id uuid,
  code text,
  date date,
  start_time time(0),
  end_time time(0),
  service_id text,
  service_name text,
  price integer,
  status text,
  customer_name text,
  customer_contact text,
  notes text,
  created_at timestamptz,
  cancelled_at timestamptz,
  replayed boolean,
  service_end_time time(0)
)
language plpgsql security definer set search_path = ''
as $$
declare
  v_existing public.clinic_bookings%rowtype;
  v_created public.clinic_bookings%rowtype;
  v_attempt integer := 0;
  v_code text;
  v_constraint text;
begin
  if p_workspace is null or p_workspace = '00000000-0000-0000-0000-000000000000' then
    raise exception 'Invalid workspace' using errcode = '22023';
  end if;

  -- Serialize same-workspace, same-day inserts to prevent GiST deadlocks.
  perform pg_advisory_xact_lock(hashtextextended(p_workspace::text, p_date - date '2000-01-01'));

  if p_idempotency_key is not null then
    select b.* into v_existing
    from public.clinic_bookings b
    where b.workspace_id = p_workspace
      and b.idempotency_key = p_idempotency_key;

    if found then
      if v_existing.date = p_date
        and v_existing.start_time = p_start_time::time(0)
        and v_existing.end_time = p_end_time::time(0)
        and coalesce(v_existing.service_end_time, v_existing.end_time)
          = coalesce(p_service_end_time, p_end_time)::time(0)
        and v_existing.service_id = p_service_id
        and v_existing.service_name = p_service_name
        and v_existing.price = p_price
        and v_existing.customer_name is not distinct from p_customer_name
        and v_existing.customer_contact is not distinct from p_customer_contact
        and v_existing.notes is not distinct from p_notes
      then
        return query select
          v_existing.id, v_existing.workspace_id, v_existing.code, v_existing.date,
          v_existing.start_time, v_existing.end_time, v_existing.service_id,
          v_existing.service_name, v_existing.price, v_existing.status,
          v_existing.customer_name, v_existing.customer_contact, v_existing.notes,
          v_existing.created_at, v_existing.cancelled_at, true,
          v_existing.service_end_time;
        return;
      end if;
      raise exception 'Idempotency key conflict' using errcode = 'P0003';
    end if;
  end if;

  loop
    v_attempt := v_attempt + 1;
    v_code := upper(left(replace(gen_random_uuid()::text, '-', ''), 10));
    begin
      insert into public.clinic_bookings (
        workspace_id, code, date, start_time, end_time,
        service_id, service_name, price,
        customer_name, customer_contact, notes,
        cancel_token_hash, idempotency_key, service_end_time
      ) values (
        p_workspace, v_code, p_date, p_start_time, p_end_time,
        p_service_id, p_service_name, p_price,
        p_customer_name, p_customer_contact, p_notes,
        p_cancel_token_hash, p_idempotency_key, p_service_end_time
      )
      returning * into v_created;

      return query select
        v_created.id, v_created.workspace_id, v_created.code, v_created.date,
        v_created.start_time, v_created.end_time, v_created.service_id,
        v_created.service_name, v_created.price, v_created.status,
        v_created.customer_name, v_created.customer_contact, v_created.notes,
        v_created.created_at, v_created.cancelled_at, false,
        v_created.service_end_time;
      return;
    exception when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'clinic_workspace_code_unique' and v_attempt < 5 then
        continue;
      end if;
      if v_constraint = 'clinic_bookings_idempotency_idx' then
        raise exception 'Idempotency key conflict' using errcode = 'P0003';
      end if;
      raise;
    end;
  end loop;
end;
$$;
revoke all on function public.clinic_create_booking(uuid,date,time,time,text,text,integer,text,text,text,text,text,time) from public, anon, authenticated, service_role;
grant execute on function public.clinic_create_booking(uuid,date,time,time,text,text,integer,text,text,text,text,text,time) to service_role;

drop function if exists public.clinic_cancel_booking(uuid,uuid,date,time);
create function public.clinic_cancel_booking(
  p_workspace uuid,
  p_id uuid,
  p_min_date date default null,
  p_min_time time default null
)
returns table (
  id uuid,
  workspace_id uuid,
  code text,
  date date,
  start_time time(0),
  end_time time(0),
  service_id text,
  service_name text,
  price integer,
  status text,
  customer_name text,
  customer_contact text,
  notes text,
  created_at timestamptz,
  cancelled_at timestamptz,
  service_end_time time(0)
)
language plpgsql security definer set search_path = ''
as $$
declare
  v_row public.clinic_bookings%rowtype;
begin
  if p_workspace is null or p_workspace = '00000000-0000-0000-0000-000000000000' then
    raise exception 'Invalid workspace' using errcode = '22023';
  end if;

  select b.* into v_row
  from public.clinic_bookings b
  where b.workspace_id = p_workspace and b.id = p_id
  for update;

  if not found then
    return;
  end if;

  if v_row.status <> 'booked' then
    raise exception 'Booking already cancelled' using errcode = 'P0004';
  end if;

  if p_min_date is not null and p_min_time is not null
    and (v_row.date < p_min_date or (v_row.date = p_min_date and v_row.start_time < p_min_time::time(0)))
  then
    raise exception 'Past booking cannot be cancelled' using errcode = 'P0005';
  end if;

  return query
    update public.clinic_bookings b
    set status = 'cancelled', cancelled_at = now()
    where b.id = v_row.id
    returning
      b.id, b.workspace_id, b.code, b.date, b.start_time, b.end_time,
      b.service_id, b.service_name, b.price, b.status,
      b.customer_name, b.customer_contact, b.notes, b.created_at, b.cancelled_at,
      b.service_end_time;
end;
$$;
revoke all on function public.clinic_cancel_booking(uuid,uuid,date,time) from public, anon, authenticated, service_role;
grant execute on function public.clinic_cancel_booking(uuid,uuid,date,time) to service_role;

drop function if exists public.clinic_cancel_by_token(uuid,text,date,time);
create function public.clinic_cancel_by_token(
  p_workspace uuid,
  p_cancel_token_hash text,
  p_min_date date default null,
  p_min_time time default null
)
returns table (
  id uuid,
  workspace_id uuid,
  code text,
  date date,
  start_time time(0),
  end_time time(0),
  service_id text,
  service_name text,
  price integer,
  status text,
  created_at timestamptz,
  cancelled_at timestamptz,
  service_end_time time(0)
)
language plpgsql security definer set search_path = ''
as $$
declare
  v_row public.clinic_bookings%rowtype;
begin
  if p_workspace is null or p_workspace = '00000000-0000-0000-0000-000000000000' then
    raise exception 'Invalid workspace' using errcode = '22023';
  end if;
  if p_cancel_token_hash is null or p_cancel_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid cancel token' using errcode = '22023';
  end if;

  select b.* into v_row
  from public.clinic_bookings b
  where b.workspace_id = p_workspace and b.cancel_token_hash = p_cancel_token_hash
  for update;

  if not found then
    return;
  end if;

  if v_row.status <> 'booked' then
    raise exception 'Booking already cancelled' using errcode = 'P0004';
  end if;

  if p_min_date is not null and p_min_time is not null
    and (v_row.date < p_min_date or (v_row.date = p_min_date and v_row.start_time < p_min_time::time(0)))
  then
    raise exception 'Past booking cannot be cancelled' using errcode = 'P0005';
  end if;

  return query
    update public.clinic_bookings b
    set status = 'cancelled', cancelled_at = now()
    where b.id = v_row.id
    returning
      b.id, b.workspace_id, b.code, b.date, b.start_time, b.end_time,
      b.service_id, b.service_name, b.price, b.status, b.created_at, b.cancelled_at,
      b.service_end_time;
end;
$$;
revoke all on function public.clinic_cancel_by_token(uuid,text,date,time) from public, anon, authenticated, service_role;
grant execute on function public.clinic_cancel_by_token(uuid,text,date,time) to service_role;

-- 3. Erase customer data while keeping the anonymous booking record (time, service, price).
--    Allowed once a booking is cancelled or has started: exactly when it can no longer be cancelled.
create or replace function public.clinic_erase_customer(
  p_workspace uuid,
  p_id uuid,
  p_min_date date default null,
  p_min_time time default null
)
returns table (
  id uuid,
  workspace_id uuid,
  code text,
  date date,
  start_time time(0),
  end_time time(0),
  service_id text,
  service_name text,
  price integer,
  status text,
  customer_name text,
  customer_contact text,
  notes text,
  created_at timestamptz,
  cancelled_at timestamptz,
  service_end_time time(0)
)
language plpgsql security definer set search_path = ''
as $$
declare
  v_row public.clinic_bookings%rowtype;
begin
  if p_workspace is null or p_workspace = '00000000-0000-0000-0000-000000000000' then
    raise exception 'Invalid workspace' using errcode = '22023';
  end if;

  select b.* into v_row
  from public.clinic_bookings b
  where b.workspace_id = p_workspace and b.id = p_id
  for update;

  if not found then
    return;
  end if;

  -- Without the current time, treat a booked row as upcoming.
  if v_row.status = 'booked' and not coalesce(
    v_row.date < p_min_date or (v_row.date = p_min_date and v_row.start_time < p_min_time::time(0)),
    false
  ) then
    raise exception 'Active booking still needs its customer data' using errcode = 'P0006';
  end if;

  return query
    update public.clinic_bookings b
    set customer_name = null, customer_contact = null, notes = null
    where b.id = v_row.id
    returning
      b.id, b.workspace_id, b.code, b.date, b.start_time, b.end_time,
      b.service_id, b.service_name, b.price, b.status,
      b.customer_name, b.customer_contact, b.notes, b.created_at, b.cancelled_at,
      b.service_end_time;
end;
$$;
revoke all on function public.clinic_erase_customer(uuid,uuid,date,time) from public, anon, authenticated, service_role;
grant execute on function public.clinic_erase_customer(uuid,uuid,date,time) to service_role;

-- Retention: erase customer data from every booking before a date. Returns how many were erased.
-- Only the database owner may run it (e.g. from the Supabase SQL Editor), never the Worker.
create or replace function public.clinic_erase_customers_before(p_workspace uuid, p_before date)
returns integer
language plpgsql set search_path = ''
as $$
declare
  v_erased integer;
begin
  if p_workspace is null or p_workspace = '00000000-0000-0000-0000-000000000000' then
    raise exception 'Invalid workspace' using errcode = '22023';
  end if;
  -- current_date is UTC, so stay a day behind it to keep upcoming bookings in any time zone.
  if p_before is null or p_before >= current_date then
    raise exception 'p_before must be earlier than today' using errcode = '22023';
  end if;

  update public.clinic_bookings b
  set customer_name = null, customer_contact = null, notes = null
  where b.workspace_id = p_workspace
    and b.date < p_before
    and (b.customer_name is not null or b.customer_contact is not null or b.notes is not null);
  get diagnostics v_erased = row_count;
  return v_erased;
end;
$$;
revoke all on function public.clinic_erase_customers_before(uuid,date) from public, anon, authenticated, service_role;
