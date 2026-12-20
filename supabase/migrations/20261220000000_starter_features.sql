-- Strategy B starter & AI-agent features:
-- customer metadata, self-service cancel token hashes, idempotency keys,
-- paginated ledger queries, PII-free range availability, and past-booking cancel guard.

alter table public.clinic_bookings
  add column if not exists customer_name text,
  add column if not exists customer_contact text,
  add column if not exists notes text,
  add column if not exists cancel_token_hash text,
  add column if not exists idempotency_key text,
  add column if not exists cancelled_at timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'clinic_customer_name_check'
      and conrelid = 'public.clinic_bookings'::regclass
  ) then
    alter table public.clinic_bookings
      add constraint clinic_customer_name_check
      check (customer_name is null or (length(customer_name) <= 120 and btrim(customer_name) <> ''));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'clinic_customer_contact_check'
      and conrelid = 'public.clinic_bookings'::regclass
  ) then
    alter table public.clinic_bookings
      add constraint clinic_customer_contact_check
      check (customer_contact is null or (length(customer_contact) <= 200 and btrim(customer_contact) <> ''));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'clinic_notes_check'
      and conrelid = 'public.clinic_bookings'::regclass
  ) then
    alter table public.clinic_bookings
      add constraint clinic_notes_check
      check (notes is null or length(notes) <= 500);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'clinic_cancel_token_hash_check'
      and conrelid = 'public.clinic_bookings'::regclass
  ) then
    alter table public.clinic_bookings
      add constraint clinic_cancel_token_hash_check
      check (cancel_token_hash is null or cancel_token_hash ~ '^[0-9a-f]{64}$');
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'clinic_idempotency_key_check'
      and conrelid = 'public.clinic_bookings'::regclass
  ) then
    alter table public.clinic_bookings
      add constraint clinic_idempotency_key_check
      check (idempotency_key is null or (length(idempotency_key) <= 128 and idempotency_key ~ '^[a-zA-Z0-9_.:-]+$'));
  end if;

  -- Scope booking code uniqueness to each workspace instead of globally.
  if exists (
    select 1 from pg_constraint
    where conname = 'clinic_bookings_code_key'
      and conrelid = 'public.clinic_bookings'::regclass
  ) then
    alter table public.clinic_bookings drop constraint clinic_bookings_code_key;
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'clinic_workspace_code_unique'
      and conrelid = 'public.clinic_bookings'::regclass
  ) then
    alter table public.clinic_bookings
      add constraint clinic_workspace_code_unique unique (workspace_id, code);
  end if;
end $$;

create unique index if not exists clinic_bookings_idempotency_idx
  on public.clinic_bookings (workspace_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists clinic_bookings_cancel_token_idx
  on public.clinic_bookings (workspace_id, cancel_token_hash)
  where cancel_token_hash is not null;

create index if not exists clinic_bookings_active_range_idx
  on public.clinic_bookings (workspace_id, date, start_time)
  where status = 'booked';

-- Keep direct table access revoked for all application roles.
revoke all privileges on table public.clinic_bookings from public, anon, authenticated, service_role;

-- Update legacy clinic_cancel to also record cancelled_at.
create or replace function public.clinic_cancel(p_workspace uuid, p_id uuid)
returns setof public.clinic_bookings
language plpgsql security definer set search_path = ''
as $$
begin
  if p_workspace is null or p_workspace = '00000000-0000-0000-0000-000000000000' then
    raise exception 'Invalid workspace' using errcode = '22023';
  end if;
  return query
    update public.clinic_bookings b
    set status = 'cancelled', cancelled_at = now()
    where b.workspace_id = p_workspace and b.id = p_id and b.status = 'booked'
    returning b.*;
end;
$$;
revoke all on function public.clinic_cancel(uuid,uuid) from public, anon, authenticated, service_role;
grant execute on function public.clinic_cancel(uuid,uuid) to service_role;

-- PII-free busy slot lookup across a date range (max 90 days) for availability calendars.
create or replace function public.clinic_busy_range(
  p_workspace uuid,
  p_from date,
  p_to date
)
returns table (
  date date,
  start_time time(0),
  end_time time(0)
)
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
    select b.date, b.start_time, b.end_time
    from public.clinic_bookings b
    where b.workspace_id = p_workspace
      and b.status = 'booked'
      and b.date between p_from and p_to
    order by b.date, b.start_time, b.id;
end;
$$;
revoke all on function public.clinic_busy_range(uuid,date,date) from public, anon, authenticated, service_role;
grant execute on function public.clinic_busy_range(uuid,date,date) to service_role;

-- Paginated admin ledger query returning exact total count without hitting PostgREST max_rows.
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
      b.id, b.workspace_id, b.code, b.date, b.start_time, b.end_time,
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

-- Create booking with customer fields, cancel token hash, idempotency replay, and code retry.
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
  p_idempotency_key text default null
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
  replayed boolean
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
          v_existing.created_at, v_existing.cancelled_at, true;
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
        cancel_token_hash, idempotency_key
      ) values (
        p_workspace, v_code, p_date, p_start_time, p_end_time,
        p_service_id, p_service_name, p_price,
        p_customer_name, p_customer_contact, p_notes,
        p_cancel_token_hash, p_idempotency_key
      )
      returning * into v_created;

      return query select
        v_created.id, v_created.workspace_id, v_created.code, v_created.date,
        v_created.start_time, v_created.end_time, v_created.service_id,
        v_created.service_name, v_created.price, v_created.status,
        v_created.customer_name, v_created.customer_contact, v_created.notes,
        v_created.created_at, v_created.cancelled_at, false;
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
revoke all on function public.clinic_create_booking(uuid,date,time,time,text,text,integer,text,text,text,text,text) from public, anon, authenticated, service_role;
grant execute on function public.clinic_create_booking(uuid,date,time,time,text,text,integer,text,text,text,text,text) to service_role;

-- Admin cancel by booking ID with explicit already-cancelled and past-booking guards.
create or replace function public.clinic_cancel_booking(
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
  cancelled_at timestamptz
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
      b.customer_name, b.customer_contact, b.notes, b.created_at, b.cancelled_at;
end;
$$;
revoke all on function public.clinic_cancel_booking(uuid,uuid,date,time) from public, anon, authenticated, service_role;
grant execute on function public.clinic_cancel_booking(uuid,uuid,date,time) to service_role;

-- Patient / AI-agent self-service cancel by SHA-256 hash of cancelToken.
create or replace function public.clinic_cancel_by_token(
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
  cancelled_at timestamptz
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
      b.service_id, b.service_name, b.price, b.status, b.created_at, b.cancelled_at;
end;
$$;
revoke all on function public.clinic_cancel_by_token(uuid,text,date,time) from public, anon, authenticated, service_role;
grant execute on function public.clinic_cancel_by_token(uuid,text,date,time) to service_role;
