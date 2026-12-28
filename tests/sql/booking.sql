-- Executed against ephemeral PostgreSQL 17 in CI and PGlite locally. Rolls back cleanly.
begin;

do $test$
declare
  client_role text;
  tab constant regclass := 'public.clinic_bookings'::regclass;
  rpc regprocedure;
begin
  if not (select relrowsecurity from pg_class where oid = tab) then
    raise exception 'RLS が無効です';
  end if;
  foreach client_role in array array['anon', 'authenticated', 'service_role'] loop
    if has_any_column_privilege(client_role, tab, 'SELECT, INSERT, UPDATE, REFERENCES')
       or has_table_privilege(client_role, tab, 'DELETE, TRUNCATE, TRIGGER') then
      raise exception '% からテーブルを直接操作できます', client_role;
    end if;
    foreach rpc in array array[
      'public.clinic_book(uuid,date,time,time,text,text,integer)'::regprocedure,
      'public.clinic_list(uuid,date,boolean)'::regprocedure,
      'public.clinic_cancel(uuid,uuid)'::regprocedure,
      'public.clinic_busy_range(uuid,date,date)'::regprocedure,
      'public.clinic_busy_slots(uuid,date,date)'::regprocedure,
      'public.clinic_bookings_page(uuid,date,boolean,integer,integer)'::regprocedure,
      'public.clinic_create_booking(uuid,date,time,time,text,text,integer,text,text,text,text,text,time)'::regprocedure,
      'public.clinic_cancel_booking(uuid,uuid,date,time)'::regprocedure,
      'public.clinic_cancel_by_token(uuid,text,date,time)'::regprocedure,
      'public.clinic_erase_customer(uuid,uuid,date,time)'::regprocedure
    ] loop
      if has_function_privilege(client_role, rpc, 'EXECUTE') <> (client_role = 'service_role') then
        raise exception '% の % に対する実行権限が不正です', client_role, rpc;
      end if;
    end loop;
    if has_function_privilege(client_role, 'public.clinic_erase_customers_before(uuid,date)', 'EXECUTE') then
      raise exception '% から個人情報を一括削除できます', client_role;
    end if;
  end loop;
end
$test$;

set local role service_role;
do $test$
declare
  a constant uuid := '11111111-1111-4111-8111-111111111111';
  b constant uuid := '22222222-2222-4222-8222-222222222222';
  invalid_id uuid;
  day1 constant date := date '2030-02-01';
  first_id uuid;
  first_code text;
  other_id uuid;
  tok_hash constant text := repeat('a', 64);
  created_id uuid;
  replayed_id uuid;
  was_replayed boolean;
  page_total integer;
  page_items jsonb;
