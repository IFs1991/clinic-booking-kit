#!/usr/bin/env bash
# CIの使い捨てDB専用。Aの予約が未確定の間にBが競合することを確認する。
set -euo pipefail
[[ "$PGHOST" == 127.0.0.1 && "$PGDATABASE" == clinic_test && "$PGUSER" == postgres ]]
logdir=$(mktemp -d)
trap 'rm -rf "$logdir"' EXIT
workspace=33333333-3333-4333-8333-333333333333
# Worker が予約の確定に使う関数を検証する。
book="select id from public.clinic_create_booking('$workspace','2030-06-03','10:00','10:45','regular','demo',1000);"

# 初回の挿入を終えたセッションを開いたまま保ち、同時挿入によるデッドロックを避ける。
mkfifo "$logdir/session-a"
PGAPPNAME=clinic-a psql -X -v ON_ERROR_STOP=1 < "$logdir/session-a" > "$logdir/a.log" 2>&1 &
a=$!
exec 3>"$logdir/session-a"
echo "begin; set local role service_role; $book" >&3

wait_for_session() {
  for _ in {1..100}; do
    if [[ "$(psql -X -At -v ON_ERROR_STOP=1 -c "select exists(select 1 from pg_stat_activity where datname = current_database() and $1)")" == t ]]; then
      return 0
    fi
    sleep 0.05
  done
  cat "$logdir"/*.log
  return 1
}
wait_for_session "application_name='clinic-a' and state='idle in transaction' and query like '%clinic_create_booking%'"

PGAPPNAME=clinic-b psql -X -v ON_ERROR_STOP=1 -v VERBOSITY=verbose \
  -c "set role service_role; $book" > "$logdir/b.log" 2>&1 &
b=$!
wait_for_session "application_name='clinic-b' and cardinality(pg_blocking_pids(pid)) > 0"
echo 'commit;' >&3
exec 3>&-
wait "$a"
if wait "$b"; then echo '重複する予約が確定しました'; exit 1; fi
grep -q '23P01' "$logdir/b.log" || { cat "$logdir/b.log"; exit 1; }
[[ "$(psql -X -Atc "select count(*) from public.clinic_bookings where date='2030-06-03' and workspace_id='$workspace'")" == 1 ]]
