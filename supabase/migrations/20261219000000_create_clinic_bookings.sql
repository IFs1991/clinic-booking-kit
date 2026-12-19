-- 教材用の予約台帳。1院・施術者1人、日付と時刻は日本時間で保存する。
create table public.clinic_bookings (
  id uuid primary key default gen_random_uuid(),
  code text not null unique default upper(left(replace(gen_random_uuid()::text, '-', ''), 10)),
  date date not null,
  start_time time(0) not null,
  end_time time(0) not null,
  service_id text not null check (service_id ~ '^[a-zA-Z0-9_-]{1,64}$'),
  service_name text not null check (length(service_name) <= 120 and btrim(service_name) <> ''),
  price integer not null check (price >= 0),
  status text not null default 'booked' check (status in ('booked', 'cancelled')),
  created_at timestamptz not null default now(),
  constraint clinic_valid_slot check (
    isfinite(date) and start_time < end_time and end_time < time '24:00'
    and extract(second from start_time) = 0 and extract(second from end_time) = 0
  ),
  -- [開始, 終了) の区間で比較。10:00〜10:45 と 10:30〜11:00 は重複、
  -- 10:45 開始なら隣接。書き込みが競合すると一方を SQLSTATE 23P01 で拒否する。
  constraint clinic_no_overlap exclude using gist (
    tsrange(date + start_time, date + end_time, '[)') with &&
  ) where (status = 'booked')
);

create index clinic_day_order on public.clinic_bookings (date, start_time, created_at);

-- ブラウザ用ロールへの公開ポリシーは作らない。
-- Workers からのみ、Supabase の service_role (BYPASSRLS) でアクセスする。
alter table public.clinic_bookings enable row level security;
revoke all privileges on table public.clinic_bookings from public, anon, authenticated, service_role;
grant select, insert on table public.clinic_bookings to service_role;
grant update (status) on table public.clinic_bookings to service_role;
