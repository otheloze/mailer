-- Paid mailbox check packs bought with Paystack or PayPal (src/lib/check-packs.ts). Safe to run twice.
alter table public.mailbox_check_allowance add column if not exists paid integer not null default 0 check (paid >= 0);

create table if not exists public.mailbox_check_orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  checks integer not null check (checks > 0),
  amount_minor integer not null check (amount_minor > 0),
  currency text not null check (currency in ('USD', 'NGN')),
  payment_provider text not null check (payment_provider in ('paypal', 'paystack')),
  provider_reference text not null unique,
  status text not null default 'pending' check (status in ('pending', 'paid')),
  paid_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.mailbox_check_orders enable row level security;
revoke all on public.mailbox_check_orders from anon, authenticated;
grant all on public.mailbox_check_orders to service_role;

-- Marks an order paid and adds its checks, once, in one step.
create or replace function public.mark_mailbox_order_paid(p_provider text, p_reference text, p_amount_minor bigint, p_currency text)
returns text language plpgsql security definer set search_path = public as $$
declare v_order mailbox_check_orders%rowtype;
begin
  select * into v_order from mailbox_check_orders where payment_provider = p_provider and provider_reference = p_reference for update;
  if not found then return 'not_found'; end if;
  if v_order.status = 'paid' then return 'paid'; end if;
  if p_amount_minor is distinct from v_order.amount_minor or upper(coalesce(p_currency, '')) <> v_order.currency then return 'mismatch'; end if;
  update mailbox_check_orders set status = 'paid', paid_at = now() where id = v_order.id;
  insert into mailbox_check_allowance (user_id, paid) values (v_order.user_id, v_order.checks)
    on conflict (user_id) do update set paid = mailbox_check_allowance.paid + excluded.paid, updated_at = now();
  return 'paid';
end $$;

-- Takes up to p_count checks: free ones first (accounts with full access only), then bought ones.
create or replace function public.claim_mailbox_checks(p_user_id uuid, p_count integer, p_allowance integer)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_used integer; v_paid integer; v_free integer := 0; v_bought integer;
begin
  if p_count < 1 then return jsonb_build_object('free', 0, 'paid', 0); end if;
  insert into mailbox_check_allowance (user_id) values (p_user_id) on conflict (user_id) do nothing;
  select used, paid into v_used, v_paid from mailbox_check_allowance where user_id = p_user_id for update;
  if public.user_has_full_access(p_user_id) then v_free := least(p_count, greatest(p_allowance - v_used, 0)); end if;
  v_bought := least(p_count - v_free, v_paid);
  update mailbox_check_allowance set used = used + v_free, paid = paid - v_bought, updated_at = now() where user_id = p_user_id;
  return jsonb_build_object('free', v_free, 'paid', v_bought);
end $$;

create or replace function public.return_mailbox_checks(p_user_id uuid, p_free integer, p_paid integer)
returns void language sql security definer set search_path = public as $$
  update mailbox_check_allowance set used = greatest(used - greatest(p_free, 0), 0), paid = paid + greatest(p_paid, 0), updated_at = now() where user_id = p_user_id;
$$;

revoke all on function public.mark_mailbox_order_paid(text, text, bigint, text) from public, anon, authenticated;
revoke all on function public.claim_mailbox_checks(uuid, integer, integer) from public, anon, authenticated;
revoke all on function public.return_mailbox_checks(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.mark_mailbox_order_paid(text, text, bigint, text) to service_role;
grant execute on function public.claim_mailbox_checks(uuid, integer, integer) to service_role;
grant execute on function public.return_mailbox_checks(uuid, integer, integer) to service_role;
notify pgrst, 'reload schema';
