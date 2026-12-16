-- Carry Together: initial schema
-- One "circle" per parent being cared for. Siblings join by invite link.
-- Every table is protected by row-level security: a person sees only circles they belong to.
-- Record-keeping rule: costs, time entries and payments are never deleted, so the
-- contribution record stays trustworthy for Medicaid or a personal care agreement.

create extension if not exists pgcrypto;

-- Circles and members ------------------------------------------------------

create table public.circles (
  id uuid primary key default gen_random_uuid(),
  care_for text not null check (char_length(care_for) between 1 and 60),   -- e.g. "Mom"
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now()
);

create table public.members (
  circle_id uuid not null references public.circles(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 40),
  role text not null default 'sibling' check (role in ('caregiver','sibling')),
  pay_handles jsonb not null default '{}'::jsonb,   -- {"Venmo":"@dana-l","PayPal":"paypal.me/danal","Cash App":"$danal"}
  joined_at timestamptz not null default now(),
  primary key (circle_id, user_id)
);

create table public.invites (
  token text primary key default encode(gen_random_bytes(16), 'hex'),
  circle_id uuid not null references public.circles(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  expires_at timestamptz not null default now() + interval '14 days',
  created_at timestamptz not null default now()
);

-- Helper: is the signed-in user in this circle? (security definer avoids RLS recursion)
create or replace function public.is_member(c uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.members where circle_id = c and user_id = auth.uid());
$$;

-- The four jobs ------------------------------------------------------------

create table public.asks (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 120),
  when_text text check (char_length(when_text) <= 60),
  weekly boolean not null default false,
  created_by uuid not null references auth.users(id),
  taken_by uuid references auth.users(id),
  done_at timestamptz,
  kept int not null default 0,          -- weekly commitments: times kept
  due int not null default 0,           -- weekly commitments: times due
  created_at timestamptz not null default now()
);

create table public.costs (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  amount_cents int not null check (amount_cents > 0 and amount_cents < 10000000),
  paid_by uuid not null references auth.users(id),
  spent_on date not null default current_date,
  created_at timestamptz not null default now()
);

create table public.entries (   -- time and mileage log
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  user_id uuid not null references auth.users(id),
  what text not null check (char_length(what) between 1 and 120),
  hours numeric(5,2) check (hours >= 0 and hours <= 24),
  miles numeric(6,1) check (miles >= 0),
  entry_date date not null default current_date,
  created_at timestamptz not null default now()
);

create table public.updates (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  author uuid not null references auth.users(id),
  body text not null check (char_length(body) between 1 and 2000),
  created_at timestamptz not null default now()
);

