-- When someone can't make their turn, everyone else in the circle gets an alert.
-- The app adds a row here after the turn is given up; the notify function re-reads it and sends the alert.
-- Saying "No, it didn't happen" about a past day adds nothing.
create table public.gaps (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  ask_id uuid not null references public.asks(id) on delete cascade,
  on_date date,                             -- the day that opened up; null if the ask has no day
  every_week boolean not null default false, -- they gave up the weekly spot, not one day
  person uuid,                              -- who can't make it
  by_user uuid not null references auth.users(id),   -- who said so (them, or an organizer)
  created_at timestamptz not null default now()
);
create index on public.gaps (circle_id);
create index on public.gaps (ask_id);
alter table public.gaps enable row level security;
revoke all on public.gaps from anon, authenticated;
grant insert on public.gaps to authenticated;
create policy gaps_insert on public.gaps for insert
  with check (public.is_member(circle_id) and by_user = auth.uid()
              and exists (select 1 from public.asks a where a.id = ask_id and a.circle_id = gaps.circle_id));
create trigger push_gaps after insert on public.gaps for each row execute function public.push_event();
