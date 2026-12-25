-- A repeating ask can be every week or every two weeks, counted from its first day (on_date).
-- weekly stays true for both, so everything built for repeats keeps working. Installed apps older than this
-- show every week until they're updated; taking one of the extra weeks is refused below.
alter table public.asks add column every_weeks smallint not null default 1 check (every_weeks in (1, 2));

-- Same as in 0009, with the ask's own interval
create or replace function public.weekly_ask(p_ask uuid, p_date date)
returns public.asks language plpgsql security definer set search_path = public as $$
declare a asks;
begin
  select * into a from asks where id = p_ask for update;
  if a.id is null or not public.is_member(a.circle_id) then raise exception 'That ask is no longer here'; end if;
  if not a.weekly or a.on_date is null or p_date < a.on_date or (p_date - a.on_date) % (7 * a.every_weeks) <> 0 then
    raise exception 'That ask has moved. Check the week again.';
  end if;
  if a.ended_at is not null then raise exception 'That ask was removed'; end if;
  return a;
end $$;
revoke all on function public.weekly_ask(uuid,date) from public, anon, authenticated;
