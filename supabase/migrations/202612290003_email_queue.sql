-- Our own campaign queue, block list and one-click unsubscribe (src/lib/send-queue.ts).
-- Adds to the existing schema only, so the previous version of the site keeps working. Safe to run twice.

-- ---------------------------------------------------------------------------
-- 1. Addresses that must never get marketing email again, for any workspace.
--    Kept apart from contacts, so deleting and re-importing a contact cannot undo an opt-out.
-- ---------------------------------------------------------------------------
create table if not exists public.email_suppressions (
  email text primary key check (email = lower(email)),
  reason text not null check (reason in ('unsubscribed', 'bounced', 'complained')),
  source text not null default 'event',
  created_at timestamptz not null default now()
);
create index if not exists contact_emails_email_idx on public.contact_emails (email);

-- ---------------------------------------------------------------------------
-- 2. One row per send of a campaign (content frozen at that moment) and one per recipient.
-- ---------------------------------------------------------------------------
create table if not exists public.campaign_sends (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid references public.campaigns(id) on delete set null,
  user_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'preparing' check (status in ('preparing', 'queued', 'sending', 'sent', 'failed', 'canceled')),
  run_at timestamptz not null,
  from_address text not null,
  reply_to text,
  subject text not null,
  html text not null,
  text_content text not null default '',
  credit_key text not null unique,
  recipients integer not null default 0,
  stop_reason text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  settled_at timestamptz
);
create unique index if not exists campaign_sends_one_active_idx on public.campaign_sends (campaign_id) where status in ('preparing', 'queued', 'sending');
create index if not exists campaign_sends_open_idx on public.campaign_sends (run_at) where settled_at is null;
create index if not exists campaign_sends_user_idx on public.campaign_sends (user_id, status);

create table if not exists public.email_queue (
  id uuid primary key default gen_random_uuid(),
  send_id uuid not null references public.campaign_sends(id) on delete cascade,
  contact_email_id uuid references public.contact_emails(id) on delete set null,
  email text not null,
  status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed', 'skipped', 'canceled')),
  attempts integer not null default 0,
  claimed_at timestamptz,
  message_id text,
  error text
);
create index if not exists email_queue_send_status_idx on public.email_queue (send_id, status);
create index if not exists email_queue_claimed_idx on public.email_queue (claimed_at) where status = 'sending';
create index if not exists email_queue_contact_email_idx on public.email_queue (contact_email_id);

alter table public.email_suppressions enable row level security;
alter table public.campaign_sends enable row level security;
alter table public.email_queue enable row level security;
revoke all on public.email_suppressions, public.campaign_sends, public.email_queue from anon, authenticated;
grant all on public.email_suppressions, public.campaign_sends, public.email_queue to service_role;

alter table public.campaign_events add column if not exists provider_event_id text;
create unique index if not exists campaign_events_provider_event_idx on public.campaign_events (provider_event_id);
do $$ begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'campaign_events' and column_name = 'resend_event_id') then
    alter table public.campaign_events alter column resend_event_id drop not null;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3. Functions (server only)
-- ---------------------------------------------------------------------------
create or replace function public.suppress_email(p_email text, p_reason text, p_source text default 'event')
returns void language plpgsql set search_path = public as $$
declare v_email text := lower(trim(p_email));
begin
  if coalesce(v_email, '') = '' then return; end if;
  insert into email_suppressions as s (email, reason, source) values (v_email, p_reason, p_source)
  on conflict (email) do update set reason = excluded.reason, source = excluded.source
    where excluded.reason = 'complained' or (excluded.reason = 'unsubscribed' and s.reason = 'bounced');
  update contact_emails set status = p_reason::contact_status, updated_at = now()
    where email = v_email and (status in ('subscribed', 'pending_consent') or (p_reason = 'complained' and status <> 'complained'));
  update contacts c set status = e.status, updated_at = now()
    from contact_emails e where e.email = v_email and e.is_primary and e.contact_id = c.id and c.status <> e.status;
