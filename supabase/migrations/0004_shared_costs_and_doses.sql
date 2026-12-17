-- 1. Not everyone in a circle shares costs (a babysitter, a dog walker, paid help).
--    The caregiver decides who is in the cost split. Anyone can still be paid back for what they spent.
-- 2. A shared dose log: the circle lists medications and their times; whoever gives a dose taps
--    "Gave it" so nobody gives it twice. Doses are part of the record.

alter table public.members add column shares_costs boolean not null default true;

-- Caregiver puts someone in or out of the cost split
create or replace function public.set_shares_costs(p_circle uuid, p_user uuid, p_shares boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_caregiver(p_circle) then raise exception 'Only the caregiver can change who shares costs'; end if;
  update members set shares_costs = p_shares where circle_id = p_circle and user_id = p_user and status = 'active';
  if not found then raise exception 'That person is not in this circle'; end if;
end $$;
revoke all on function public.set_shares_costs(uuid,uuid,boolean) from public, anon;
grant execute on function public.set_shares_costs(uuid,uuid,boolean) to authenticated;

-- Medications -------------------------------------------------------------

create table public.meds (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),          -- e.g. "Carprofen"
  dose text check (char_length(dose) <= 60),                              -- e.g. "75 mg, with food"
  times text[] not null check (cardinality(times) between 1 and 6),       -- local clock times, "08:00"
  active boolean not null default true,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  stopped_at timestamptz
);

create table public.doses (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  med_id uuid not null references public.meds(id) on delete cascade,
  due_date date not null,          -- the day of the dose, on the giver's phone
  slot text not null,              -- which of the med's times, "08:00"
  given_by uuid not null references auth.users(id),
  given_at timestamptz not null default now(),
  unique (med_id, due_date, slot)  -- a dose can be marked given only once: no double doses
);
create index on public.meds (circle_id);
create index on public.doses (circle_id, due_date desc);

alter table public.meds enable row level security;
alter table public.doses enable row level security;

create policy meds_read on public.meds for select using (public.is_member(circle_id));
create policy meds_insert on public.meds for insert
  with check (public.is_member(circle_id) and created_by = auth.uid() and active);
-- Only stopping a medication is allowed, by the caregiver or whoever added it
revoke update on public.meds from authenticated;
grant update (active, stopped_at) on public.meds to authenticated;
create policy meds_stop on public.meds for update
  using (public.is_member(circle_id) and (created_by = auth.uid() or public.is_caregiver(circle_id)))
  with check (not active);

create policy doses_read on public.doses for select using (public.is_member(circle_id));
create policy doses_insert on public.doses for insert
  with check (public.is_member(circle_id) and given_by = auth.uid()
              and exists (select 1 from public.meds m where m.id = med_id and m.circle_id = doses.circle_id and m.active));
-- A tap by mistake can be undone by the same person within 10 minutes; after that it's part of the record
create policy doses_undo on public.doses for delete
  using (given_by = auth.uid() and given_at > now() - interval '10 minutes');

-- The server sets when a dose was given and when a med was stopped
create or replace function public.stamp_dose() returns trigger language plpgsql set search_path = public as $$
begin new.given_at := now(); return new; end $$;
create trigger doses_stamp before insert on public.doses for each row execute function public.stamp_dose();

create or replace function public.stamp_med_stop() returns trigger language plpgsql set search_path = public as $$
begin
  new.name := old.name; new.dose := old.dose; new.times := old.times; new.created_by := old.created_by;
  if old.active and not new.active then new.stopped_at := now(); else new.stopped_at := old.stopped_at; new.active := old.active; end if;
  return new;
end $$;
create trigger meds_stamp before update on public.meds for each row execute function public.stamp_med_stop();