begin
  foreach invalid_id in array array[null, '00000000-0000-0000-0000-000000000000'::uuid] loop
    begin
      perform * from public.clinic_list(invalid_id, day1, false);
      raise exception '無効なワークスペースで台帳を取得できました';
    exception when invalid_parameter_value then null;
    end;
    begin
      perform * from public.clinic_book(invalid_id, day1, '10:00', '10:45', 'regular', 'demo', 1000);
      raise exception '無効なワークスペースで予約できました';
    exception when invalid_parameter_value then null;
    end;
    begin
      perform * from public.clinic_cancel(invalid_id, gen_random_uuid());
      raise exception '無効なワークスペースで取消できました';
    exception when invalid_parameter_value then null;
    end;
    begin
      perform * from public.clinic_busy_range(invalid_id, day1, day1);
      raise exception '無効なワークスペースで空き範囲を取得できました';
    exception when invalid_parameter_value then null;
    end;
    begin
      perform * from public.clinic_busy_slots(invalid_id, day1, day1);
      raise exception '無効なワークスペースで予約済みの時間帯を取得できました';
    exception when invalid_parameter_value then null;
    end;
  end loop;

  -- Legacy RPC overlap, isolation, adjacent, cancel & rebook
  select id, code into strict first_id, first_code
    from public.clinic_book(a, day1, '10:00', '10:45', 'regular', '鍼灸施術', 5500);
  if first_code !~ '^[A-F0-9]{10}$' then
    raise exception '予約番号の形式が不正です';
  end if;
  begin
    perform * from public.clinic_book(a, day1, '10:30', '11:00', 'short', 'ポイント施術', 3800);
    raise exception '同じワークスペース内の時間重複を検知できませんでした';
  exception when sqlstate '23P01' then null;
  end;

  select id into strict other_id
    from public.clinic_book(b, day1, '10:00', '10:45', 'regular', '鍼灸施術', 5500);
  if (select count(*) from public.clinic_list(b, day1, false)) <> 1
    or exists (select 1 from public.clinic_list(b, day1, true) where id <> other_id)
    or exists (select 1 from public.clinic_cancel(b, first_id)) then
    raise exception '他ワークスペースの予約を閲覧または取り消せました';
  end if;

  perform * from public.clinic_book(a, day1, '10:45', '11:15', 'short', 'ポイント施術', 3800);
  perform * from public.clinic_book(a, day1 + 1, '10:00', '10:45', 'regular', '鍼灸施術', 5500);
  perform * from public.clinic_cancel(a, first_id);
  if not found then raise exception '自身の予約を取り消せませんでした'; end if;
  perform * from public.clinic_cancel(a, first_id);
  if found then raise exception '同じ予約を二重に取り消せました'; end if;
  perform * from public.clinic_book(a, day1, '10:00', '10:45', 'regular', '鍼灸施術', 5500);

  -- v0.4 starter RPCs: idempotency, busy range, paginated ledger, token cancel & past guard
  select id, replayed into strict created_id, was_replayed
    from public.clinic_create_booking(
      a, day1 + 2, '14:00', '15:00', 'first', '初めての方', 7500,
      '山田 太郎', 'taro@example.com', '肩こり', tok_hash, 'idem-key-001'
    );
  if was_replayed then raise exception '初回作成が replayed になりました'; end if;

  -- Idempotent replay returns exact same row with replayed = true
  select id, replayed into strict replayed_id, was_replayed
    from public.clinic_create_booking(
      a, day1 + 2, '14:00', '15:00', 'first', '初めての方', 7500,
      '山田 太郎', 'taro@example.com', '肩こり', repeat('b', 64), 'idem-key-001'
    );
  if replayed_id <> created_id or not was_replayed then
    raise exception '冪等リプレイが一致しませんでした';
  end if;

  -- Reusing same idempotency key with different time raises P0003
  begin
    perform * from public.clinic_create_booking(
      a, day1 + 2, '15:00', '16:00', 'first', '初めての方', 7500,
      '山田 太郎', 'taro@example.com', '肩こり', repeat('c', 64), 'idem-key-001'
    );
    raise exception '冪等キーの衝突を検知できませんでした';
  exception when sqlstate 'P0003' then null;
  end;

  -- Busy range across 3 days returns only active slots in workspace a
  if (select count(*) from public.clinic_busy_range(a, day1, day1 + 2)) <> 4 then
    raise exception 'clinic_busy_range の件数が不正です';
  end if;
  begin
    perform * from public.clinic_busy_range(a, day1, day1 + 91);
    raise exception '90日超のレンジが許可されました';
  exception when invalid_parameter_value then null;
  end;

  -- clinic_busy_slots returns the same rows as one PII-free JSON array, so max_rows never truncates it
  select total_count, slots into strict page_total, page_items
    from public.clinic_busy_slots(a, day1, day1 + 2);
  if page_total <> 4 or page_items <> (
    select jsonb_agg(to_jsonb(r) order by r.date, r.start_time)
    from public.clinic_busy_range(a, day1, day1 + 2) r
  ) then
    raise exception 'clinic_busy_slots の結果が不正です';
  end if;
  begin
    perform * from public.clinic_busy_slots(a, day1, day1 + 91);
    raise exception '90日超のレンジで予約済みの時間帯を取得できました';
  exception when invalid_parameter_value then null;
  end;

  -- Paginated ledger returns exact total count and omits cancel_token_hash
  select total_count, bookings into strict page_total, page_items
    from public.clinic_bookings_page(a, day1 + 2, false, 10, 0);
  if page_total <> 1 or jsonb_array_length(page_items) <> 1 or (page_items->0 ? 'cancel_token_hash') then
    raise exception 'clinic_bookings_page の結果が不正です';
  end if;

  -- Past booking cannot be cancelled (min_date/min_time after start)
  begin
    perform * from public.clinic_cancel_by_token(a, tok_hash, day1 + 2, '14:01');
    raise exception '過去予約のキャンセルを拒否できませんでした';
  exception when sqlstate 'P0005' then null;
  end;

  -- Future booking cancel by token succeeds and sets cancelled_at
  if not exists (
    select 1 from public.clinic_cancel_by_token(a, tok_hash, day1 + 2, '13:59')
    where id = created_id and status = 'cancelled' and cancelled_at is not null
  ) then
    raise exception 'トークンによるキャンセルに失敗しました';
  end if;

  -- Cancelling again raises P0004 (already cancelled)
  begin
    perform * from public.clinic_cancel_by_token(a, tok_hash, day1 + 2, '13:59');
    raise exception '二重キャンセルを検知できませんでした';
  exception when sqlstate 'P0004' then null;
  end;

  -- Rebooking freed slot succeeds
  perform * from public.clinic_create_booking(
    a, day1 + 2, '14:00', '15:00', 'first', '初めての方', 7500,
    null, null, null, null, null
  );
end
$test$;

-- 保存期間を過ぎた個人情報の一括削除は、DB の所有者だけが実行する。
reset role;
do $test$
declare
  a constant uuid := '11111111-1111-4111-8111-111111111111';
  b constant uuid := '22222222-2222-4222-8222-222222222222';
  remaining text[];
begin
  insert into public.clinic_bookings
    (workspace_id, date, start_time, end_time, service_id, service_name, price, customer_name)
  values
    (a, current_date - 400, '10:00', '10:30', 'short', 'ポイント施術', 3800, 'a-old'),
    (a, current_date - 366, '10:00', '10:30', 'short', 'ポイント施術', 3800, null),
    (a, current_date - 365, '10:00', '10:30', 'short', 'ポイント施術', 3800, 'a-kept'),
    (b, current_date - 400, '10:00', '10:30', 'short', 'ポイント施術', 3800, 'b-other');
  if public.clinic_erase_customers_before(a, current_date - 365) <> 1 then
    raise exception '一括削除の件数が不正です';
  end if;
  select array_agg(customer_name order by customer_name) into remaining
    from public.clinic_bookings where date < current_date and customer_name is not null;
  if remaining is distinct from array['a-kept', 'b-other'] then
    raise exception '一括削除の対象が不正です %', remaining;
  end if;
  begin
    perform public.clinic_erase_customers_before(a, current_date);
    raise exception '今日以降の予約まで一括削除の対象にできました';
  exception when invalid_parameter_value then null;
  end;
end
$test$;

rollback;
