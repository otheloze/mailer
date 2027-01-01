-- Free mailbox checks per customer (src/lib/mailbox-check.ts). After these, each check costs email credits.
-- Safe to run twice.
create table if not exists public.mailbox_check_allowance (
  user_id uuid primary key references auth.users(id) on delete cascade,
  used integer not null default 0 check (used >= 0),
  updated_at timestamptz not null default now()
);
alter table public.mailbox_check_allowance enable row level security;
revoke all on public.mailbox_check_allowance from anon, authenticated;
grant all on public.mailbox_check_allowance to service_role;

-- Takes up to p_count free checks and returns how many were granted. Only for accounts with full access,
-- so new sign-ups cannot be used to collect free checks.
create or replace function public.claim_free_mailbox_checks(p_user_id uuid, p_count integer, p_allowance integer)
returns integer language plpgsql security definer set search_path = public as $$
declare v_used integer; v_granted integer;
begin
  if p_count < 1 or not public.user_has_full_access(p_user_id) then return 0; end if;
  insert into mailbox_check_allowance (user_id) values (p_user_id) on conflict (user_id) do nothing;
  select used into v_used from mailbox_check_allowance where user_id = p_user_id for update;
  v_granted := least(p_count, greatest(p_allowance - v_used, 0));
  update mailbox_check_allowance set used = used + v_granted, updated_at = now() where user_id = p_user_id;
  return v_granted;
end $$;

create or replace function public.return_free_mailbox_checks(p_user_id uuid, p_count integer)
returns void language sql security definer set search_path = public as $$
  update mailbox_check_allowance set used = greatest(used - greatest(p_count, 0), 0), updated_at = now() where user_id = p_user_id;
$$;

revoke all on function public.claim_free_mailbox_checks(uuid, integer, integer) from public, anon, authenticated;
revoke all on function public.return_free_mailbox_checks(uuid, integer) from public, anon, authenticated;
grant execute on function public.claim_free_mailbox_checks(uuid, integer, integer) to service_role;
grant execute on function public.return_free_mailbox_checks(uuid, integer) to service_role;
notify pgrst, 'reload schema';
