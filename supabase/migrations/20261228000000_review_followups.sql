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