end $$;

-- Freezes the campaign and its eligible recipients. The worker ignores it until activate_campaign_send.
-- Replacing a scheduled campaign cancels the earlier send and returns its id so its credits can be returned.
create or replace function public.prepare_campaign_send(
  p_campaign_id uuid, p_user_id uuid, p_run_at timestamptz, p_from_address text, p_reply_to text, p_subject text, p_html text, p_text text
) returns table (send_id uuid, recipient_count integer, replaced_send_id uuid)
language plpgsql set search_path = public as $$
declare
  v_campaign campaigns%rowtype;
  v_send uuid := gen_random_uuid();
  v_replaced uuid;
  v_count integer;
begin
  select * into v_campaign from campaigns where id = p_campaign_id and user_id = p_user_id for update;
  if not found or v_campaign.status not in ('draft', 'scheduled') then raise exception 'CAMPAIGN_BUSY'; end if;
  if v_campaign.status = 'scheduled' then
    update campaign_sends set status = 'canceled', stop_reason = 'Rescheduled', finished_at = now()
      where campaign_id = p_campaign_id and status = 'queued' returning id into v_replaced;
    update email_queue q set status = 'canceled' where q.send_id = v_replaced and q.status = 'pending';
  end if;

  insert into campaign_sends (id, campaign_id, user_id, run_at, from_address, reply_to, subject, html, text_content, credit_key)
    values (v_send, p_campaign_id, p_user_id, p_run_at, p_from_address, p_reply_to, p_subject, p_html, p_text, 'campaign-send:' || v_send);
  insert into email_queue (send_id, contact_email_id, email)
    select v_send, e.id, lower(e.email)
    from contact_emails e join contacts c on c.id = e.contact_id
    where e.user_id = p_user_id and c.user_id = p_user_id and c.audience_id = v_campaign.audience_id
      and e.status = 'subscribed' and e.consent_at is not null
      and not exists (select 1 from email_suppressions s where s.email = lower(e.email));
  get diagnostics v_count = row_count;
  if v_count = 0 then raise exception 'NO_RECIPIENTS'; end if;

  delete from campaign_recipients where campaign_id = p_campaign_id;
  insert into campaign_recipients (campaign_id, contact_id, contact_email_id, status)
    select p_campaign_id, e.contact_id, e.id, 'pending'
    from email_queue q join contact_emails e on e.id = q.contact_email_id where q.send_id = v_send;
  update campaign_sends set recipients = v_count where id = v_send;
  update campaigns set status = 'sending', scheduled_at = null, credit_reservation_key = 'campaign-send:' || v_send, updated_at = now() where id = p_campaign_id;
  return query select v_send, v_count, v_replaced;
end $$;

create or replace function public.activate_campaign_send(p_send_id uuid, p_scheduled boolean)
returns boolean language plpgsql set search_path = public as $$
declare v_send campaign_sends%rowtype;
begin
  update campaign_sends set status = 'queued' where id = p_send_id and status = 'preparing' returning * into v_send;
  if not found then return false; end if;
  if p_scheduled then
    update campaigns set status = 'scheduled', scheduled_at = v_send.run_at, updated_at = now() where id = v_send.campaign_id;
    update campaign_recipients set status = 'scheduled' where campaign_id = v_send.campaign_id;
    insert into scheduled_jobs (user_id, campaign_id, run_at, status) values (v_send.user_id, v_send.campaign_id, v_send.run_at, 'pending')
      on conflict (campaign_id) do update set run_at = excluded.run_at, status = 'pending', last_error = null;
  end if;
  return true;
end $$;

