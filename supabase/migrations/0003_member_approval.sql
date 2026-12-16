-- New members wait for the caregiver's approval; caregivers can remove people; anyone can leave.
-- Removed people keep their history in the record but lose all access.

alter table public.members add column status text not null default 'active'
  check (status in ('active','pending','removed'));

-- Only active members count as members for every data rule
create or replace function public.is_member(c uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.members where circle_id = c and user_id = auth.uid() and status = 'active');
$$;

create or replace function public.is_caregiver(c uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.members where circle_id = c and user_id = auth.uid() and status = 'active' and role = 'caregiver');
$$;
revoke all on function public.is_caregiver(uuid) from public, anon;
grant execute on function public.is_caregiver(uuid) to authenticated;

-- A waiting or removed person can see their own membership row and the circle's name, nothing else
drop policy members_read on public.members;
create policy members_read on public.members for select
  using (public.is_member(circle_id) or user_id = auth.uid());
drop policy circles_read on public.circles;
create policy circles_read on public.circles for select
  using (public.is_member(id) or exists (select 1 from public.members m where m.circle_id = id and m.user_id = auth.uid() and m.status = 'pending'));

-- People may edit only their own name and payment handles, never their status or role
revoke update on public.members from authenticated;
grant update (display_name, pay_handles) on public.members to authenticated;
drop policy members_update_self on public.members;
create policy members_update_self on public.members for update
  using (user_id = auth.uid() and status = 'active') with check (user_id = auth.uid());

-- Joining by invite now waits for approval
create or replace function public.accept_invite(p_token text, p_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare c uuid;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select circle_id into c from invites where token = p_token and expires_at > now();
  if c is null then raise exception 'This invite link has expired or is not valid'; end if;
  insert into members (circle_id, user_id, display_name, status) values (c, auth.uid(), p_name, 'pending')
    on conflict (circle_id, user_id) do nothing;
  return c;
end $$;

-- Caregiver approves or declines someone waiting
create or replace function public.decide_member(p_circle uuid, p_user uuid, p_approve boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_caregiver(p_circle) then raise exception 'Only the caregiver can approve new members'; end if;
  update members set status = case when p_approve then 'active' else 'removed' end
   where circle_id = p_circle and user_id = p_user and status = 'pending';
  if not found then raise exception 'That person is no longer waiting'; end if;
end $$;

-- Caregiver removes someone, or a person leaves. The last caregiver can't leave.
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
  update members set status = 'removed' where circle_id = p_circle and user_id = p_user;
  update asks set taken_by = null where circle_id = p_circle and taken_by = p_user and done_at is null;
end $$;

revoke all on function public.decide_member(uuid,uuid,boolean) from public, anon;
revoke all on function public.remove_member(uuid,uuid) from public, anon;
grant execute on function public.decide_member(uuid,uuid,boolean) to authenticated;
grant execute on function public.remove_member(uuid,uuid) to authenticated;
