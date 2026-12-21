-- iPhone notifications go straight to Apple: allow 'apns' device tokens beside Firebase ('fcm') and Web Push ('web').
alter table public.push_subs drop constraint if exists push_subs_kind_check;
alter table public.push_subs add constraint push_subs_kind_check check (kind in ('fcm', 'web', 'apns'));