-- Stops a send, even partway: everything not yet handed to the mail service stays unsent.
create or replace function public.stop_campaign_send(p_send_id uuid, p_reason text, p_to_draft boolean default false)
returns boolean language plpgsql set search_path = public as $$
declare v_campaign uuid;
begin
  update campaign_sends set status = 'canceled', stop_reason = p_reason, finished_at = now()
    where id = p_send_id and status in ('preparing', 'queued', 'sending') returning campaign_id into v_campaign;
  if not found then return false; end if;
  update email_queue set status = 'canceled' where send_id = p_send_id and status = 'pending';
  if p_to_draft then
    delete from campaign_recipients where campaign_id = v_campaign;
    update campaigns set status = 'draft', scheduled_at = null, credit_reservation_key = null, updated_at = now()
      where id = v_campaign and status in ('scheduled', 'sending');
  else
    update campaign_recipients r set status = 'canceled' from email_queue q
      where q.send_id = p_send_id and q.status = 'canceled' and r.campaign_id = v_campaign
        and r.contact_email_id = q.contact_email_id and r.status in ('pending', 'scheduled');
    update campaigns set status = 'canceled', updated_at = now() where id = v_campaign and status in ('scheduled', 'sending');
  end if;
  update scheduled_jobs set status = 'canceled', last_error = p_reason where campaign_id = v_campaign and status in ('pending', 'processing');
  return true;
end $$;

-- What the worker has to look at: due sends, finished ones whose credits are open, and half-prepared ones.
create or replace function public.open_campaign_sends()
returns table (id uuid, user_id uuid, status text)
language sql stable set search_path = public as $$
  select s.id, s.user_id, s.status from campaign_sends s
  where s.settled_at is null and (
    (s.status in ('queued', 'sending') and s.run_at <= now())
    or s.status in ('sent', 'failed', 'canceled')
    or (s.status = 'preparing' and s.created_at < now() - interval '15 minutes'))
  order by s.run_at limit 200;
$$;

-- Takes the next recipients. Consent and the block list are checked again here, right before sending.
create or replace function public.claim_email_batch(p_send_id uuid, p_limit integer)
returns table (id uuid, email text, status text)
language plpgsql set search_path = public as $$
declare v_campaign uuid;
begin
  update campaign_sends s set status = 'sending', started_at = coalesce(s.started_at, now())
    where s.id = p_send_id and s.status in ('queued', 'sending') and s.run_at <= now() returning s.campaign_id into v_campaign;
  if not found then return; end if;
  update campaigns c set status = 'sending', updated_at = now() where c.id = v_campaign and c.status = 'scheduled';
  if found then update scheduled_jobs j set status = 'processing' where j.campaign_id = v_campaign and j.status = 'pending'; end if;

  return query
  with picked as (
    select q.id from email_queue q where q.send_id = p_send_id and q.status = 'pending' order by q.id limit p_limit for update skip locked
  ), checked as (
    select p.id, exists (
      select 1 from email_queue q join contact_emails e on e.id = q.contact_email_id
      where q.id = p.id and e.status = 'subscribed' and e.consent_at is not null
        and not exists (select 1 from email_suppressions x where x.email = q.email)
    ) as ok from picked p
  ), claimed as (
    update email_queue q set status = case when k.ok then 'sending' else 'skipped' end, claimed_at = now(), attempts = q.attempts + 1
      from checked k where q.id = k.id returning q.id, q.email, q.status, q.contact_email_id
  ), skipped as (
    update campaign_recipients r set status = 'canceled' from claimed d
      where d.status = 'skipped' and r.campaign_id = v_campaign and r.contact_email_id = d.contact_email_id
  )
  select d.id, d.email, d.status from claimed d;
end $$;

