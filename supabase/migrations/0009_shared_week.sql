-- The shared week: who is doing what, and when.
-- 1. Asks can have a real day and time (on_date, at_time). A weekly ask repeats every 7 days from on_date.
-- 2. turns holds single weeks of a weekly ask that differ from usual (someone else took it, or the usual
--    person can't make it) or that are done, so a missed week shows as missed.
-- 3. A circle can have more than one organizer. In the database the role is still called 'caregiver', so
--    phones running an older version of the app keep working.
-- Everything here adds to the schema; older app versions ignore the new columns.

alter table public.asks
  add column on_date date,
  add column at_time text check (at_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  add column taken_from date,        -- weekly: the first day the usual person (taken_by) covers
  add column ended_at timestamptz,   -- removed, or a weekly ask that stopped repeating
  add constraint asks_time_needs_day check (at_time is null or on_date is not null);

create table public.turns (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  ask_id uuid not null references public.asks(id) on delete cascade,
  on_date date not null,
  user_id uuid references auth.users(id),   -- null: nobody has this one
  done_at timestamptz,
  created_at timestamptz not null default now(),
  unique (ask_id, on_date)
);
create index on public.turns (circle_id, on_date desc);
alter table public.turns enable row level security;
-- Members read; every change goes through the functions below
revoke all on public.turns from anon, authenticated;
grant select on public.turns to authenticated;
create policy turns_read on public.turns for select using (public.is_member(circle_id));

-- Lock a weekly ask and check the caller and the day
create or replace function public.weekly_ask(p_ask uuid, p_date date)
returns public.asks language plpgsql security definer set search_path = public as $$
declare a asks;
begin
  select * into a from asks where id = p_ask for update;
  if a.id is null or not public.is_member(a.circle_id) then raise exception 'That ask is no longer here'; end if;
  if not a.weekly or a.on_date is null or p_date < a.on_date or (p_date - a.on_date) % 7 <> 0 then
    raise exception 'That ask has moved. Check the week again.';
  end if;
  if a.ended_at is not null then raise exception 'That ask was removed'; end if;
  return a;
end $$;
revoke all on function public.weekly_ask(uuid,date) from public, anon, authenticated;

-- Take one week of a weekly ask, or every week from that day on
create or replace function public.take_turn(p_ask uuid, p_date date, p_every boolean)
returns void language plpgsql security definer set search_path = public as $$
declare a asks; t turns; holder uuid;
begin
  a := public.weekly_ask(p_ask, p_date);
  select * into t from turns where ask_id = p_ask and on_date = p_date;
  holder := case when t.id is not null then t.user_id
                 when a.taken_from is null or p_date >= a.taken_from then a.taken_by end;
  if t.done_at is not null or (holder is not null and holder <> auth.uid()) then raise exception 'Someone already took that one'; end if;
  if p_every then
    if a.taken_by is not null and a.taken_by <> auth.uid() then raise exception 'Someone already does this every week'; end if;
    update asks set taken_by = auth.uid(), taken_from = p_date where id = p_ask;
    delete from turns where ask_id = p_ask and on_date >= p_date and user_id is null and done_at is null;
  else
    insert into turns (circle_id, ask_id, on_date, user_id) values (a.circle_id, p_ask, p_date, auth.uid())
      on conflict (ask_id, on_date) do update set user_id = excluded.user_id;
  end if;
end $$;

-- Give up one week, or every week. The person whose turn it is can, and so can an organizer (someone calls in sick).
create or replace function public.release_turn(p_ask uuid, p_date date, p_every boolean)
returns void language plpgsql security definer set search_path = public as $$
declare a asks; t turns; holder uuid;
begin
  a := public.weekly_ask(p_ask, p_date);
  select * into t from turns where ask_id = p_ask and on_date = p_date;
  if t.done_at is not null then raise exception 'That one is already done'; end if;
  holder := case when p_every then a.taken_by when t.id is not null then t.user_id
                 when a.taken_from is null or p_date >= a.taken_from then a.taken_by end;
  if holder is null then raise exception 'Nobody has that one'; end if;
  if holder <> auth.uid() and not public.is_caregiver(a.circle_id) then raise exception 'Only the person doing it or an organizer can change that'; end if;
  if p_every then
    update asks set taken_by = null, taken_from = null where id = p_ask;
    delete from turns where ask_id = p_ask and on_date >= p_date and user_id = holder and done_at is null;
  else
    insert into turns (circle_id, ask_id, on_date, user_id) values (a.circle_id, p_ask, p_date, null)
      on conflict (ask_id, on_date) do update set user_id = null;
  end if;
end $$;

-- Mark your own turn done. Safe to repeat. (One day of slack because phones are in other time zones.)
create or replace function public.finish_turn(p_ask uuid, p_date date)
returns void language plpgsql security definer set search_path = public as $$
declare a asks; t turns; holder uuid;
begin
  a := public.weekly_ask(p_ask, p_date);
  if p_date > current_date + 1 then raise exception 'That day has not come yet'; end if;
  select * into t from turns where ask_id = p_ask and on_date = p_date;
  holder := case when t.id is not null then t.user_id
                 when a.taken_from is null or p_date >= a.taken_from then a.taken_by end;
  if holder is distinct from auth.uid() then raise exception 'That is not your turn'; end if;
  insert into turns (circle_id, ask_id, on_date, user_id, done_at) values (a.circle_id, p_ask, p_date, auth.uid(), now())
    on conflict (ask_id, on_date) do update set done_at = coalesce(turns.done_at, now());
end $$;

revoke all on function public.take_turn(uuid,date,boolean) from public, anon;
revoke all on function public.release_turn(uuid,date,boolean) from public, anon;
revoke all on function public.finish_turn(uuid,date) from public, anon;
grant execute on function public.take_turn(uuid,date,boolean) to authenticated;
grant execute on function public.release_turn(uuid,date,boolean) to authenticated;
grant execute on function public.finish_turn(uuid,date) to authenticated;

-- Someone who leaves, is removed or deletes their account gives up the single weeks they'd taken
create or replace function public.free_turns() returns trigger language plpgsql security definer set search_path = public as $$
begin
  update turns set user_id = null where circle_id = new.circle_id and user_id = new.user_id
    and done_at is null and on_date >= current_date - 1;
  return null;
end $$;
revoke all on function public.free_turns() from public, anon, authenticated;
create trigger members_free_turns after update on public.members for each row
  when (old.status = 'active' and new.status = 'removed') execute function public.free_turns();

-- More than one organizer --------------------------------------------------
-- An organizer can make a helper an organizer. After that they're equals: neither can remove or demote the
-- other, each can step down on their own, and the last one can't.
create or replace function public.set_organizer(p_circle uuid, p_user uuid, p_on boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_caregiver(p_circle) then raise exception 'Only an organizer can do that'; end if;
  if not p_on and p_user <> auth.uid() then raise exception 'Organizers can only step down themselves'; end if;
  perform 1 from circles where id = p_circle for update;   -- two organizers can't both step down at once
  if not p_on and (select count(*) from members where circle_id = p_circle and role = 'caregiver' and status = 'active') < 2 then
    raise exception 'The circle needs an organizer. Make someone else an organizer first.';
  end if;
  update members set role = case when p_on then 'caregiver' else 'sibling' end
   where circle_id = p_circle and user_id = p_user and status = 'active';
  if not found then raise exception 'That person is not in this circle'; end if;
end $$;
revoke all on function public.set_organizer(uuid,uuid,boolean) from public, anon;
grant execute on function public.set_organizer(uuid,uuid,boolean) to authenticated;

create or replace function public.remove_member(p_circle uuid, p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
declare r text;
begin
  if p_user <> auth.uid() and not public.is_caregiver(p_circle) then raise exception 'Only an organizer can remove people'; end if;
  perform 1 from circles where id = p_circle for update;
  select role into r from members where circle_id = p_circle and user_id = p_user and status = 'active';
  if r is null then raise exception 'That person is not in this circle'; end if;
  if r = 'caregiver' and p_user <> auth.uid() then raise exception 'Organizers can''t remove each other'; end if;
  if r = 'caregiver' and (select count(*) from members where circle_id = p_circle and role = 'caregiver' and status = 'active') = 1 then
    raise exception 'The circle needs an organizer. Make someone else an organizer first.';
  end if;
  update members set status = 'removed', left_at = now() where circle_id = p_circle and user_id = p_user;
  update asks set taken_by = null where circle_id = p_circle and taken_by = p_user and done_at is null;
end $$;

-- Same rules as before, new word in the messages
create or replace function public.decide_member(p_circle uuid, p_user uuid, p_approve boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_caregiver(p_circle) then raise exception 'Only an organizer can approve new members'; end if;
  update members set status = case when p_approve then 'active' else 'removed' end
   where circle_id = p_circle and user_id = p_user and status = 'pending';
  if not found then raise exception 'That person is no longer waiting'; end if;
end $$;

create or replace function public.set_shares_costs(p_circle uuid, p_user uuid, p_shares boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_caregiver(p_circle) then raise exception 'Only an organizer can change who shares costs'; end if;
  update members set shares_costs = p_shares where circle_id = p_circle and user_id = p_user and status = 'active';
  if not found then raise exception 'That person is not in this circle'; end if;
end $$;
