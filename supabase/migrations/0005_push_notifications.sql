-- Push notifications. Each phone or browser that turns notifications on saves its address here.
-- Database triggers tell the `notify` edge function that something happened (only a table name and row id);
-- the function re-reads the row itself, so a forged call can't send made-up text, and push_log makes sure
-- each event is sent once at most.

create extension if not exists pg_net;

create table public.push_subs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('fcm','web')),
  token text not null unique check (char_length(token) <= 4000),   -- FCM token, or a Web Push subscription (JSON)
  created_at timestamptz not null default now()
);
create index on public.push_subs (user_id);
alter table public.push_subs enable row level security;
-- You see and manage only your own devices
create policy push_subs_read on public.push_subs for select using (user_id = auth.uid());
create policy push_subs_insert on public.push_subs for insert with check (user_id = auth.uid());
create policy push_subs_delete on public.push_subs for delete using (user_id = auth.uid());

-- A device that moves to another account takes its token along
create or replace function public.save_push_sub(p_kind text, p_token text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  insert into push_subs (user_id, kind, token) values (auth.uid(), p_kind, p_token)
    on conflict (token) do update set user_id = excluded.user_id, kind = excluded.kind, created_at = now();
end $$;
revoke all on function public.save_push_sub(text,text) from public, anon;
grant execute on function public.save_push_sub(text,text) to authenticated;

-- Events already sent (server only; no one else can read or write it)
create table public.push_log (key text primary key, sent_at timestamptz not null default now());
alter table public.push_log enable row level security;
revoke all on public.push_log from anon, authenticated;

-- Tell the edge function about an event
create or replace function public.push_event() returns trigger language plpgsql security definer set search_path = public as $$
declare ev text := lower(TG_OP);
begin
  if TG_TABLE_NAME = 'payments' and TG_OP = 'UPDATE' then ev := 'confirmed'; end if;
  if TG_TABLE_NAME = 'members' and TG_OP = 'UPDATE' then ev := 'approved'; end if;
  perform net.http_post(
    url := 'https://hilummdlyzblviruvujq.supabase.co/functions/v1/notify',
    body := jsonb_build_object('table', TG_TABLE_NAME, 'event', ev,
      'id', case when TG_TABLE_NAME = 'members' then null else (to_jsonb(new) ->> 'id') end,
      'circle_id', new.circle_id,
      'user_id', case when TG_TABLE_NAME = 'members' then new.user_id else null end),
    headers := '{"Content-Type":"application/json"}'::jsonb,
    timeout_milliseconds := 5000);
  return null;
exception when others then
  return null;   -- a notification problem must never block saving the ask, update or payment
end $$;

create trigger push_asks after insert on public.asks for each row execute function public.push_event();
create trigger push_updates after insert on public.updates for each row execute function public.push_event();
create trigger push_nudges after insert on public.nudges for each row execute function public.push_event();
create trigger push_payments_new after insert on public.payments for each row execute function public.push_event();
create trigger push_payments_confirmed after update on public.payments for each row
  when (old.status = 'sent' and new.status = 'confirmed') execute function public.push_event();
create trigger push_members_pending after insert on public.members for each row
  when (new.status = 'pending') execute function public.push_event();
create trigger push_members_approved after update on public.members for each row
  when (old.status = 'pending' and new.status = 'active') execute function public.push_event();
