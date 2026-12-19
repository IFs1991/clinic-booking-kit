-- CIの使い捨てDBおよびPGliteで実行。成功時もテストデータを残さない。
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
      'public.clinic_cancel(uuid,uuid)'::regprocedure
    ] loop
      if has_function_privilege(client_role, rpc, 'EXECUTE') <> (client_role = 'service_role') then
        raise exception '% の % に対する実行権限が不正です', client_role, rpc;
      end if;
    end loop;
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
begin
  foreach invalid_id in array array[null, '00000000-0000-0000-0000-000000000000'::uuid] loop
    begin
      perform * from public.clinic_list(invalid_id, day1, false);
      raise exception '無効な実習環境で台帳を取得できました';
    exception when invalid_parameter_value then null;
    end;
    begin
      perform * from public.clinic_book(invalid_id, day1, '10:00', '10:45', 'regular', 'demo', 1000);
      raise exception '無効な実習環境で予約できました';
    exception when invalid_parameter_value then null;
    end;
    begin
      perform * from public.clinic_cancel(invalid_id, gen_random_uuid());
      raise exception '無効な実習環境で取消処理が実行できました';
    exception when invalid_parameter_value then null;
    end;
  end loop;

  select id, code into strict first_id, first_code
    from public.clinic_book(a, day1, '10:00', '10:45', 'regular', '鍼灸施術', 5500);
  if first_code !~ '^[A-F0-9]{10}$' then
    raise exception '予約番号の形式が不正です';
  end if;
  begin
    perform * from public.clinic_book(a, day1, '10:30', '11:00', 'short', 'ポイント施術', 3800);
    raise exception '同じ実習環境内の時間重複を検知できませんでした';
  exception when sqlstate '23P01' then null;
  end;

  -- 別の実習環境なら同じ時間帯に予約できる。互いの予約は閲覧・取消できない。
  select id into strict other_id
    from public.clinic_book(b, day1, '10:00', '10:45', 'regular', '鍼灸施術', 5500);
  if (select count(*) from public.clinic_list(b, day1, false)) <> 1
    or exists (select 1 from public.clinic_list(b, day1, true) where id <> other_id)
    or exists (select 1 from public.clinic_cancel(b, first_id)) then
    raise exception '他の実習環境の予約を閲覧または取り消せました';
  end if;

  -- 開始と終了が隣り合う場合や別日の場合は受け付ける。
  perform * from public.clinic_book(a, day1, '10:45', '11:15', 'short', 'ポイント施術', 3800);
  perform * from public.clinic_book(a, day1 + 1, '10:00', '10:45', 'regular', '鍼灸施術', 5500);
  perform * from public.clinic_cancel(a, first_id);
  if not found then raise exception '自身の予約を取り消せませんでした'; end if;
  perform * from public.clinic_cancel(a, first_id);
  if found then raise exception '同じ予約を二重に取り消せました'; end if;
  perform * from public.clinic_book(a, day1, '10:00', '10:45', 'regular', '鍼灸施術', 5500);
  if (select count(*) from public.clinic_list(a, day1, true)) <> 2
     or (select count(*) from public.clinic_list(a, day1, false)) <> 3
     or not exists (select 1 from public.clinic_list(a, day1, false)
                    where id = first_id and status = 'cancelled')
     or not exists (select 1 from public.clinic_list(b, day1, true) where id = other_id) then
    raise exception '取消履歴、再予約または実習環境の分離が正しくありません';
  end if;
end
$test$;

rollback;
