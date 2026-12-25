-- Any status change tells the rest of the circle: taken, done, changed, removed, didn't happen, doses, medicines,
-- costs, and people joining, leaving or changing role. The database adds the row itself, so this also works from
-- older versions of the app. New asks, giving up a turn, updates, payments and join requests already had alerts.
-- No names or titles are stored here: the notify function reads them fresh when it sends.
create table public.changes (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  kind text not null,
  ask_id uuid references public.asks(id) on delete cascade,
  on_date date,                              -- the day, if it's about one day
  every_time boolean not null default false, -- a repeating ask, every time
  person uuid,                               -- who it's about
  by_user uuid,                              -- who did it
  detail text,                               -- a dose's time or a cost's amount in cents
  created_at timestamptz not null default now()
);
create index on public.changes (circle_id);
create index on public.changes (ask_id);
alter table public.changes enable row level security;
revoke all on public.changes from anon, authenticated;   -- server only
create trigger push_changes after insert on public.changes for each row execute function public.push_event();

-- TG_ARGV[0] is the kind. An alert problem must never block the change itself.
create or replace function public.note_change() returns trigger language plpgsql security definer set search_path = public as $$
declare k text := TG_ARGV[0]; r jsonb := case when TG_OP = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
        o jsonb := case when TG_OP = 'INSERT' then '{}'::jsonb else to_jsonb(old) end;
begin
  if TG_TABLE_NAME = 'asks' then
    insert into changes (circle_id, kind, ask_id, on_date, every_time, person, by_user) values ((r->>'circle_id')::uuid, k, (r->>'id')::uuid,
      case when (r->>'weekly')::boolean then null else (r->>'on_date')::date end, (r->>'weekly')::boolean,
      (case when k in ('missed','freed') then o->>'taken_by' else r->>'taken_by' end)::uuid, auth.uid());
  elsif TG_TABLE_NAME = 'turns' then
    insert into changes (circle_id, kind, ask_id, on_date, person, by_user) values ((r->>'circle_id')::uuid, k, (r->>'ask_id')::uuid,
      (r->>'on_date')::date, coalesce(r->>'user_id', o->>'user_id')::uuid, auth.uid());
  elsif TG_TABLE_NAME = 'members' then
    insert into changes (circle_id, kind, person, by_user) values ((r->>'circle_id')::uuid, k, (r->>'user_id')::uuid, auth.uid());
  else
    insert into changes (circle_id, kind, by_user, detail) values ((r->>'circle_id')::uuid, k, auth.uid(), coalesce(r->>'slot', r->>'amount_cents'));
  end if;
  return null;
exception when others then
  raise warning 'note_change % failed: %', k, sqlerrm;
  return null;
end $$;
revoke all on function public.note_change() from public, anon, authenticated;

-- Things to do. Giving one up is a gap (0010), so only a past day that didn't happen is added here. Yesterday is
-- judged by Pacific time so an evening on the West Coast still counts as today.
create trigger note_ask_taken after update of taken_by on public.asks for each row
  when (new.taken_by is not null and new.taken_by is distinct from old.taken_by and new.done_at is null and new.ended_at is null)
  execute function public.note_change('taken');
create trigger note_ask_missed after update of taken_by on public.asks for each row
  when (new.taken_by is null and old.taken_by is not null and not new.weekly and new.title = old.title and new.done_at is null and new.ended_at is null
        and new.on_date = old.on_date and new.on_date < (now() at time zone 'America/Los_Angeles')::date)
  execute function public.note_change('missed');
-- "update of title" means the edit form: it always sends the title
create trigger note_ask_freed after update of title on public.asks for each row
  when (new.taken_by is null and old.taken_by is not null and new.done_at is null and new.ended_at is null
        and (new.on_date is null or new.weekly or new.on_date >= (now() at time zone 'America/Los_Angeles')::date))
  execute function public.note_change('freed');
create trigger note_ask_changed after update of title on public.asks for each row
  when (new.taken_by is not distinct from old.taken_by and new.done_at is null and new.ended_at is null
        and (new.title, new.on_date, new.at_time, new.weekly, new.every_weeks, new.when_text, new.refill_days)
            is distinct from (old.title, old.on_date, old.at_time, old.weekly, old.every_weeks, old.when_text, old.refill_days))
  execute function public.note_change('changed');
create trigger note_ask_done after update on public.asks for each row
  when (old.done_at is null and new.done_at is not null) execute function public.note_change('done');
create trigger note_ask_kept after update of kept on public.asks for each row
  when (new.kept > old.kept) execute function public.note_change('done');
create trigger note_ask_ended after update on public.asks for each row
  when (old.ended_at is null and new.ended_at is not null) execute function public.note_change('ended');

-- Single days of repeating ones
create trigger note_turn_taken_new after insert on public.turns for each row
  when (new.user_id is not null and new.done_at is null) execute function public.note_change('taken');
create trigger note_turn_taken after update on public.turns for each row
  when (new.user_id is not null and new.user_id is distinct from old.user_id and new.done_at is null) execute function public.note_change('taken');
create trigger note_turn_done_new after insert on public.turns for each row
  when (new.done_at is not null) execute function public.note_change('done');
create trigger note_turn_done after update on public.turns for each row
  when (old.done_at is null and new.done_at is not null) execute function public.note_change('done');
create trigger note_turn_missed_new after insert on public.turns for each row
  when (new.user_id is null and new.on_date < (now() at time zone 'America/Los_Angeles')::date) execute function public.note_change('missed');
create trigger note_turn_missed after update on public.turns for each row
  when (new.user_id is null and old.user_id is not null and pg_trigger_depth() = 0   -- not when someone leaves the circle
        and new.on_date < (now() at time zone 'America/Los_Angeles')::date) execute function public.note_change('missed');

-- Medicines and costs
create trigger note_dose after insert on public.doses for each row execute function public.note_change('dose');
create trigger note_dose_undone after delete on public.doses for each row when (pg_trigger_depth() = 0) execute function public.note_change('dose_undone');
create trigger note_med after insert on public.meds for each row execute function public.note_change('med');
create trigger note_med_stopped after update on public.meds for each row when (old.active and not new.active) execute function public.note_change('med_stopped');
create trigger note_cost after insert on public.costs for each row execute function public.note_change('cost');

-- People. 'joined' replaces the old approval alert, which only the new person got.
drop trigger push_members_approved on public.members;
create trigger note_joined after update on public.members for each row
  when (old.status = 'pending' and new.status = 'active') execute function public.note_change('joined');
create trigger note_declined after update on public.members for each row
  when (old.status = 'pending' and new.status = 'removed') execute function public.note_change('declined');
create trigger note_left after update on public.members for each row
  when (old.status = 'active' and new.status = 'removed') execute function public.note_change('left');
create trigger note_organizer after update on public.members for each row
  when (new.status = 'active' and old.status = 'active' and old.role <> 'caregiver' and new.role = 'caregiver') execute function public.note_change('organizer');
create trigger note_helper after update on public.members for each row
  when (new.status = 'active' and old.status = 'active' and old.role = 'caregiver' and new.role <> 'caregiver') execute function public.note_change('helper');
create trigger note_costs_on after update on public.members for each row
  when (new.status = 'active' and not old.shares_costs and new.shares_costs) execute function public.note_change('costs_on');
create trigger note_costs_off after update on public.members for each row
  when (new.status = 'active' and old.shares_costs and not new.shares_costs) execute function public.note_change('costs_off');
