-- Abuse controls checked before every campaign send (src/lib/sending-controls.ts).
-- Written only by the server; administrators manage them through /api/admin/sending-controls.

-- One row per version of a campaign that needed review. The fingerprint covers the content and
-- audience, so editing a campaign after approval needs a new review.
create table if not exists public.campaign_reviews (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.campaigns(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  fingerprint text not null,
  reasons text[] not null default '{}',
  recipients integer not null default 0,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  note text,
  decided_by uuid references auth.users(id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  unique (campaign_id, fingerprint)
);
create index if not exists campaign_reviews_status_idx on public.campaign_reviews (status, created_at);
create index if not exists campaign_reviews_user_idx on public.campaign_reviews (user_id, status);
alter table public.campaign_reviews enable row level security;
revoke all on public.campaign_reviews from anon, authenticated;
grant all on public.campaign_reviews to service_role;

-- Accounts whose sending was paused. stats_since restarts the bounce/complaint count after a resume.
create table if not exists public.sending_controls (
  user_id uuid primary key references auth.users(id) on delete cascade,
  paused_at timestamptz,
  pause_reason text,
  stats_since timestamptz,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
alter table public.sending_controls enable row level security;
revoke all on public.sending_controls from anon, authenticated;
grant all on public.sending_controls to service_role;

create or replace function public.sender_health(p_user_id uuid, p_since timestamptz)
returns table (sent bigint, delivered bigint, bounced bigint, complained bigint)
language sql
stable
set search_path = public
as $$
  select
    count(*) filter (where event_type = 'email.sent'),
    count(*) filter (where event_type = 'email.delivered'),
    count(*) filter (where event_type = 'email.bounced'),
    count(*) filter (where event_type = 'email.complained')
  from public.campaign_events
  where user_id = p_user_id
    and event_type in ('email.sent', 'email.delivered', 'email.bounced', 'email.complained')
    and occurred_at >= p_since;
$$;
revoke all on function public.sender_health(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.sender_health(uuid, timestamptz) to service_role;
