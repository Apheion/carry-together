-- 1. Former members stay in the money math.
--    Before this, a removed person's costs dropped out of the split and nobody owed them anything.
--    Now members.left_at records when someone left (removed, left, or deleted their account). The app keeps
--    former members in the ledger: they're paid back for what they bought and keep their share of costs spent
--    on or before the day they left (see docs/ledger.js). A declined join request never sets left_at, so
--    someone who was never let in is never part of the split.
-- 2. Because a former member can't open the circle any more, the caregiver may confirm a payment sent to them.
-- 3. delete_my_account(): deletes the caller's account from inside the app (Apple guideline 5.1.1(v)).

alter table public.members add column left_at timestamptz;

create or replace function public.remove_member(p_circle uuid, p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
declare r text;
begin
  if p_user <> auth.uid() and not public.is_caregiver(p_circle) then raise exception 'Only the caregiver can remove people'; end if;
  select role into r from members where circle_id = p_circle and user_id = p_user and status = 'active';
  if r is null then raise exception 'That person is not in this circle'; end if;
  if r = 'caregiver' and (select count(*) from members where circle_id = p_circle and role = 'caregiver' and status = 'active') = 1 then
    raise exception 'The circle needs a caregiver. Make someone else caregiver first.';
  end if;
  update members set status = 'removed', left_at = now() where circle_id = p_circle and user_id = p_user;
  update asks set taken_by = null where circle_id = p_circle and taken_by = p_user and done_at is null;
end $$;

create policy payments_confirm_former on public.payments for update
  using (status = 'sent' and public.is_caregiver(circle_id)
         and exists (select 1 from public.members m where m.circle_id = payments.circle_id and m.user_id = payments.to_user
                     and m.status = 'removed' and m.left_at is not null))
  with check (status = 'confirmed');

-- Delete my account. For each circle the person is in:
--   * a join request still waiting, or one that was declined: the row is deleted;
--   * a circle where nobody else is active: the whole circle and its record are deleted;
--   * otherwise they become "Former member" (name and payment usernames erased). What they logged stays in the
--     circle's record, as the privacy policy says. If they were the only caregiver, the longest-standing
--     active member becomes caregiver. Asks they'd claimed go back to open.
-- Then their invite links, notification devices, sign-in identities and sessions are deleted, and the login is
-- anonymized and locked, so the email address can be used again for a fresh account. The login row itself is
-- kept (not hard-deleted) because the record's entries still point at it.
create or replace function public.delete_my_account()
returns void language plpgsql security definer set search_path = public, auth as $$
declare uid uuid := auth.uid(); m record; others int; heir uuid;
begin
  if uid is null then raise exception 'not signed in'; end if;
  for m in select * from public.members where user_id = uid loop
    if m.status = 'pending' or (m.status = 'removed' and m.left_at is null) then
      delete from public.members where circle_id = m.circle_id and user_id = uid;
      continue;
    end if;
    if m.status = 'active' then
      select count(*) into others from public.members where circle_id = m.circle_id and status = 'active' and user_id <> uid;
      if others = 0 then
        delete from public.circles where id = m.circle_id;   -- cascades to everything in the circle
        continue;
      end if;
      if m.role = 'caregiver' and not exists (select 1 from public.members where circle_id = m.circle_id and status = 'active'
                                              and role = 'caregiver' and user_id <> uid) then
        select user_id into heir from public.members where circle_id = m.circle_id and status = 'active' and user_id <> uid
          order by joined_at limit 1;
        update public.members set role = 'caregiver' where circle_id = m.circle_id and user_id = heir;
      end if;
      update public.asks set taken_by = null where circle_id = m.circle_id and taken_by = uid and done_at is null;
    end if;
    update public.members set status = 'removed', left_at = coalesce(left_at, now()), role = 'sibling',
           display_name = 'Former member', pay_handles = '{}'::jsonb
     where circle_id = m.circle_id and user_id = uid;
  end loop;
  delete from public.invites where created_by = uid;
  delete from public.push_subs where user_id = uid;
  delete from auth.identities where user_id = uid;
  delete from auth.sessions where user_id = uid;
  delete from auth.refresh_tokens where user_id = uid::text;
  delete from auth.one_time_tokens where user_id = uid;
  update auth.users set email = 'deleted-' || uid || '@deleted.invalid', phone = null, encrypted_password = '',
         raw_user_meta_data = '{}'::jsonb, banned_until = 'infinity', deleted_at = now(), updated_at = now()
   where id = uid;
end $$;

revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
