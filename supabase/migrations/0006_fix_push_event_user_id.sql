-- Fix push notifications for asks, updates, nudges and payments (applied to the live database Dec 21, 2026).
--
-- 0005's push_event() read new.user_id inside a CASE. PL/pgSQL resolves every field in the expression,
-- and only the members table has user_id, so the call failed for asks, updates, nudges and payments.
-- The exception handler hid the error, so only join and approval notifications were ever sent.
-- Now every field is read through to_jsonb(new), which works for any table, and a failed send
-- logs a warning instead of disappearing.

create or replace function public.push_event() returns trigger language plpgsql security definer set search_path = public as $$
declare ev text := lower(TG_OP); r jsonb := to_jsonb(new);
begin
  if TG_TABLE_NAME = 'payments' and TG_OP = 'UPDATE' then ev := 'confirmed'; end if;
  if TG_TABLE_NAME = 'members' and TG_OP = 'UPDATE' then ev := 'approved'; end if;
  perform net.http_post(
    url := 'https://hilummdlyzblviruvujq.supabase.co/functions/v1/notify',
    body := jsonb_build_object('table', TG_TABLE_NAME, 'event', ev,
      'id', case when TG_TABLE_NAME = 'members' then null else r ->> 'id' end,
      'circle_id', r ->> 'circle_id',
      'user_id', case when TG_TABLE_NAME = 'members' then r ->> 'user_id' else null end),
    headers := '{"Content-Type":"application/json"}'::jsonb,
    timeout_milliseconds := 5000);
  return null;
exception when others then
  raise warning 'push_event failed: %', sqlerrm;
  return null;
end $$;