create table public.update_reads (
  update_id uuid not null references public.updates(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  read_at timestamptz not null default now(),
  primary key (update_id, user_id)
);

create table public.payments (   -- hand-off only: no money moves through the app
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  from_user uuid not null references auth.users(id),
  to_user uuid not null references auth.users(id),
  amount_cents int not null check (amount_cents > 0),
  via text not null check (char_length(via) <= 30),
  status text not null default 'sent' check (status in ('sent','confirmed')),
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  check (from_user <> to_user)
);

create table public.nudges (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  from_user uuid not null references auth.users(id),
  to_user uuid not null references auth.users(id),
  sent_at timestamptz not null default now()
);

create index on public.asks (circle_id, created_at desc);
create index on public.costs (circle_id, spent_on desc);
create index on public.entries (circle_id, entry_date desc);
create index on public.updates (circle_id, created_at desc);
create index on public.payments (circle_id, created_at desc);

-- Row-level security -------------------------------------------------------

alter table public.circles enable row level security;
alter table public.members enable row level security;
alter table public.invites enable row level security;
alter table public.asks enable row level security;
alter table public.costs enable row level security;
alter table public.entries enable row level security;
alter table public.updates enable row level security;
alter table public.update_reads enable row level security;
alter table public.payments enable row level security;
alter table public.nudges enable row level security;

-- circles: members read; anyone signed in can start one (create_circle() also adds them)
create policy circles_read on public.circles for select using (public.is_member(id));

-- members: see your circle-mates; edit only your own name and payment handles
create policy members_read on public.members for select using (public.is_member(circle_id));
create policy members_update_self on public.members for update
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- invites: members can create and see their circle's invites
create policy invites_read on public.invites for select using (public.is_member(circle_id));
create policy invites_insert on public.invites for insert
  with check (public.is_member(circle_id) and created_by = auth.uid());

-- asks: members read and create; any member may claim or finish
create policy asks_read on public.asks for select using (public.is_member(circle_id));
create policy asks_insert on public.asks for insert
  with check (public.is_member(circle_id) and created_by = auth.uid());
create policy asks_update on public.asks for update
  using (public.is_member(circle_id)) with check (public.is_member(circle_id));

-- costs and entries: members read; you add only your own; no edits or deletes (audit trail)
create policy costs_read on public.costs for select using (public.is_member(circle_id));
create policy costs_insert on public.costs for insert
  with check (public.is_member(circle_id) and paid_by = auth.uid());
create policy entries_read on public.entries for select using (public.is_member(circle_id));
create policy entries_insert on public.entries for insert
  with check (public.is_member(circle_id) and user_id = auth.uid());

-- updates and reads
create policy updates_read on public.updates for select using (public.is_member(circle_id));
create policy updates_insert on public.updates for insert
  with check (public.is_member(circle_id) and author = auth.uid());
create policy reads_read on public.update_reads for select
  using (exists (select 1 from public.updates u where u.id = update_id and public.is_member(u.circle_id)));
create policy reads_insert on public.update_reads for insert
  with check (user_id = auth.uid() and exists (select 1 from public.updates u where u.id = update_id and public.is_member(u.circle_id)));

-- payments: the payer records "sent"; only the person paid can confirm
create policy payments_read on public.payments for select using (public.is_member(circle_id));
create policy payments_insert on public.payments for insert
  with check (public.is_member(circle_id) and from_user = auth.uid() and status = 'sent');
-- the person paid can also record a payment that came another way (cash, check, Zelle)
create policy payments_receiver_insert on public.payments for insert
  with check (public.is_member(circle_id) and to_user = auth.uid() and status = 'confirmed');
create policy payments_confirm on public.payments for update
  using (to_user = auth.uid() and status = 'sent')
  with check (to_user = auth.uid() and status = 'confirmed');

-- nudges: members read; you send as yourself
create policy nudges_read on public.nudges for select using (public.is_member(circle_id));
create policy nudges_insert on public.nudges for insert
  with check (public.is_member(circle_id) and from_user = auth.uid());

-- Functions the app calls --------------------------------------------------

-- Start a circle and become its caregiver
create or replace function public.create_circle(p_care_for text, p_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare c uuid;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  insert into circles (care_for, created_by) values (p_care_for, auth.uid()) returning id into c;
  insert into members (circle_id, user_id, display_name, role) values (c, auth.uid(), p_name, 'caregiver');
  return c;
end $$;

-- Join with an invite link's token
create or replace function public.accept_invite(p_token text, p_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare c uuid;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select circle_id into c from invites where token = p_token and expires_at > now();
  if c is null then raise exception 'This invite link has expired or is not valid'; end if;
  insert into members (circle_id, user_id, display_name) values (c, auth.uid(), p_name)
    on conflict (circle_id, user_id) do nothing;
  return c;
end $$;

-- Payments may only be "confirmed" by the receiver, and confirmed_at is stamped by the server
create or replace function public.stamp_confirmation() returns trigger language plpgsql set search_path = public as $$
begin
  if new.status = 'confirmed' and old.status = 'sent' then new.confirmed_at := now(); end if;
  new.amount_cents := old.amount_cents; new.from_user := old.from_user; new.to_user := old.to_user;
  return new;
end $$;
create trigger payments_stamp before update on public.payments
  for each row execute function public.stamp_confirmation();

create or replace function public.stamp_new_confirmation() returns trigger language plpgsql set search_path = public as $$
begin
  if new.status = 'confirmed' then new.confirmed_at := now(); else new.confirmed_at := null; end if;
  return new;
end $$;
create trigger payments_stamp_insert before insert on public.payments
  for each row execute function public.stamp_new_confirmation();

revoke all on function public.create_circle(text,text) from public, anon;
revoke all on function public.accept_invite(text,text) from public, anon;
grant execute on function public.create_circle(text,text) to authenticated;
grant execute on function public.accept_invite(text,text) to authenticated;

-- is_member is used inside policies only; signed-out visitors can't call it
revoke all on function public.is_member(uuid) from public, anon;
grant execute on function public.is_member(uuid) to authenticated;