-- p_results: [{ "id", "status": "sent" | "failed" | "pending", "message_id", "error" }]. "pending" puts it back in the queue.
create or replace function public.record_email_results(p_results jsonb)
returns void language plpgsql set search_path = public as $$
begin
  with r as (select * from jsonb_to_recordset(p_results) as x(id uuid, status text, message_id text, error text)), d as (
    update email_queue q set
        status = case when r.status = 'pending' and s.status = 'canceled' then 'canceled' else r.status end,
        message_id = r.message_id, error = r.error, claimed_at = null
      from r, campaign_sends s where q.id = r.id and s.id = q.send_id and q.status = 'sending'
      returning q.id, q.contact_email_id, q.email, q.status, q.message_id, q.error, s.user_id, s.campaign_id
  ), marked as (
    update campaign_recipients c set status = d.status from d
      where d.status in ('sent', 'failed', 'canceled') and c.campaign_id = d.campaign_id
        and c.contact_email_id = d.contact_email_id and c.status in ('pending', 'scheduled')
  )
  insert into campaign_events (user_id, campaign_id, contact_id, provider_event_id, event_type, occurred_at, payload)
    select d.user_id, d.campaign_id, e.contact_id, d.status || ':' || d.id, 'email.' || d.status, now(),
      jsonb_strip_nulls(jsonb_build_object('to', jsonb_build_array(d.email), 'message_id', d.message_id, 'error', d.error))
    from d left join contact_emails e on e.id = d.contact_email_id
    where d.status in ('sent', 'failed')
    on conflict (provider_event_id) do nothing;
end $$;

-- A crash mid-batch leaves it unknown whether those emails left, so they are never sent twice.
create or replace function public.fail_interrupted_emails()
returns integer language plpgsql set search_path = public as $$
declare v_count integer;
begin
  with stale as (
    update email_queue q set status = 'failed', error = 'interrupted' from campaign_sends s
      where s.id = q.send_id and q.status = 'sending' and q.claimed_at < now() - interval '10 minutes'
      returning q.contact_email_id, s.campaign_id
  ), marked as (
    update campaign_recipients r set status = 'failed' from stale where r.campaign_id = stale.campaign_id
      and r.contact_email_id = stale.contact_email_id and r.status in ('pending', 'scheduled')
  ) select count(*) into v_count from stale;
  return v_count;
end $$;

-- Closes a send once nothing is waiting. Returns how many emails to charge for, or no row while work remains.
create or replace function public.finish_campaign_send(p_send_id uuid)
returns table (user_id uuid, credit_key text, sent integer)
language plpgsql set search_path = public as $$
declare v_send campaign_sends%rowtype; v_sent integer;
begin
  select * into v_send from campaign_sends s where s.id = p_send_id for update;
  if not found or v_send.settled_at is not null or v_send.status = 'preparing' then return; end if;
  if exists (select 1 from email_queue q where q.send_id = p_send_id and q.status in ('pending', 'sending')) then return; end if;
  select count(*) into v_sent from email_queue q where q.send_id = p_send_id and q.status = 'sent';
  if v_send.status in ('queued', 'sending') then
    update campaign_sends s set status = case when v_sent > 0 then 'sent' else 'failed' end, finished_at = now() where s.id = p_send_id;
    update campaigns c set status = (case when v_sent > 0 then 'sent' else 'failed' end)::campaign_status, sent_at = now(), updated_at = now()
      where c.id = v_send.campaign_id and c.status in ('scheduled', 'sending');
    update scheduled_jobs j set status = 'done' where j.campaign_id = v_send.campaign_id and j.status in ('pending', 'processing');
  end if;
  return query select v_send.user_id, v_send.credit_key, v_sent;
end $$;

-- One delivery, bounce, complaint, open or click. Returns the sender's account when it belongs to a campaign.
create or replace function public.record_email_event(
  p_event_id text, p_type text, p_occurred_at timestamptz, p_emails text[], p_queue_id uuid default null, p_suppress text default null, p_payload jsonb default '{}'
) returns uuid language plpgsql set search_path = public as $$
declare
  v_order text[] := array['failed', 'pending', 'scheduled', 'sent', 'delivery_delayed', 'delivered', 'opened', 'clicked'];
  v_status text := replace(p_type, 'email.', '');
  v_row record;
  v_email text;
