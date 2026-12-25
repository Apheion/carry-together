-- Refill reminders. A refill is an ask with a day and refill_days (how many days a refill lasts). It holds no
-- medicine details: the app asks people to leave the medicine's name out.
-- 1. Picking one up (done_at) creates the next, counted from the day it was picked up. This runs in the database,
--    so it also works when someone taps Done in an older version of the app.
-- 2. Once a day, check_refills() adds an alert for refills due within 3 days, and one the day after a refill was
--    missed. The notify function re-reads each and sends it. A day the check doesn't run is caught up the next.

alter table public.asks
  add column refill_days int check (refill_days between 1 and 365),
  add column picked_up_on date,                                             -- the day on the phone of whoever picked it up
  add column refill_of uuid unique references public.asks(id) on delete set null,   -- the refill before this one
  add constraint asks_refill_shape check (refill_days is null or (on_date is not null and not weekly));

create or replace function public.next_refill() returns trigger language plpgsql security definer set search_path = public as $$
declare got date; due date;
begin
  -- Older apps don't send the day. Eastern time is used then: it's where most of the first circles are.
  got := least(coalesce(new.picked_up_on, (new.done_at at time zone 'America/New_York')::date), current_date + 1);
  due := got + new.refill_days;
  -- The usual person keeps it, even if someone else picked this one up
  insert into asks (circle_id, title, when_text, on_date, created_by, taken_by, refill_days, refill_of)
    values (new.circle_id, new.title, to_char(due, 'FMDy, FMMon FMDD'), due, new.created_by, old.taken_by, new.refill_days, new.id)
    on conflict (refill_of) do nothing;
  return null;
end $$;
revoke all on function public.next_refill() from public, anon, authenticated;
create trigger asks_next_refill after update on public.asks for each row
  when (old.done_at is null and new.done_at is not null and new.refill_days is not null and new.ended_at is null)
  execute function public.next_refill();

-- The next refill in a series isn't news, so it doesn't send the "needs help" alert
drop trigger push_asks on public.asks;
create trigger push_asks after insert on public.asks for each row when (new.refill_of is null) execute function public.push_event();

-- One row per alert. Moving a refill to another day allows new alerts for the new day.
create table public.refill_alerts (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  ask_id uuid not null references public.asks(id) on delete cascade,
  kind text not null check (kind in ('soon','late')),
  on_date date not null,
  created_at timestamptz not null default now(),
  unique (ask_id, kind, on_date)
);
create index on public.refill_alerts (circle_id);
alter table public.refill_alerts enable row level security;
revoke all on public.refill_alerts from anon, authenticated;   -- server only
create trigger push_refill_alerts after insert on public.refill_alerts for each row execute function public.push_event();

create or replace function public.check_refills() returns void language sql security definer set search_path = public as $$
  insert into refill_alerts (circle_id, ask_id, kind, on_date)
  select circle_id, id, case when on_date < current_date then 'late' else 'soon' end, on_date
    from asks
   where refill_days is not null and done_at is null and ended_at is null and on_date <= current_date + 3
  on conflict (ask_id, kind, on_date) do nothing;
$$;
revoke all on function public.check_refills() from public, anon, authenticated;

-- 17:00 UTC is midday Eastern and morning Pacific, and the same calendar day across the United States
create extension if not exists pg_cron;
select cron.schedule('check-refills', '0 17 * * *', 'select public.check_refills()');
