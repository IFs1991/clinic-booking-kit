-- 旧版の共有台帳はゼロUUIDで隔離し、誰の実習にも引き継がない。
-- 新しい予約には必ずWorkerから実習環境のIDを渡す。
alter table public.clinic_bookings
  add column workspace_id uuid not null default '00000000-0000-0000-0000-000000000000';
alter table public.clinic_bookings alter column workspace_id drop default;

-- UUIDを両端含みの1点の範囲にすると、2つの範囲が重なるのは同じIDのときだけ。
-- 標準の範囲型用GiSTで、同じ実習環境かつ重なる時間帯の二重予約を防ぐ。
create type public.clinic_workspace_range as range (subtype = uuid);
alter table public.clinic_bookings drop constraint clinic_no_overlap;
alter table public.clinic_bookings
  add constraint clinic_no_overlap exclude using gist (
    public.clinic_workspace_range(workspace_id, workspace_id, '[]') with &&,
    tsrange(date + start_time, date + end_time, '[)') with &&
  ) where (status = 'booked');

drop index public.clinic_day_order;
create index clinic_day_order on public.clinic_bookings (workspace_id, date, start_time, created_at);

-- RLSをバイパスするservice_roleにも、テーブルの直接操作は許可しない。
revoke all privileges on table public.clinic_bookings from public, anon, authenticated, service_role;
revoke update (status) on table public.clinic_bookings from public, anon, authenticated, service_role;

-- p_workspace はWorkerで認証した実習環境。ブラウザからIDを受け取らない。
create function public.clinic_list(p_workspace uuid, p_date date, p_active_only boolean)
returns setof public.clinic_bookings
language plpgsql stable security definer set search_path = ''
as $$
begin
  if p_workspace is null or p_workspace = '00000000-0000-0000-0000-000000000000' then
    raise exception 'Invalid workspace' using errcode = '22023';
  end if;
  return query
    select b.* from public.clinic_bookings b
    where b.workspace_id = p_workspace and b.date = p_date
      and (p_active_only is false or b.status = 'booked')
    order by b.start_time, b.created_at, b.id;
end;
$$;
revoke all on function public.clinic_list(uuid,date,boolean) from public, anon, authenticated, service_role;
grant execute on function public.clinic_list(uuid,date,boolean) to service_role;

create function public.clinic_book(
  p_workspace uuid, p_date date, p_start_time time, p_end_time time,
  p_service_id text, p_service_name text, p_price integer
)
returns setof public.clinic_bookings
language plpgsql security definer set search_path = ''
as $$
begin
  if p_workspace is null or p_workspace = '00000000-0000-0000-0000-000000000000' then
    raise exception 'Invalid workspace' using errcode = '22023';
  end if;
  -- 同じ台帳・同じ日の予約確定だけを直列化。GiSTの同時挿入で双方が
  -- 相手の確定待ちになることを避ける。ロックはトランザクション終了時に解放。
  perform pg_advisory_xact_lock(hashtextextended(p_workspace::text, p_date - date '2000-01-01'));
  return query
    insert into public.clinic_bookings
      (workspace_id, date, start_time, end_time, service_id, service_name, price)
    values
      (p_workspace, p_date, p_start_time, p_end_time, p_service_id, p_service_name, p_price)
    returning *;
end;
$$;
revoke all on function public.clinic_book(uuid,date,time,time,text,text,integer) from public, anon, authenticated, service_role;
grant execute on function public.clinic_book(uuid,date,time,time,text,text,integer) to service_role;

create function public.clinic_cancel(p_workspace uuid, p_id uuid)
returns setof public.clinic_bookings
language plpgsql security definer set search_path = ''
as $$
begin
  if p_workspace is null or p_workspace = '00000000-0000-0000-0000-000000000000' then
    raise exception 'Invalid workspace' using errcode = '22023';
  end if;
  -- IDが存在しない場合も、別の実習環境の予約の場合も、取り消し済みの場合も0件。
  return query
    update public.clinic_bookings b set status = 'cancelled'
    where b.workspace_id = p_workspace and b.id = p_id and b.status = 'booked'
    returning b.*;
end;
$$;
revoke all on function public.clinic_cancel(uuid,uuid) from public, anon, authenticated, service_role;
grant execute on function public.clinic_cancel(uuid,uuid) to service_role;