begin
  if p_suppress is not null then
    foreach v_email in array p_emails loop perform suppress_email(v_email, p_suppress); end loop;
  end if;
  select q.id, q.contact_email_id, s.user_id, s.campaign_id, e.contact_id into v_row
    from email_queue q join campaign_sends s on s.id = q.send_id left join contact_emails e on e.id = q.contact_email_id where q.id = p_queue_id;
  if not found then return null; end if;

  insert into campaign_events (user_id, campaign_id, contact_id, provider_event_id, event_type, occurred_at, payload)
    values (v_row.user_id, v_row.campaign_id, v_row.contact_id, p_event_id, p_type, p_occurred_at, p_payload)
    on conflict (provider_event_id) do nothing;
  if not found then return v_row.user_id; end if;
  -- An event proves the email left, even if the server stopped before noting it.
  update email_queue set status = 'sent' where id = v_row.id and (status = 'sending' or error = 'interrupted');
  -- Events can arrive out of order: progress only moves forward, failures always apply.
  update campaign_recipients r set status = v_status
    where r.campaign_id = v_row.campaign_id and r.contact_email_id = v_row.contact_email_id
      and v_status <> 'unsubscribed'
      and (v_status in ('bounced', 'complained', 'suppressed', 'failed') or array_position(v_order, r.status) < array_position(v_order, v_status));
  return v_row.user_id;
end $$;

do $$ declare f regprocedure; begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in (
    'suppress_email', 'prepare_campaign_send', 'activate_campaign_send', 'stop_campaign_send', 'open_campaign_sends', 'claim_email_batch',
    'record_email_results', 'fail_interrupted_emails', 'finish_campaign_send', 'record_email_event')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Carry over every opt-out, bounce and complaint already on record
-- ---------------------------------------------------------------------------
insert into public.email_suppressions (email, reason, source)
select distinct on (email) email, reason, 'history' from (
  select lower(trim(email)) as email, status::text as reason from public.contact_emails where status in ('unsubscribed', 'bounced', 'complained')
  union all
  select lower(trim(payload->>'email')), 'unsubscribed' from public.campaign_events where event_type = 'contact.updated' and payload->>'unsubscribed' = 'true'
  union all
  select lower(trim(payload->>'email')), case when payload->>'origin' = 'complaint' then 'complained' else 'bounced' end
    from public.campaign_events where event_type = 'suppression.added'
  union all
  select lower(trim(payload->'to'->>0)), case when event_type = 'email.complained' then 'complained' else 'bounced' end
    from public.campaign_events
    where event_type in ('email.complained', 'email.suppressed') or (event_type = 'email.bounced' and payload->'bounce'->>'type' = 'Permanent')
) history
where email like '%_@_%'
order by email, array_position(array['complained', 'unsubscribed', 'bounced'], reason)
on conflict (email) do nothing;

update public.contact_emails e set status = s.reason::public.contact_status, updated_at = now()
  from public.email_suppressions s where s.email = e.email and e.status in ('subscribed', 'pending_consent');
update public.contacts c set status = e.status, updated_at = now()
  from public.contact_emails e where e.contact_id = c.id and e.is_primary and e.status in ('unsubscribed', 'bounced', 'complained') and c.status <> e.status;

-- Campaigns left on "sending" by the previous provider, which can no longer report on them.
update public.campaigns c set
    status = (case when exists (select 1 from public.campaign_events e where e.campaign_id = c.id and e.event_type in ('email.sent', 'email.delivered')) then 'sent' else 'failed' end)::public.campaign_status,
    sent_at = coalesce(c.sent_at, c.updated_at)
  where c.status = 'sending' and c.updated_at < now() - interval '1 day'
    and not exists (select 1 from public.campaign_sends s where s.campaign_id = c.id);

update public.campaign_events set event_type = 'email.unsubscribed' where event_type = 'contact.updated' and payload->>'unsubscribed' = 'true';
notify pgrst, 'reload schema';
